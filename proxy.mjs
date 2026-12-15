#!/usr/bin/env node
// cua-proxy: a transparent MCP stdio proxy in front of the stock Codex CUA runtime (node_repl).
//
// Every message is passed through byte for byte, with two exceptions:
//   - `tools/call` for js / js_reset runs through the filters (before and after the real call);
//   - a client that sends no Codex turn metadata gets a session identity supplied for it.
// Filters are plain modules: the built-in documentation filter and anything in filters.d/*.mjs.
// A filter may contribute
//   banner      JavaScript appended to NODE_REPL_JS_BANNER (runs inside the runtime at start-up)
//   env         variables added to the runtime's environment
//   beforeCall  (call) -> void | {result}    may set call.meta; {result} answers without the runtime
//   afterCall   (call, result) -> result     result is undefined when the call was not answered
//   approved    ({app}) -> void              the client allowed Computer Use to use an app
//   tools       (tools) -> tools             may adjust the tool list the client is shown
//   turnEnded   ({sessions}) -> void         the client said a turn ended; sessions are the ids it may be known by
//   close       () -> void                   called once when the client disconnects
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readdirSync, statSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const TURN = 'x-codex-turn-metadata';
// A runtime started before the desktop app was updated cannot reach the Computer Use service of
// the new version: every app call ends in this error until the client starts the runtime again
// (seen on 2026-11-19, app 26.1105 -> 26.1111, while a new runtime worked at once).
const PIPE_FAILED = /native pipe startup failed/;
export const STALE_HINT = 'cua-proxy: the Codex desktop app was updated after this Computer Use runtime started, and ' +
  'this runtime can no longer reach the app\'s Computer Use service. Nothing was done on screen. Start the runtime ' +
  'again: reconnect this MCP server (in Claude Code: /mcp, then reconnect) or begin a new session. Afterwards ' +
  'observe before acting.';
const REBORN = 'cua-proxy: the Codex desktop app was updated, so the Computer Use runtime was started again in the new version. ' +
  'Variables and app objects from earlier calls are gone. ';
export const RESTARTED_BEFORE = REBORN + 'None of this code was run. Get the app again with cua.getApp(...) and observe it before acting.';
export const RESTARTED_AFTER = REBORN + 'The call above lost its connection, so part of it may not have been done. Get the app again with cua.getApp(...) and observe it before acting.';

/** A function telling whether the file has been replaced since now (an app update replaces the runtime). */
export function replacedSince(file) {
  const stamp = () => { try { const s = statSync(file); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return 'missing'; } };
  const born = stamp();
  return () => stamp() !== born;
}
const here = dirname(fileURLToPath(import.meta.url));

export async function loadFilters({env = process.env, log = () => {}, root = here} = {}) {
  const files = [join(root, 'filters', 'docs.mjs')];
  try { files.push(...readdirSync(join(root, 'filters.d')).filter(f => f.endsWith('.mjs')).sort().map(f => join(root, 'filters.d', f))); }
  catch { /* no drop-in directory */ }
  files.push(join(root, 'filters', 'type-text.mjs'));   // last, so that what it pastes passes the guards of the others
  const filters = [];
  for (const file of files) {
    try {
      const filter = await (await import(pathToFileURL(file).href)).default({env, log});
      if (filter) filters.push(filter);
    } catch (error) { log(`filter ${file} was not loaded: ${error.message}`); }
  }
  return filters;
}

