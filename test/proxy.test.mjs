import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {start, replacedSince, STALE_HINT, RESTARTED_BEFORE, RESTARTED_AFTER} from '../proxy.mjs';
import {mkdtempSync, renameSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const fake = fileURLToPath(new URL('./fake-runtime.mjs', import.meta.url));
function harness({filters = [], env = {}, ...more} = {}) {
  const input = new PassThrough(), output = new PassThrough(), lines = [], waiters = [];
  createInterface({input: output}).on('line', line => { lines.push(line); waiters.splice(0).forEach(w => w()); });
  const proxy = start({command: process.execPath, args: [fake], input, output, filters, cancelGraceMs: 50, ...more,
    env: {PATH: process.env.PATH, NODE_REPL_JS_BANNER: 'BASE;', ...env}});
  const reply = async id => {
    for (;;) {
      const hit = lines.map(l => JSON.parse(l)).find(m => m.id === id && m.method === undefined);
      if (hit) return hit;
      await new Promise(resolve => waiters.push(resolve));
    }
  };
  const send = message => input.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n');
  const call = (id, code, extra = {}) => send({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'js', arguments: {code}, ...extra}});
  return {proxy, lines, reply, send, call, end: async () => { input.end(); return proxy.done; }};
}
const echo = reply => JSON.parse(reply.result.content[0].text);
const noop = {name: 'noop'};

test('messages it does not own pass through byte for byte', async () => {
  const h = harness({filters: [noop]});
  const raw = '{"jsonrpc":"2.0",   "id":1,"method":"ping", "params":{"a":  1}}';
  h.send(raw);
  assert.equal((await h.reply(1)).result.raw, raw);
  assert.equal(await h.end(), 0);
});

test('a client without turn metadata gets one identity for the whole connection', async () => {
  const h = harness({filters: [noop]});
  h.send({jsonrpc: '2.0', id: 0, method: 'initialize', params: {clientInfo: {name: 'claude-code'}}});
  h.call(1, 'a'); h.call(2, 'b');
  const [a, b] = [echo(await h.reply(1)), echo(await h.reply(2))];
  const ta = a._meta['x-codex-turn-metadata'], tb = b._meta['x-codex-turn-metadata'];
  assert.equal(ta.session_id, tb.session_id);
  assert.deepEqual([ta.client_name, ta.turn_id, ta.thread_id], ['claude-code', 'turn-1', ta.session_id]);
  h.send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'turn_ended', arguments: {hook_event_name: 'Stop', session_id: 'x', turn_id: 'y'}}});
  assert.deepEqual(echo(await h.reply(3)).args, {hook_event_name: 'Stop', session_id: ta.session_id, turn_id: 'turn-1'});
  h.call(4, 'c');
  assert.equal(echo(await h.reply(4))._meta['x-codex-turn-metadata'].turn_id, 'turn-2');
  await h.end();
});

test('a turn end queued between calls uses the completed turn and its lock owner', async t => {
  const ended = [];
  const h = harness({filters: [{turnEnded({sessions}) { ended.push(...sessions); }}]});
  t.after(() => h.end());
  h.call(1, 'SLOW');
  h.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'turn_ended', arguments: {session_id: 'hook'}}});
  h.call(3, 'next');
  const first = echo(await h.reply(1))._meta['x-codex-turn-metadata'];
  const end = echo(await h.reply(2)).args;
  const next = echo(await h.reply(3))._meta['x-codex-turn-metadata'];
  assert.deepEqual(end, {session_id: first.session_id, turn_id: first.turn_id});
  assert.deepEqual(ended, [first.thread_id]);
  assert.notEqual(next.turn_id, first.turn_id);
});

test('a client that sends turn metadata keeps it, and its turn_ended is untouched', async () => {
  const h = harness({filters: [noop]});
  const identity = {session_id: 's', thread_id: 't', turn_id: 'u'};
  h.call(1, 'a', {_meta: {'x-codex-turn-metadata': identity}});
  assert.deepEqual(echo(await h.reply(1))._meta, {'x-codex-turn-metadata': identity});
  h.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'turn_ended', arguments: {session_id: 'x'}}});
  assert.deepEqual(echo(await h.reply(2)).args, {session_id: 'x'});
  await h.end();
});

