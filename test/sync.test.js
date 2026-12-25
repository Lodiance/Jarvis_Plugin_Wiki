// sync.js without a CouchDB: test/fake.js is a made-up one. test/real.test.js is the one that proves the format; this one
// runs anywhere, in a few seconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './fake.js';

test('reads the wiki and nothing beside it', async () => {
  const w = await world({ 'Wiki/a.md': '# 一 🎄\r\n', 'Wiki/sub/b.md': '二', 'Wiki2/c.md': 'no', 'Daily_Notes/d.md': 'no', 'Wiki/pic.png': 'no' });
  await w.put('Wiki/old.md', 'no', { deleted: true });
  const s = await w.run();
  assert.equal(s.error, null);
  assert.deepEqual(w.texts(), { 'a.md': '# 一 🎄\r\n', 'sub/b.md': '二' });
});

test('a path that leads out of the folder is left out', async () => {
  const w = await world({ 'Wiki/a.md': 'a' });
  for (const [i, bad] of ['Wiki/../x.md', 'Daily_Notes/x.md', 'Wiki/a\\..\\x.md', 'Wiki//x.md', undefined].entries()) await w.put(`wiki/bad${i}`, 'x', { path: bad });
  await w.run();
  assert.deepEqual(w.texts(), { 'a.md': 'a' });
});

test('what it cannot be sure of is refused, and the pages stay', async () => {
  for (const [change, kind] of [
    [d => { d.obsydian_livesync_version = { type: 'versioninfo', version: 13, used_features: ['something-new'] }; }, 'format'],
    [d => { d.obsydian_livesync_version = { type: 'versioninfo', version: 14 }; }, 'format'],
    [d => { d['_local/obsidian_livesync_sync_parameters'].protocolVersion = 3; }, 'format'],
    [d => { delete d[d['wiki/a.md'].children[0]].e_; }, 'format'],
    [d => { d['wiki/a.md'].eden = { 'h:1': { data: 'x', epoch: 1 } }; }, 'format'],
    [d => { for (const k of Object.keys(d)) if (k.startsWith('wiki/')) delete d[k]; }, 'empty'],
  ]) {
    const w = await world({ 'Wiki/a.md': 'a', 'Wiki/b.md': 'bb' });
    await w.run();
    change(w.docs);
    if (w.docs['wiki/a.md']) w.docs['wiki/a.md']._rev = '9-new';
    const s = await w.run();
    assert.equal(s.error?.kind, kind, String(change));
    assert.deepEqual(w.texts(), { 'a.md': 'a', 'b.md': 'bb' });
  }
});

test('a page of the wrong size stays as it was; a wrong passphrase is noticed with nothing new', async () => {
  const w = await world({ 'Wiki/a.md': 'a', 'Wiki/b.md': 'bb' });
  await w.run();
  assert.equal((await w.run({ passphrase: 'wrong' })).error.kind, 'passphrase');
  assert.equal((await w.run()).error, null);
  await w.put('Wiki/a.md', 'new', { size: 99 });
  const s = await w.run();
  assert.deepEqual(s.problems, [{ path: 'a.md', why: '大小不符，內容可能不完整' }]);
  assert.equal(w.texts()['a.md'], 'a');
});

test('an address with a password in it, or without a database, is refused', async () => {
  const w = await world({ 'Wiki/a.md': 'a' });
  for (const url of ['http://u:secret@couch/db', 'http://couch/', 'ftp://couch/db', 'nonsense']) {
    const { error } = await w.run({ url });
    assert.equal(error.kind, 'connection');
    assert.ok(!error.message.includes('secret'));
  }
});

test('property encryption: the same pages, the rest of the vault looked at once and never opened', async () => {
  const w = await world({ 'Wiki/a.md': '一', 'Wiki/sub/B.md': '二', 'Daily_Notes/d.md': 'DIARY', 'Wiki/pic.png': 'no' }, { sealed: true });
  const gone = await w.put('Wiki/old.md', 'no', { deleted: true }), out = await w.put('Wiki/../x.md', 'no'), diary = Object.keys(w.docs).find(k => k.startsWith('f:') && k !== gone && k !== out);
  assert.ok(diary);
  assert.equal((await w.run()).error, null);
  assert.deepEqual(w.texts(), { 'a.md': '一', 'sub/B.md': '二' });
  assert.equal(w.asked.filter(id => id.startsWith('h:')).length, 2, 'only the chunks of the two pages');
  const first = w.asked.splice(0).filter(id => id.startsWith('f:'));
  await w.put('Wiki/a.md', '改過');
  assert.equal((await w.run()).error, null);
  assert.deepEqual(w.texts(), { 'a.md': '改過', 'sub/B.md': '二' });
  assert.deepEqual([first.length, w.asked.filter(id => id.startsWith('f:')).length], [6, 3], 'a, b and the deleted one are looked at again');
  assert.equal((await w.run({ passphrase: 'wrong' })).error.kind, 'passphrase');

  // A file that shows its path was not written by this vault's LiveSync; one in the format before V2 is reported.
  w.docs['wiki/forged.md'] = { _id: 'wiki/forged.md', _rev: '1-x', path: 'Wiki/forged.md', type: 'plain', children: [], size: 0, eden: {} };
  w.docs['f:old'] = { _id: 'f:old', _rev: '1-x', path: '%old', type: 'plain', children: [], size: 0, eden: {} };
  const s = await w.run();
  assert.deepEqual([s.error, s.problems.length], [null, 1]);
  assert.match(s.problems[0].path, /^1 個檔案/);
  assert.deepEqual(Object.keys(w.texts()).sort(), ['a.md', 'sub/B.md']);
});

test('the reader script: an admin CouchDB refuses is said in words, and nothing was written', async () => {
  const { setUp } = await import('../scripts/couchdb-reader.mjs'), http = await import('node:http'), seen = [];
  const server = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(setUp(`http://127.0.0.1:${server.address().port}/obsidian`, { user: 'a', password: 'b' }, { user: 'r', password: 'c' }), /帳號或密碼（401）。什麼都還沒改/);
    assert.deepEqual(seen, ['GET /_session']);
  } finally { server.close(); }
});
