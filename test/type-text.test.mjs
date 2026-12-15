import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import create, {BANNER} from '../filters/type-text.mjs';
import {loadFilters} from '../proxy.mjs';

async function appOf(target = 'mac') {
  const sent = [];
  const cua = {computer: {target}, getApp: async name => ({name, click: async i => { sent.push(['click', i]); },
    typeText: async (...a) => { sent.push(['typeText', ...a]); }, paste: async (...a) => { sent.push(['paste', ...a]); }})};
  vm.runInNewContext(BANNER, {cua, globalThis: {cua}});
  return {app: await cua.getApp('X'), sent};
}

test('text the runtime would drop is pasted; plain text is typed as before', async () => {
  const {app, sent} = await appOf();
  await app.typeText('abc 123\n');
  await app.typeText('abc日本語123');
  await app.typeText('é😀');
  await app.click(3);
  assert.equal(app.name, 'X');
  assert.deepEqual(sent, [['typeText', 'abc 123\n'], ['paste', 'abc日本語123'], ['paste', 'é😀'], ['click', 3]]);
});

test('breaks at the ends stay key presses, breaks inside are pasted, and the order is kept', async () => {
  const {app, sent} = await appOf();
  await app.typeText('\t一行目\n二行目\n');
  assert.deepEqual(sent, [['typeText', '\t'], ['paste', '一行目\n二行目'], ['typeText', '\n']]);
});

test('a paste that is refused is not followed by the key press, and the error is passed on', async () => {
  const {app, sent} = await appOf();
  const cua = {computer: {target: 'mac'}, getApp: async () => ({typeText: async t => { sent.push(t); }, paste: async () => { throw new Error('refused'); }})};
  vm.runInNewContext(BANNER, {cua, globalThis: {cua}});
  await assert.rejects((await cua.getApp('X')).typeText('日本\n'), /refused/);
  assert.deepEqual(sent, []);
});

test('it can be switched off, leaves other platforms alone, and is loaded after the drop-in filters', async () => {
  assert.equal(create({env: {CUA_PROXY_TYPE_TEXT: 'off'}}), null);
  const {app, sent} = await appOf('linux');
  await app.typeText('日本語');
  assert.deepEqual(sent, [['typeText', '日本語']]);
  assert.equal((await loadFilters({env: {}})).at(-1).name, 'type-text');
});