test('filters are told when a turn ends, under the session their calls carried', async () => {
  const seen = [];
  const watch = {name: 'watch', beforeCall(call) { seen.push(['call', call.session]); }, turnEnded({sessions}) { seen.push(['ended', ...sessions]); }};
  const ended = (h, id, args) => h.send({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'turn_ended', arguments: args}});
  // A client without turn metadata: the session is the one supplied here, whatever the hook sends.
  const own = harness({filters: [watch]});
  own.call(1, 'a'); await own.reply(1);
  ended(own, 2, {hook_event_name: 'Stop', session_id: 'x', turn_id: 'y'}); await own.reply(2);
  own.call(3, 'b'); await own.reply(3);
  assert.deepEqual(seen, [['call', own.proxy.instance], ['ended', own.proxy.instance], ['call', own.proxy.instance]]);
  await own.end();
  // A client with turn metadata: the turn end names the session id, the calls were filed under the thread id.
  seen.length = 0;
  const codex = harness({filters: [watch]});
  codex.call(1, 'a', {_meta: {'x-codex-turn-metadata': {session_id: 's', thread_id: 't', turn_id: 'u'}}}); await codex.reply(1);
  ended(codex, 2, {session_id: 's'}); await codex.reply(2);
  ended(codex, 3, {session_id: 'unknown'}); await codex.reply(3);
  codex.call(4, 'b', {_meta: {'x-codex-turn-metadata': {session_id: 's', thread_id: 't', turn_id: 'v'}}}); await codex.reply(4);
  assert.deepEqual(seen, [['call', 't'], ['ended', 't'], ['ended', 'unknown'], ['call', 't']]);
  await codex.end();
});

test('filters see calls in order, can pass metadata in, answer early, and rewrite results', async () => {
  const seen = [];
  const filter = {name: 'f', banner: '{ F }',
    async beforeCall(call) {
      seen.push(`before ${call.args.code} ${call.session}`);
      if (call.args.code === 'BLOCK') return {result: {isError: true, content: [{type: 'text', text: 'blocked'}]}};
      call.meta.f = {pinned: true};
    },
    afterCall(call, result) { seen.push(`after ${call.args.code}`); return {...result, content: [...result.content, {type: 'text', text: 'added'}]}; }};
  const h = harness({filters: [filter]});
  const identity = {'x-codex-turn-metadata': {thread_id: 'T'}};
  h.call(1, 'SLOW', {_meta: identity}); h.call(2, 'BLOCK', {_meta: identity}); h.call(3, 'c', {_meta: identity});
  const [a, b, c] = [await h.reply(1), await h.reply(2), await h.reply(3)];
  assert.deepEqual(echo(a)._meta['cua-proxy'], {f: {pinned: true}});
  assert.equal(echo(a).banner, 'BASE;try { F } catch {}\n');
  assert.equal(a.result.content.at(-1).text, 'added');
  assert.deepEqual(b.result.content.map(x => x.text), ['blocked', 'added']);
  assert.equal(echo(c).args.code, 'c');
  assert.deepEqual(seen, ['before SLOW T', 'after SLOW', 'before BLOCK T', 'after BLOCK', 'before c T', 'after c']);
  await h.end();
});

test('server requests such as approvals travel both ways while a call is open', async () => {
  const h = harness({filters: [noop]});
  h.send({jsonrpc: '2.0', id: 77, method: 'tools/call', params: {name: 'js', arguments: {code: 'ASK'}}});
  for (;;) { if (h.lines.some(l => l.includes('elicitation/create'))) break; await new Promise(r => setTimeout(r, 5)); }
  h.send({jsonrpc: '2.0', id: 'ask-1', result: {action: 'decline'}});
  assert.equal((await h.reply(77)).result.content[0].text, 'answered decline');
  await h.end();
});