export function start({command, args = [], env = process.env, input = process.stdin, output = process.stdout,
  filters = [], log = () => {}, cancelGraceMs = 10000, watch = () => replacedSince(command), renew = null, renewMs = 60000}) {
  // renew: (banner) -> {command, args, env}, how to start the runtime of the app that is installed now.
  // It has to be a program of the new app that starts it: the service checks the signature of the
  // runtime's parent, and the file this process was started from is gone after an update.
  // Without the CUA banner this is not a CUA launch; filters have nothing to attach to.
  const active = typeof env.NODE_REPL_JS_BANNER === 'string' ? filters : [];
  const banner = active.map(f => f.banner ? `try ${f.banner.trim()} catch {}\n` : '').join('');
  let upstreamReplaced = watch(), handshake = null, hasState = false;
  const extra = Object.assign({}, ...active.map(f => f.env ?? {}));
  let child = spawn(command, args, {stdio: ['pipe', 'pipe', 'inherit'],
    env: active.length ? {...env, ...extra, NODE_REPL_JS_BANNER: env.NODE_REPL_JS_BANNER + banner} : env});
  const allow = env.CUA_PROXY_TOOLS ? new Set(env.CUA_PROXY_TOOLS.split(',').map(s => s.trim()).filter(Boolean)) : null;
  const instance = randomUUID();
  const listIds = new Set(), asked = new Map(), inflight = new Map(), waiting = new Map(), sessionOf = new Map();
  let chain = Promise.resolve(), clientName = 'mcp-client', ownsIdentity = false, turn = 1, closing = false;
  const toClient = message => { if (!output.destroyed) output.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n'); };
  const toRuntime = message => { if (child.stdin.writable) child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n'); };

  // Replace the runtime by one of the installed app version. The old one is kept until the new one has answered.
  async function restart() {
    const replaced = watch(), {command: next, args: nextArgs = [], env: nextEnv} = renew(banner);
    const fresh = spawn(next, nextArgs, {stdio: ['pipe', 'pipe', 'inherit'], env: {...nextEnv, ...extra}});
    fresh.stdin.on('error', () => {});
    const id = `cua-proxy-${randomUUID()}`;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('it did not answer in time')), renewMs);
        fresh.once('error', reject);
        fresh.once('exit', code => reject(new Error(`it ended (${code})`)));
        listen(fresh, {[id]: message => message.error ? reject(new Error(message.error.message)) : resolve()});
        fresh.stdin.write(JSON.stringify({...handshake, id}) + '\n');
      });
    } catch (error) { fresh.kill(); throw error; } finally { clearTimeout(timer); }
    if (closing) { fresh.kill(); throw new Error('the client disconnected'); }
    fresh.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const old = child;
    child = fresh;
    upstreamReplaced = replaced;
    hasState = false;
    supervise(fresh);
    old.stdin.end();
    setTimeout(() => old.kill(), 3000).unref();
    log('the desktop app was updated; its new runtime has taken over');
  }
  const canRestart = () => Boolean(renew && handshake && !closing && upstreamReplaced());
  const failedRestart = error => `${STALE_HINT} (It could not be started again automatically: ${error.message}.)`;

  async function call(message) {
    const entry = waiting.get(message.id);
    waiting.delete(message.id);
    if (entry?.cancelled) return;
    if (canRestart()) {
      const lost = hasState;
      let text = null;
      try { await restart(); if (lost && message.params.name === 'js') text = RESTARTED_BEFORE; }
      catch (error) { text = failedRestart(error); }
      if (entry?.cancelled || closing) return;
      if (text) return toClient({jsonrpc: '2.0', id: message.id, result: {isError: true, content: [{type: 'text', text}]}});
    }
    const params = message.params, meta = (params._meta ??= {});
    let identity = meta[TURN];
    if (!identity || typeof identity !== 'object') {
      ownsIdentity = true;
      identity = meta[TURN] = {session_id: instance, thread_id: instance, turn_id: `turn-${turn}`,
        call_id: String(meta['claudecode/toolUseId'] ?? message.id), client_name: clientName};
    }
    const context = {id: message.id, tool: params.name, args: params.arguments ?? {}, meta: {},
      session: String(identity.thread_id ?? identity.session_id ?? instance)};
    // A turn end names the session by either id, so both lead to the one the filters were given.
    for (const id of [identity.session_id, identity.thread_id]) if (id) sessionOf.set(String(id), context.session);
    const ran = [];
    let result, response;
    try {
      for (const filter of active) {
        ran.push(filter);
        const verdict = await filter.beforeCall?.(context);
        if (verdict?.result) { result = verdict.result; break; }
      }
    } catch (error) {
      result = {isError: true, content: [{type: 'text', text: `cua-proxy: ${error.message}`}]};
    }
    if (!result) {
      if (Object.keys(context.meta).length) meta['cua-proxy'] = context.meta;
      response = await new Promise(resolve => { inflight.set(message.id, resolve); toRuntime(message); });
      hasState = params.name === 'js';
      result = response?.result;
    }
    for (const filter of ran.reverse()) {
      try { result = await filter.afterCall?.(context, result) ?? result; }
      catch (error) { log(`${filter.name}: ${error.message}`); }
    }
    if (response === null) return;                       // cancelled: no reply is owed
    if (Array.isArray(result?.content) && result.content.some(part => PIPE_FAILED.test(part?.text ?? '')) && upstreamReplaced()) {
      // The app was updated while the call was open.
      let text = STALE_HINT;
      if (canRestart()) { try { await restart(); text = RESTARTED_AFTER; } catch (error) { text = failedRestart(error); } }
      result = {...result, content: [...result.content, {type: 'text', text}]};
    }
    toClient(response?.error ? response : {jsonrpc: '2.0', id: message.id, result});
  }

  createInterface({input, crlfDelay: Infinity}).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return toRuntime(line); }
    const {method, id, params} = message ?? {};
    if (method === 'initialize') { clientName = params?.clientInfo?.name ?? clientName; handshake = message; }
    if (method === 'tools/list' && id !== undefined && (allow || active.some(f => f.tools))) listIds.add(id);
    if (method === 'tools/call' && id !== undefined && params && active.length) {
      if (params.name === 'js' || params.name === 'js_reset') {
        waiting.set(id, {cancelled: false});
        chain = chain.then(() => call(message)).catch(error => log(`call failed: ${error.stack ?? error}`));
        return;
      }
      if (params.name === 'turn_ended') {
        // A queued call may still have to establish the session this notification ends.
        chain = chain.then(async () => {
          const ended = ownsIdentity ? [instance]
            : [...new Set([params.arguments?.thread_id, params.arguments?.session_id].filter(Boolean).map(id => sessionOf.get(String(id)) ?? String(id)))];
          if (ownsIdentity) {
            params.arguments = {...params.arguments, session_id: instance, turn_id: `turn-${turn}`};
            turn += 1;
          }
          toRuntime(ownsIdentity ? message : line);
          for (const filter of active) {
            try { await filter.turnEnded?.({sessions: ended}); } catch (error) { log(`${filter.name}: ${error.message}`); }
          }
        });
        return;
      }
    }
    if (method === undefined && asked.has(id)) {
      // The client's answer to "Allow Computer Use to use …?".
      const app = asked.get(id);
      asked.delete(id);
      if (message.result?.action === 'accept') for (const filter of active) {
        try { filter.approved?.({app}); } catch (error) { log(`${filter.name}: ${error.message}`); }
      }
    }
    if (method === 'notifications/cancelled') {
      const target = params?.requestId;
      if (waiting.has(target)) { waiting.get(target).cancelled = true; return; }
      if (inflight.has(target)) setTimeout(() => { const done = inflight.get(target); if (done) { inflight.delete(target); done(null); } }, cancelGraceMs).unref();
    }
    toRuntime(line);
  }).once('close', () => void shutdown(0));
  input.once('close', () => void shutdown(0));        // closed without an orderly end

  // own: replies to requests made here, which the client must not see.
  function listen(runtime, own = {}) { createInterface({input: runtime.stdout, crlfDelay: Infinity}).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return toClient(line); }
    if (message?.method === 'elicitation/create' && message.params?._meta?.connector_id === 'computer-use') {
      const app = message.params._meta.tool_params?.app;
      if (typeof app === 'string') asked.set(message.id, app);
    }
    if (message && message.id !== undefined && message.method === undefined) {
      if (Object.hasOwn(own, message.id)) return own[message.id](message);
      const done = inflight.get(message.id);
      if (done) { inflight.delete(message.id); return done(message); }
      if (listIds.delete(message.id) && Array.isArray(message.result?.tools)) {
        let list = allow ? message.result.tools.filter(tool => allow.has(tool.name)) : message.result.tools;
        for (const filter of active) {
          try { list = filter.tools?.(list) ?? list; } catch (error) { log(`${filter.name}: ${error.message}`); }
        }
        message.result.tools = list;
        return toClient(message);
      }
    }
    toClient(line);
  }); }

  const exits = new WeakMap();
  // The end of the runtime in use ends the proxy; one that has been replaced may go quietly.
  function supervise(runtime) {
    const exited = new Promise(resolve => {
      if (runtime.exitCode !== null || runtime.signalCode !== null) resolve(runtime.exitCode ?? 1);
      else runtime.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
    exits.set(runtime, exited);
    runtime.once('error', error => { if (runtime === child) { log(`cannot start the CUA runtime: ${error.message}`); void shutdown(127); } });
    void exited.then(code => {
      if (runtime !== child) return;
      for (const [id, done] of inflight) done({jsonrpc: '2.0', id, error: {code: -32000, message: 'The CUA runtime exited. Do not repeat an action whose outcome is unknown; observe first.'}});
      inflight.clear();
      void shutdown(code);
    });
  }
  listen(child);
  supervise(child);

  let finished;
  const done = new Promise(resolve => { finished = resolve; });
  async function shutdown(code) {
    if (closing) return;
    closing = true;
    const within = ms => delay(ms, null, {ref: false});
    await Promise.race([chain, within(2000)]);
    await Promise.race([Promise.allSettled(active.map(f => f.close?.())), within(15000)]);
    child.stdin.end();
    if (await Promise.race([exits.get(child), within(3000)]) === null) child.kill();
    finished(code);
  }
  return {done, get child() { return child; }, instance, stop: shutdown};
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const log = text => process.stderr.write(`[cua-proxy] ${text}\n`);
  const command = process.env.CUA_PROXY_UPSTREAM;
  if (!command) { log('CUA_PROXY_UPSTREAM is not set; start this through the node-repl launcher next to it'); process.exit(64); }
  const proxy = start({command, args: process.argv.slice(2), filters: await loadFilters({log}), log});
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => void proxy.stop(0));
  process.exit(await proxy.done);
}
