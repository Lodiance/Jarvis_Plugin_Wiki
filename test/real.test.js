// sync.js against a real CouchDB and the real LiveSync (its command line tool), with a made-up vault.
//   COUCH=http://127.0.0.1:5995 COUCH_ADMIN=admin:password LIVESYNC_CLI=<...>/src/apps/cli/dist/index.cjs node --test test/real.test.js
// Skipped without them. How to get both: spec/wiki-spec.md §7. Only for a scratch CouchDB: it makes and drops databases.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSync, GUARD } from '../sync.js';
import { setUp } from '../scripts/couchdb-reader.mjs';

const { COUCH, COUCH_ADMIN, LIVESYNC_CLI } = process.env;
const skip = COUCH && COUCH_ADMIN && LIVESYNC_CLI ? false : 'COUCH, COUCH_ADMIN, LIVESYNC_CLI are not set';
if (!skip && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(COUCH)) throw new Error('only a CouchDB on this machine');
const [adminUser, adminPassword] = (COUCH_ADMIN ?? ':').split(':');
const PASS = 'test-passphrase-測試', ADMIN = { user: adminUser, password: adminPassword };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-real-')), made = [];

async function couch(at, { method = 'GET', body, as = [adminUser, adminPassword] } = {}) {
  const r = await fetch(`${COUCH}/${at}`, { method, headers: { authorization: `Basic ${Buffer.from(as.join(':')).toString('base64')}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
after(async () => {
  for (const db of made) await couch(db, { method: 'DELETE' });
  for (const db of made) { const at = `_users/org.couchdb.user:reader-${db}`, u = (await couch(at)).body; if (u._rev) await couch(`${at}?rev=${u._rev}`, { method: 'DELETE' }); }
  fs.rmSync(tmp, { recursive: true, force: true });
});

// A database and devices that sync with it. settings: LiveSync settings that differ from its defaults.
let n = 0;
async function world(settings = {}, as = [adminUser, adminPassword], prepare = () => {}) {
  const db = `wiki-real-${process.pid}-${n++}`;
  made.push(db);
  await couch('_users', { method: 'PUT' });
  await couch(db, { method: 'PUT' });
  await prepare(db);
  const url = `${COUCH}/${db}`;
  const device = async name => {
    const dir = path.join(tmp, db, name), vault = path.join(dir, 'vault'), file = path.join(dir, 'settings.json');
    fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
    fs.mkdirSync(vault);
    const cli = (...args) => promisify(execFile)(process.execPath, [LIVESYNC_CLI, ...args], { timeout: 60_000 });
    await cli('init-settings', '--force', file);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), remoteType: '', couchDB_URI: COUCH, couchDB_USER: as[0], couchDB_PASSWORD: as[1], couchDB_DBNAME: db,
      encrypt: true, passphrase: PASS, isConfigured: true, liveSync: false, syncOnStart: false, usePluginSync: false, ...settings }));
    const run = (...command) => cli(path.join(dir, 'db'), '--vault', vault, '--settings', file, ...command);
    return {
      vault, run,
      write: (at, text) => { fs.mkdirSync(path.dirname(path.join(vault, at)), { recursive: true }); fs.writeFileSync(path.join(vault, at), text); },
      read: at => fs.readFileSync(path.join(vault, at), 'utf8'),
      async sync() { await run('--ignore-offline-deletion-limit', 'mirror'); await run('sync'); await run('--ignore-offline-deletion-limit', 'mirror'); },
    };
  };
  const calls = [], reader = { user: `reader-${db}`, password: 'reader-password' };
  const file = path.join(tmp, db, 'data', 'wiki.json');
  const fetchImpl = (u, o) => { calls.push({ method: o.method, url: decodeURIComponent(u), body: o.body }); return fetch(u, o); };
  return { db, url, device, calls, file, reader, sync: createSync({ file, fetchImpl }), login: { url, ...reader, passphrase: PASS } };
}
const texts = sync => Object.fromEntries(sync.pages().map(p => [p.path, p.text]).sort());

describe('real LiveSync', { skip, concurrency: 6 }, () => {

for (const usePathObfuscation of [false, true]) test(`follows what a real vault does, and reads nothing else (property encryption ${usePathObfuscation ? 'on' : 'off'})`, async () => {
  const w = await world({ usePathObfuscation }), a = await w.device('a'), b = await w.device('b');
  const long = Array.from({ length: 4000 }, (_, i) => `第 ${i} 行，內容 ${i * 7919}`).join('\n');
  a.write('Wiki/index.md', '# 索引\n- [[Jarvis]] 🎄\n');
  a.write('Wiki/10-projects/Jarvis.md', '\uFEFF# Jarvis\r\n\r\nCRLF\r\n');
  a.write('Wiki/長 頁面.md', long);
  a.write('Wiki/old name.md', '會改名');
  a.write('Wiki/gone.md', '會刪掉');
  a.write('Wiki/empty.md', '');
  a.write('Daily_Notes/2026-12-24.md', 'PRIVATE-DIARY');
  a.write('Wikipedia/no.md', 'NOT-THE-WIKI');
  await a.sync();
  await setUp(w.url, ADMIN, w.reader);
  let s = await w.sync.run(w.login);
  assert.equal(s.error, null);
  assert.deepEqual(s.problems, []);
  assert.equal(s.guarded, true);
  assert.deepEqual(texts(w.sync), { '10-projects/Jarvis.md': '\uFEFF# Jarvis\r\n\r\nCRLF\r\n', 'empty.md': '', 'gone.md': '會刪掉', 'index.md': '# 索引\n- [[Jarvis]] 🎄\n', 'old name.md': '會改名', '長 頁面.md': long });

  // every chunk there is was asked for, but the diary's and the other folder's
  const asked = () => new Set(w.calls.flatMap(c => (c.body ? JSON.parse(c.body).keys : [])).filter(id => id.startsWith('h:')));
  const chunks = async () => (await couch(`${w.db}/_all_docs?startkey=${encodeURIComponent('"h:"')}&endkey=${encodeURIComponent('"h;"')}`)).body.rows.map(r => r.id);
  const before = asked(), others = (await chunks()).filter(id => !before.has(id));
  assert.equal(others.length, 2);

  a.write('Wiki/new.md', '新的');
  a.write('Wiki/index.md', '# 索引\n改過了\n');
  fs.renameSync(path.join(a.vault, 'Wiki/old name.md'), path.join(a.vault, 'Wiki/new name.md'));
  fs.rmSync(path.join(a.vault, 'Wiki/gone.md'));
  await a.sync();
  w.calls.length = 0;
  s = await w.sync.run(w.login);
  assert.equal(s.error, null);
  assert.deepEqual(Object.keys(texts(w.sync)), ['10-projects/Jarvis.md', 'empty.md', 'index.md', 'new name.md', 'new.md', '長 頁面.md']);
  assert.equal(texts(w.sync)['index.md'], '# 索引\n改過了\n');
  assert.ok(asked().size <= 3 && before.size > 5, 'an unchanged page is not fetched again'); // new, index, and the renamed one

  // the other device still gets everything, and what it writes comes through, with the rule in place
  await b.sync();
  assert.equal(b.read('Wiki/index.md'), '# 索引\n改過了\n');
  b.write('Wiki/from b.md', '另一台寫的');
  await b.sync();
  await a.sync();
  assert.equal(a.read('Wiki/from b.md'), '另一台寫的');
  await w.sync.run(w.login);
  assert.equal(texts(w.sync)['from b.md'], '另一台寫的');

  // nothing but reads; the diary and its chunks never asked for; no secret in what is kept
  assert.ok(w.calls.every(c => c.method === 'GET' || (c.method === 'POST' && c.url.includes('/_all_docs'))));
  assert.ok(!w.calls.some(c => others.some(id => c.body?.includes(id) || c.url.includes(id))));
  assert.ok(!/PRIVATE-DIARY|Daily_Notes|NOT-THE-WIKI|test-passphrase|reader-password/.test(fs.readFileSync(w.file, 'utf8')));

  // after a restart the pages are there without the database
  assert.deepEqual(texts(createSync({ file: w.file })), texts(w.sync));

  // both devices change one page while apart
  a.write('Wiki/new.md', 'A 的版本');
  b.write('Wiki/new.md', 'B 的版本，比較長');
  await b.run('mirror'); await a.sync(); await b.run('sync');
  s = await w.sync.run(w.login);
  assert.equal(s.error, null);
  assert.deepEqual(s.conflicts, ['new.md']);
  assert.match(texts(w.sync)['new.md'], /的版本/);
});

test('keeps the last good pages when something is wrong', async () => {
  const w = await world(), a = await w.device('a');
  for (let i = 0; i < 6; i++) a.write(`Wiki/p${i}.md`, `頁面 ${i}`);
  await a.sync();
  await setUp(w.url, ADMIN, w.reader);
  await w.sync.run(w.login);
  const good = texts(w.sync), { syncedAt } = w.sync.status();
  const fails = async (login, kind) => {
    const s = await w.sync.run({ ...w.login, ...login });
    assert.equal(s.error?.kind, kind);
    assert.ok(!/test-passphrase|reader-password|wrong/.test(s.error.message));
    assert.deepEqual(texts(w.sync), good);
    assert.equal(+s.syncedAt, +syncedAt);
  };
  await fails({ passphrase: 'wrong' }, 'passphrase'); // with nothing new to read
  await fails({ password: 'wrong' }, 'login');
  await fails({ url: 'http://127.0.0.1:9/x' }, 'connection');
  await fails({ url: `${w.url}-none` }, 'connection');
  a.write('Wiki/p0.md', '改過');
  await a.sync();
  await fails({ passphrase: 'wrong' }, 'passphrase');

  // a page whose chunk has not arrived stays as it was, the others go on
  a.write('Wiki/p1.md', '也改過');
  await a.sync();
  const p1 = (await couch(`${w.db}/${encodeURIComponent('wiki/p1.md')}`)).body, chunk = (await couch(`${w.db}/${encodeURIComponent(p1.children[0])}`)).body;
  await couch(`${w.db}/${encodeURIComponent(chunk._id)}?rev=${chunk._rev}`, { method: 'DELETE' });
  let s = await w.sync.run(w.login);
  assert.equal(s.error, null);
  assert.deepEqual(s.problems.map(p => p.path), ['p1.md']);
  assert.equal(texts(w.sync)['p0.md'], '改過');
  assert.equal(texts(w.sync)['p1.md'], '頁面 1');

  // most of it gone: waits for a person
  for (let i = 2; i < 6; i++) fs.rmSync(path.join(a.vault, `Wiki/p${i}.md`));
  await a.sync();
  s = await w.sync.run(w.login);
  assert.deepEqual(s.held, { before: 6, now: 2 });
  assert.equal(w.sync.pages().length, 6);
  s = await w.sync.run(w.login, { accept: true });
  assert.equal(s.held, null);
  assert.equal(w.sync.pages().length, 2);

  // somebody who can write to the database but has no passphrase
  await couch(`${w.db}/${encodeURIComponent('h:+forged')}`, { method: 'PUT', body: { type: 'leaf', data: 'forged' } });
  await couch(`${w.db}/${encodeURIComponent('wiki/forged.md')}`, { method: 'PUT', body: { type: 'plain', path: 'Wiki/forged.md', children: ['h:+forged'], size: 6, mtime: 1, ctime: 1, eden: {} } });
  s = await w.sync.run(w.login);
  assert.equal(s.error.kind, 'format');
  assert.equal(w.sync.pages().length, 2);
});

test('the account can read and not write', async () => {
  const w = await world(), a = await w.device('a');
  a.write('Wiki/a.md', 'a');
  await a.sync();
  await setUp(w.url, ADMIN, w.reader);
  await setUp(w.url, ADMIN, w.reader); // again changes nothing
  const as = [w.reader.user, w.reader.password], security = (await couch(`${w.db}/_security`)).body, doc = (await couch(`${w.db}/${encodeURIComponent('wiki/a.md')}`, { as })).body;
  assert.equal(doc.path, 'Wiki/a.md');
  const refused = async (at, method, body) => assert.ok([401, 403].includes((await couch(`${w.db}${at}`, { method, body, as })).status), `${method} ${at}`);
  await refused('/x', 'PUT', { a: 1 });
  await refused(`/${encodeURIComponent('wiki/a.md')}`, 'PUT', { ...doc, size: 0 });
  await refused(`/${encodeURIComponent('wiki/a.md')}?rev=${doc._rev}`, 'DELETE');
  await refused(`/${GUARD}`, 'PUT', { ...(await couch(`${w.db}/${GUARD}`)).body, validate_doc_update: undefined });
  await couch(`${w.db}/_security`, { method: 'PUT', body: {}, as }); // CouchDB answers 500, so what counts is that nothing changed
  assert.deepEqual((await couch(`${w.db}/_security`)).body, security);
  await refused('', 'DELETE');
  const bulk = await couch(`${w.db}/_bulk_docs`, { method: 'POST', body: { docs: [{ _id: 'y' }], new_edits: true }, as });
  assert.ok(bulk.body.every?.(r => r.error === 'forbidden') ?? bulk.status === 403);
  await couch(`${w.db}/_bulk_docs`, { method: 'POST', body: { docs: [{ _id: 'z', _rev: '1-abc' }], new_edits: false }, as });
  assert.equal((await couch(`${w.db}/z`)).status, 404);
  await refused('/_purge', 'POST', { [doc._id]: [doc._rev] });
  // What the rule does not cover (spec §6): here so that a change is noticed.
  assert.equal((await couch(`${w.db}/_local/x`, { method: 'PUT', body: {}, as })).status, 201);
});

test('an account of LiveSync\'s own is not shut out, whether the database named its members or not', async () => {
  const own = [`livesync-${process.pid}`, 'own-password'], at = `_users/org.couchdb.user:${own[0]}`;
  await couch(at, { method: 'PUT', body: { name: own[0], password: own[1], roles: [], type: 'user' } });
  for (const members of [{}, { names: [own[0]] }]) {
    const w = await world({}, own, db => couch(`${db}/_security`, { method: 'PUT', body: { members, admins: { roles: ['_admin'] } } })), a = await w.device('a');
    a.write('Wiki/a.md', '一');
    await a.sync();
    await setUp(w.url, ADMIN, w.reader);
    a.write('Wiki/b.md', '二');
    await a.sync();
    assert.equal((await w.sync.run(w.login)).error, null);
    assert.deepEqual(texts(w.sync), { 'a.md': '一', 'b.md': '二' });
  }
  await couch(`${at}?rev=${(await couch(at)).body._rev}`, { method: 'DELETE' });
});

test('LiveSync rebuilds the database', async () => {
  const w = await world(), a = await w.device('a');
  for (const p of ['a', 'b', 'c']) a.write(`Wiki/${p}.md`, p);
  await a.sync();
  await setUp(w.url, ADMIN, w.reader);
  await w.sync.run(w.login);
  a.write('Wiki/a.md', '重建後');
  await a.run('--force', 'rebuild');
  const s = await w.sync.run(w.login);
  assert.equal(s.error.kind, 'login'); // the permission went with the old database
  assert.equal(w.sync.pages().length, 3);
  await setUp(w.url, ADMIN, w.reader);
  assert.equal((await w.sync.run(w.login)).error, null);
  assert.equal(w.sync.status().guarded, true);
  assert.equal(texts(w.sync)['a.md'], '重建後');
});

test('other settings: read when they are the same format, refused when not', async () => {
  for (const [settings, kind] of [[{ handleFilenameCaseSensitive: true }, null], [{ handleFilenameCaseSensitive: true, usePathObfuscation: true }, null], [{ encrypt: false, passphrase: '' }, 'format'], [{ E2EEAlgorithm: 'forceV1' }, 'format']]) {
    const w = await world(settings), a = await w.device('a');
    a.write('Wiki/Case.md', '大小寫');
    await a.sync();
    await setUp(w.url, ADMIN, w.reader);
    const s = await w.sync.run(w.login);
    assert.equal(s.error?.kind ?? null, kind, JSON.stringify(settings));
    assert.equal(w.sync.pages().length, kind ? 0 : 1);
  }
});

});