test('filters may add to the environment of the runtime, and hear which app was allowed', async () => {
  for (const [action, expected] of [['accept', ['com.example.app']], ['decline', []]]) {
    const heard = [];
    const h = harness({filters: [{name: 'f', env: {FAKE_EXTRA: 'yes'}, approved: ({app}) => heard.push(app)}]});
    h.call(1, 'a');
    assert.equal(echo(await h.reply(1)).extra, 'yes');
    h.call(77, 'ASK');
    while (!h.lines.some(l => l.includes('elicitation/create'))) await new Promise(r => setTimeout(r, 5));
    h.send({jsonrpc: '2.0', id: 'ask-1', result: {action}});
    assert.match((await h.reply(77)).result.content[0].text, /answered/);
    assert.deepEqual(heard, expected);
    await h.end();
  }
});

test('the tool list can be limited to the tools the desktop app itself enables, and filters may adjust it', async () => {
  const relabel = {name: 'f', tools: list => list.map(t => ({...t, description: 'seen'}))};
  const h = harness({filters: [relabel], env: {CUA_PROXY_TOOLS: 'js,js_reset,turn_ended'}});
  h.send({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}});
  const tools = (await h.reply(1)).result.tools;
  assert.deepEqual(tools.map(t => t.name), ['js', 'js_reset', 'turn_ended']);
  assert.ok(tools.every(t => t.description === 'seen'));
  await h.end();
});

test('cancelling: a waiting call is dropped, an open call releases the queue, filters are told', async () => {
  const after = [];
  const h = harness({filters: [{name: 'f', afterCall(call, result) { after.push([call.args.code, result === undefined]); }}]});
  h.call(1, 'HANG'); h.call(2, 'never'); h.call(3, 'c');
  await new Promise(resolve => setTimeout(resolve, 40));   // call 1 is now open in the runtime
  h.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 2}});
  h.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}});
  assert.equal(echo(await h.reply(3)).args.code, 'c');
  assert.deepEqual(after, [['HANG', true], ['c', false]]);
  assert.equal(h.lines.some(l => JSON.parse(l).id === 2), false);
  await h.end();
});

test('when the runtime dies an open call gets an error and filters are closed', async () => {
  let closed = 0;
  const h = harness({filters: [{name: 'f', close() { closed += 1; }}]});
  h.call(1, 'EXIT');
  assert.match((await h.reply(1)).error.message, /runtime exited/);
  assert.equal(await h.proxy.done, 3);
  assert.equal(closed, 1);
});

test('without the CUA banner in the environment it is a plain pipe', async () => {
  const h = harness({filters: [{name: 'f', banner: '{ F }', beforeCall() { throw new Error('must not run'); }}], env: {NODE_REPL_JS_BANNER: undefined}});
  h.call(1, 'a');
  const body = echo(await h.reply(1));
  assert.equal(body.banner, null);
  assert.equal(body._meta, undefined);
  await h.end();
});

test('run as a program: a termination signal, or the client going away, ends it together with the runtime', async () => {
  const main = fileURLToPath(new URL('../proxy.mjs', import.meta.url));
  for (const how of ['SIGTERM', 'close']) {
    const proxy = spawn(process.execPath, [main, fake], {stdio: ['pipe', 'pipe', 'inherit'],
      env: {PATH: process.env.PATH, CUA_PROXY_UPSTREAM: process.execPath, CUA_PROXY_DOCS: 'off', NODE_REPL_JS_BANNER: 'B'}});
    const first = new Promise(resolve => createInterface({input: proxy.stdout}).once('line', resolve));
    proxy.stdin.write('{"jsonrpc":"2.0","id":1,"method":"test/pid","params":{}}\n');
    const runtime = JSON.parse(await first).result.pid;
    assert.ok(runtime > 0);
    const exited = new Promise(resolve => proxy.once('exit', code => resolve(code)));
    if (how === 'SIGTERM') proxy.kill('SIGTERM'); else proxy.stdin.end();
    assert.equal(await exited, 0, how);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.throws(() => process.kill(runtime, 0), {code: 'ESRCH'}, `${how}: the runtime is still running`);
  }
});

test('a runtime older than the installed app says so when it cannot reach the service, and only then', async () => {
  let replaced = false;
  const h = harness({filters: [noop], watch: () => () => replaced});
  const failure = 'PRINT:' + JSON.stringify(['{"apps":0,"errors":["Native apps: Error: Sky Computer Use native pipe startup failed"]}']);
  h.call(1, failure);
  assert.equal((await h.reply(1)).result.content.length, 1);             // the app was not updated: the error as it is
  replaced = true;
  h.call(2, failure);
  const told = (await h.reply(2)).result.content;
  assert.deepEqual([told.length, told[1].text], [2, STALE_HINT]);
  assert.match(told[0].text, /native pipe startup failed/);              // the runtime's own words stay
  h.call(3, 'fine');
  assert.equal((await h.reply(3)).result.content.length, 1);             // a call that works gets nothing added
  await h.end();
});

