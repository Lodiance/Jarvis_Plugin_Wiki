// The plugin as the host runs it: its own process, a key, a data folder, and the passwords with each request. The CouchDB
// is test/fake.js behind a real port, so its login is checked too.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PASS, tmp, world } from './fake.js';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), KEY = 'test-key';
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const closing = [];
after(async () => { for (const f of closing) await f(); });
let n = 0;

async function setup(t, pages) {
  const w = await world(pages), state = { down: false, hold: null, asked: 0 };
  const couch = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    state.asked++;
    await state.hold;
    if (state.down) { res.writeHead(503); return res.end('{}'); }
    if (req.headers.authorization !== `Basic ${Buffer.from('reader:reader-secret').toString('base64')}`) { res.writeHead(401); return res.end('{}'); }
    const r = await w.fetchImpl(`http://couch${req.url}`, { body: body || undefined });
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(await r.text());
  });
  const secrets = { couchdb_url: `http://127.0.0.1:${await listen(couch)}/db`, couchdb_user: 'reader', couchdb_password: 'reader-secret', vault_passphrase: PASS };
  const probe = http.createServer(), port = await listen(probe), data = path.join(tmp, `data-${n++}`);
  await new Promise(r => probe.close(r));
  fs.mkdirSync(data);
  const s = { w, state, secrets, data, out: '' };
  s.call = async (route, { body, login = secrets } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { 'x-plugin-key': KEY, ...(login ? { 'x-plugin-secrets': Buffer.from(JSON.stringify(login)).toString('base64url') } : {}) } });
    const text = await r.text();
    s.out += text;
    return { status: r.status, text, ...JSON.parse(text) };
  };
  s.tool = (name, body, login) => s.call(`/tools/wiki.${name}`, { body, login });
  s.card = login => s.call('/cards/window', { login });
  s.start = async login => {
    s.proc = spawn(process.execPath, [path.join(here, 'plugin.js')], { env: { PORT: String(port), PLUGIN_KEY: KEY, DATA_DIR: data, SystemRoot: process.env.SystemRoot ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const o of [s.proc.stdout, s.proc.stderr]) o.on('data', d => { s.out += d; });
    for (let i = 0; i < 100; i++) { try { return await s.call('/health', { login }); } catch { await new Promise(r => setTimeout(r, 50)); } }
    throw new Error('plugin did not start');
  };
  s.stop = () => new Promise(r => { s.proc.once('exit', r); s.proc.kill(); });
  closing.push(async () => { if (s.proc.exitCode === null && !s.proc.signalCode) await s.stop(); couch.closeAllConnections(); await new Promise(r => couch.close(r)); });
  return s;
}
const WIKI = { 'Wiki/index.md': '# 索引\n[[Jarvis|家裡的助理]]', 'Wiki/10-projects/Jarvis.md': '---\ntitle: "Jarvis 主程式"\n---\n# x\n反向代理用 tailscale serve。', 'Wiki/log.md': '反向代理 log', 'Daily_Notes/d.md': '反向代理 DIARY' };

test('not set up: says what is missing and connects to nothing', async t => {
  const s = await setup(t, WIKI);
  const { setup: { ok, error, field } } = await s.start(null);
  assert.deepEqual([ok, field], [false, 'couchdb_url']);
  assert.match(error, /還沒設定「CouchDB 網址」、.*「E2EE 密碼」/);
  const { vault_passphrase, ...three } = s.secrets;
  assert.match((await s.card(three)).text, /還沒設定「E2EE 密碼」，/);
  const r = await s.tool('search', { query: 'x' }, three);
  assert.deepEqual([r.status, /wiki 還沒有內容：還沒設定/.test(r.error)], [500, true]);
  assert.equal(s.state.asked, 0);
});

test('set up: found, read, kept over a restart; no password comes back out anywhere', async t => {
  const s = await setup(t, WIKI);
  assert.deepEqual((await s.start(s.secrets)).setup, { ok: true });
  const hits = await s.tool('search', { query: '反向代理' });
  assert.deepEqual(hits.result.hits.map(h => h.path), ['10-projects/Jarvis.md'], 'neither the diary nor the wiki\'s own rules');
  assert.equal(hits.result.hits[0].title, 'Jarvis 主程式');
  assert.ok(Date.now() - Date.parse(hits.updated_at) < 60_000);
  const page = await s.tool('read', { path: 'index.md' });
  assert.match(page.result.content, /\[\[Jarvis\|家裡的助理\]\]/);
  assert.equal(page.view.children[2].text, '家裡的助理');
  assert.deepEqual(page.sources, [{ path: 'index.md', title: '索引', read: true }]);
  for (const bad of ['../Daily_Notes/d.md', 'log.md']) assert.match((await s.tool('read', { path: bad })).error, /沒有這個頁面/);

  await s.w.put('Wiki/index.md', '# 新的索引');
  assert.equal((await s.tool('sync', {})).result.done, true);
  assert.match((await s.tool('read', { path: 'index.md' })).result.content, /新的索引/);

  await s.stop();
  s.state.down = true;
  assert.equal((await s.start(s.secrets)).setup.ok, false);
  assert.match((await s.card()).text, /同步失敗.*503.*上次同步的版本/);
  assert.equal((await s.tool('search', { query: '反向代理' })).result.hits.length, 1);
  assert.match((await s.tool('sync', {})).error, /503/);
  s.state.down = false;
  assert.equal((await s.tool('sync', {})).result.done, true);
  for (const [name, value] of Object.entries({ PASS, 'the password': 'reader-secret', 'its header': Buffer.from('reader:reader-secret').toString('base64') })) {
    assert.ok(!s.out.includes(value), `${name} in an answer or the log`);
    for (const f of fs.readdirSync(s.data)) assert.ok(!fs.readFileSync(path.join(s.data, f), 'utf8').includes(value), `${name} in ${f}`);
  }
  assert.ok(!fs.readFileSync(path.join(s.data, 'wiki.json'), 'utf8').includes('DIARY'));
});

test('a password taken away stops the sync and the old pages answer; a wrong one is named, and the right one works at once', async t => {
  const s = await setup(t, WIKI);
  await s.start(s.secrets);
  const { vault_passphrase, ...three } = s.secrets;
  assert.match((await s.card(three)).text, /沒有在同步.*還沒設定「E2EE 密碼」/);
  const { asked } = s.state;
  assert.equal((await s.tool('search', { query: '反向代理' }, three)).result.hits.length, 1);
  assert.match((await s.tool('sync', {}, three)).error, /還沒設定/);
  assert.equal(s.state.asked, asked);
  for (const [change, field] of [[{ vault_passphrase: 'wrong-pass' }, 'vault_passphrase'], [{ couchdb_password: 'wrong-pass' }, 'couchdb_password'], [{ couchdb_url: 'http://127.0.0.1:9/db' }, 'couchdb_url']]) {
    const { setup: r } = await s.call('/health', { login: { ...s.secrets, ...change } });
    assert.deepEqual([r.ok, r.field], [false, field]);
    assert.ok(!r.error.includes('wrong-pass'));
  }
  assert.deepEqual((await s.call('/health')).setup, { ok: true });
});

test('a login changed while a sync is under way is used next', async t => {
  const s = await setup(t, WIKI);
  await s.start(null);
  let go;
  s.state.hold = new Promise(r => { go = r; });
  const wrong = s.call('/health', { login: { ...s.secrets, vault_passphrase: 'wrong' } });
  while (!s.state.asked) await new Promise(r => setTimeout(r, 10));
  const right = s.call('/health');
  setTimeout(go, 200);
  await wrong;
  assert.deepEqual((await right).setup, { ok: true });
});

test('half of the pages gone: the old ones stay until a person says so on the card', async t => {
  const s = await setup(t, { ...WIKI, 'Wiki/c.md': 'c', 'Wiki/d.md': 'd' });
  await s.start(s.secrets);
  for (const k of ['wiki/c.md', 'wiki/d.md', 'wiki/log.md']) delete s.w.docs[k];
  assert.deepEqual((await s.tool('sync', {})).result, { done: true, pages: 5, kept_old: { before: 5, now: 2 } });
  const button = (await s.card()).view.children.find(c => c.label === '換成新版');
  assert.equal(button.action.input.accept, true);
  assert.deepEqual((await s.tool('sync', button.action.input)).result, { done: true, pages: 2 });
  assert.ok(!(await s.card()).text.includes('換成新版'));
});
