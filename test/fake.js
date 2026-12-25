// A made-up CouchDB with a vault in it, its chunks encrypted here in LiveSync's format.
import { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSync, GUARD } from '../sync.js';

const { subtle } = crypto;
export const PASS = 'test-passphrase-測試';
const salt = crypto.getRandomValues(new Uint8Array(32));
export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const master = (async () => {
  const p = await subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveBits']);
  return subtle.importKey('raw', await subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, p, 256), 'HKDF', false, ['deriveKey']);
})();
async function encrypt(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), own = crypto.getRandomValues(new Uint8Array(32));
  const key = await subtle.deriveKey({ name: 'HKDF', salt: own, info: new Uint8Array(), hash: 'SHA-256' }, await master, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  return `%=${Buffer.concat([iv, own, Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)))]).toString('base64')}`;
}

let n = 0;
// sealed: with LiveSync's property encryption, where the id is a hash and everything about a file is in `path`
export async function world(pages, { sealed = false } = {}) {
  const docs = { obsydian_livesync_version: { type: 'versioninfo', version: 12 }, '_local/obsidian_livesync_sync_parameters': { protocolVersion: 2, pbkdf2salt: Buffer.from(salt).toString('base64') }, [GUARD]: { validate_doc_update: 'x' } };
  const put = async (at, text, extra = {}) => {
    const id = `h:+${n++}`;
    docs[id] = { _id: id, type: 'leaf', e_: true, data: await encrypt(text) };
    const own = sealed ? `f:${createHash('sha256').update(at.toLowerCase()).digest('hex')}` : at.toLowerCase();
    const doc = { _id: own, _rev: `${n}-x`, path: at, type: 'plain', children: [id], size: Buffer.byteLength(text), mtime: n, eden: {}, ...extra };
    if (sealed) Object.assign(doc, { path: `/\\:${await encrypt(JSON.stringify({ path: doc.path, mtime: doc.mtime, ctime: 0, size: doc.size, children: doc.children }))}`, mtime: 0, size: 0, children: [] });
    docs[own] = doc;
    return own;
  };
  for (const [at, text] of Object.entries(pages)) await put(at, text);
  const asked = []; // the ids asked for by name
  const fetchImpl = async (u, { body }) => {
    const url = new URL(u), at = decodeURIComponent(url.pathname.replace(/^\/db\/?/, '')), json = (o, status = 200) => new Response(JSON.stringify(o), { status });
    if (!at) return json({});
    if (at !== '_all_docs') return docs[at] ? json(docs[at]) : json({}, 404);
    const [from, to] = ['startkey', 'endkey'].map(k => JSON.parse(url.searchParams.get(k)));
    if (body) asked.push(...JSON.parse(body).keys);
    const ids = body ? JSON.parse(body).keys : Object.keys(docs).filter(k => k >= from && k < to).sort();
    return json({ rows: ids.map(k => ({ id: k, doc: docs[k] })) });
  };
  const sync = createSync({ file: path.join(tmp, `${n++}.json`), fetchImpl });
  return { docs, put, sync, asked, fetchImpl, run: (login, o) => sync.run({ url: 'http://couch/db', user: 'u', password: 'p', passphrase: PASS, ...login }, o), texts: () => Object.fromEntries(sync.pages().map(p => [p.path, p.text])) };
}