// An app update: `update()` makes the running runtime an old one; a runtime started later is current.
function updatable(renew = {}) {
  let version = 1, started = 0;
  return {update: () => { version += 1; }, started: () => started, options: {
    watch: () => { const mine = version; return () => version !== mine; },
    renew: banner => { started += 1; return {command: process.execPath, args: [fake], env: {PATH: process.env.PATH, NODE_REPL_JS_BANNER: 'NEW;' + banner}, ...renew}; }}};
}
const initialize = h => { h.send({jsonrpc: '2.0', id: 0, method: 'initialize', params: {clientInfo: {name: 'c'}}}); return h.reply(0); };
const failing = 'PRINT:' + JSON.stringify(['Sky Computer Use native pipe startup failed']);

test('after an app update the next call is moved to a new runtime, which nobody has to reconnect', async () => {
  const app = updatable(), h = harness({filters: [{name: 'f', banner: '{ F }'}], ...app.options});
  await initialize(h);
  app.update();
  h.call(1, 'a');                                                       // nothing to lose yet: it simply runs
  const first = echo(await h.reply(1));
  assert.match(first.banner, /^NEW;try \{ F \}/);
  const old = h.proxy.child;
  h.call(2, 'b'); await h.reply(2);
  assert.equal(app.started(), 1);                                       // once per update
  app.update();
  h.call(3, 'app.click(4)');                                            // refers to objects of the old runtime
  assert.deepEqual((await h.reply(3)).result, {isError: true, content: [{type: 'text', text: RESTARTED_BEFORE}]});
  h.call(4, 'c');
  const after = echo(await h.reply(4));
  assert.equal(after._meta['x-codex-turn-metadata'].session_id, first._meta['x-codex-turn-metadata'].session_id);
  assert.notEqual(h.proxy.child, old);
  await new Promise(resolve => old.exitCode !== null ? resolve() : old.once('exit', resolve));
  h.call(5, 'd'); await h.reply(5);                                     // the end of the old one ends nothing
  assert.deepEqual(h.lines.map(l => JSON.parse(l).id), [0, 1, 2, 3, 4, 5]);   // the handshake made here stays here
  assert.equal(await h.end(), 0);
});

test('an update during a call: its own error stays, and the next call works', async () => {
  const app = updatable(), h = harness({filters: [{name: 'f', beforeCall(call) { if (call.args.code === failing) app.update(); }}], ...app.options});
  await initialize(h);
  h.call(1, failing); h.call(2, 'next');
  assert.deepEqual((await h.reply(1)).result.content.map(c => c.text), [JSON.parse(failing.slice(6))[0], RESTARTED_AFTER]);
  assert.equal(echo(await h.reply(2)).args.code, 'next');
  assert.equal(app.started(), 1);
  await h.end();
});

test('a new runtime that cannot start is reported, the code is not run, and the next call tries again', async () => {
  const app = updatable({args: ['-e', 'process.exit(9)']}), h = harness({filters: [noop], ...app.options});
  await initialize(h);
  app.update();
  for (const id of [1, 2]) {
    h.call(id, 'a');
    const {isError, content} = (await h.reply(id)).result;
    assert.ok(isError && content[0].text.startsWith(STALE_HINT) && /ended \(9\)/.test(content[0].text));
  }
  assert.equal(app.started(), 2);
  assert.equal(await h.end(), 0);
});

test('a file counts as replaced when another one takes its place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-proxy-'));
  const file = join(dir, 'node_repl');
  writeFileSync(file, 'one');
  const replaced = replacedSince(file);
  assert.equal(replaced(), false);
  writeFileSync(join(dir, 'next'), 'two!');
  renameSync(join(dir, 'next'), file);
  assert.equal(replaced(), true);
  assert.equal(replacedSince(join(dir, 'none'))(), false);               // missing then and now: unchanged
});
