// Reads the pages under `Wiki/` out of the CouchDB that Self-hosted LiveSync keeps, and decrypts them (ADR 0025,
// spec/wiki-spec.md §4–5). It only ever reads: GET, and POST to _all_docs. Node built-ins only.
//
// Written against LiveSync 1.0.58, end-to-end encryption V2, with property encryption on or off. Anything else is refused with a
// reason and the last good pages stay. Nothing here logs, and no error text carries the password or the passphrase.
import fs from 'node:fs';
import path from 'node:path';

const FOLDER = 'Wiki/';
const TIMEOUT_MS = 30_000;
const KEYS_MAX = 100, DOCS_MAX = 500; // chunks and files asked for at once
const SEALED = '/\\:'; // what `path` starts with when LiveSync encrypts a file's properties (屬性加密)
const VERSION_DOC = 'obsydian_livesync_version', PARAMETERS_DOC = '_local/obsidian_livesync_sync_parameters';
// What a database may say it uses. These three change how ids are made or only touch obfuscated entries, not what is read here.
const FEATURES = new Set(['encrypted-internal-metadata-v1', 'independent-id-derivation-v1', 'nfc-path-identity-v1']);
export const GUARD = '_design/jarvis-reader'; // scripts/couchdb-reader.mjs puts it there

// The message is for the person, as is. kind: 'connection', 'login', 'passphrase', 'format', 'empty', 'page'.
export class SyncError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

const { subtle } = globalThis.crypto;
const bytes = s => new Uint8Array(Buffer.from(s, 'base64'));

// ---- the database ----

function connect({ url, user, password }, fetchImpl) {
  let base;
  try { base = new URL(url); } catch { throw new SyncError('connection', 'CouchDB 的網址不對'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.pathname.replaceAll('/', '') === '') throw new SyncError('connection', 'CouchDB 的網址要像 https://主機/資料庫名稱，不含帳號密碼');
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  return async function call(at, { keys, missing = false } = {}) {
    let r;
    try {
      r = await fetchImpl(`${root}/${at}`, { method: keys ? 'POST' : 'GET', headers: { authorization, accept: 'application/json', ...(keys ? { 'content-type': 'application/json' } : {}) },
        body: keys && JSON.stringify({ keys }), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (r.ok) return await r.json();
    } catch { throw new SyncError('connection', '連不到 CouchDB，或它的回應讀不完'); }
    if (r.status === 401 || r.status === 403) throw new SyncError('login', 'CouchDB 的帳號密碼不對，或這個帳號不能讀這個資料庫。LiveSync 重建過資料庫的話，要重跑 couchdb-reader.mjs');
    if (r.status === 404 && missing) return null;
    throw new SyncError('connection', r.status === 404 ? 'CouchDB 裡沒有這個資料庫' : `CouchDB 回應 ${r.status}`);
  };
}

async function checkFormat(call) {
  await call('');
  const version = await call(VERSION_DOC, { missing: true });
  if (version?.type !== 'versioninfo') throw new SyncError('format', '這不是 LiveSync 的資料庫');
  const strange = (version.used_features ?? []).filter(f => !FEATURES.has(f));
  if (![12, 13].includes(version.version) || strange.length) throw new SyncError('format', `LiveSync 的資料庫格式不支援（版本 ${version.version}${strange.length ? `，${strange.join('、')}` : ''}）`);
  const parameters = await call(PARAMETERS_DOC, { missing: true });
  if (parameters?.protocolVersion !== 2 || !parameters.pbkdf2salt) throw new SyncError('format', 'LiveSync 沒有開端對端加密，或不是 V2');
  return parameters.pbkdf2salt;
}

// `%=` then base64 of iv (12), salt (32) and the AES-GCM ciphertext.
async function decrypter(passphrase, salt) {
  const secret = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const master = await subtle.importKey('raw', await subtle.deriveBits({ name: 'PBKDF2', salt: bytes(salt), iterations: 310_000, hash: 'SHA-256' }, secret, 256), 'HKDF', false, ['deriveKey']);
  return async data => {
    const b = bytes(data.slice(2));
    const key = await subtle.deriveKey({ name: 'HKDF', salt: b.slice(12, 44), info: new Uint8Array(), hash: 'SHA-256' }, master, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, key, b.slice(44))); }
    catch { throw new SyncError('passphrase', 'E2EE 密碼不對，解不開 wiki'); }
  };
}

const range = prefix => `startkey=${encodeURIComponent(JSON.stringify(prefix))}&endkey=${encodeURIComponent(JSON.stringify(prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)))}&inclusive_end=false`;

// The path inside Wiki/, or null for anything that is not a page of the wiki.
function inWiki(at) {
  at = String(at ?? '').normalize('NFC');
  if (!at.startsWith(FOLDER) || !/\.md$/i.test(at) || /\\|\0/.test(at) || at.split('/').some(s => ['', '.', '..'].includes(s))) return null;
  return at.slice(FOLDER.length);
}

// The files with their properties encrypted. Their ids are hashes, so which of them are the wiki's only shows once `path`
// is decrypted: that is done for every file of the vault, once. The ids that are not the wiki's are remembered in `outside`
// (a hash of the path never means another one), the paths are not, and the content of those files is never asked for.
async function sealed(call, decrypt, outside) {
  const all = (await call(`_all_docs?${range('f:')}`)).rows.map(r => r.id), ids = all.filter(id => !outside.has(id)), docs = [];
  let unreadable = 0;
  for (let i = 0; i < ids.length; i += DOCS_MAX) {
    const { rows } = await call('_all_docs?include_docs=true&conflicts=true', { keys: ids.slice(i, i + DOCS_MAX) });
    await Promise.all(rows.map(async ({ doc }) => {
      if (!doc) return;
      if (!String(doc.path).startsWith(`${SEALED}%=`)) { unreadable++; return; }
      const { path: at, mtime, size, children } = JSON.parse(await decrypt(doc.path.slice(SEALED.length)));
      if (inWiki(at) === null) outside.add(doc._id);
      else docs.push({ ...doc, path: at, mtime, size, children });
    }));
  }
  return { on: all.length > 0, docs, unreadable };
}

// The pages there are now: [{ id, rev, path (inside Wiki/), mtime, size, children, conflict }], and how many files have a
// path that cannot be read. Without property encryption an id is the path in lower case, or as written when the vault
// tells case apart, so both are asked for and nothing outside the folder is.
async function list(call, decrypt, outside) {
  const { on, docs, unreadable } = await sealed(call, decrypt, outside);
  // One or the other: where LiveSync encrypts the properties, a file that shows them was not put there by it.
  if (!on) for (const prefix of [FOLDER.toLowerCase(), FOLDER]) docs.push(...(await call(`_all_docs?include_docs=true&conflicts=true&${range(prefix)}`)).rows.map(r => r.doc));
  const pages = [];
  for (const doc of docs) {
    const at = inWiki(doc?.path);
    if (at === null || doc.deleted || !['plain', 'newnote'].includes(doc.type)) continue;
    pages.push({ id: doc._id, rev: doc._rev, path: at, mtime: doc.mtime, size: doc.size, type: doc.type, children: doc.children, eden: doc.eden, conflict: !!doc._conflicts?.length });
  }
  if (!pages.length) throw unreadable ? new SyncError('format', 'LiveSync 的屬性加密是舊的格式，看不出哪些是 wiki 的頁面') : new SyncError('empty', 'CouchDB 裡沒有 Wiki/ 的頁面');
  return { pages, unreadable };
}

async function read(call, decrypt, page) {
  if (page.type !== 'plain' || !Array.isArray(page.children)) throw new SyncError('page', '不是文字檔');
  if (Object.keys(page.eden ?? {}).length) throw new SyncError('format', 'LiveSync 開了 Eden 內容塊，這個格式不支援');
  const parts = [];
  for (let i = 0; i < page.children.length; i += KEYS_MAX) {
    const { rows } = await call('_all_docs?include_docs=true', { keys: page.children.slice(i, i + KEYS_MAX) });
    for (const { doc } of rows) {
      if (!doc) throw new SyncError('page', '有內容塊還沒同步到');
      // A chunk that is not encrypted could be from anyone who can write to the database, passphrase or not.
      if (doc.type !== 'leaf' || doc.e_ !== true || !String(doc.data).startsWith('%=')) throw new SyncError('format', '有內容塊沒加密，或加密的版本不支援');
      parts.push(await decrypt(doc.data));
    }
  }
  const text = parts.join('');
  if (Buffer.byteLength(text) !== page.size) throw new SyncError('page', '大小不符，內容可能不完整');
  return text;
}

// Whether the rule that keeps the reader's account from writing is there.
async function guarded(call) {
  return !!(await call(GUARD, { missing: true }))?.validate_doc_update;
}

// ---- keeping them ----

// file: where the pages are kept (JSON; written beside it and renamed, so it is the old version or the new one).
// Its modification time is when it was last in step with the database.
export function createSync({ file, fetchImpl = fetch }) {
  let pages = new Map(), syncedAt = null, running = null; // id -> { rev, path, mtime, text }
  const outside = new Set();
  let last = { error: null, problems: [], conflicts: [], held: null, guarded: null };
  try {
    pages = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).pages));
    syncedAt = fs.statSync(file).mtime;
  } catch { /* none yet, or unreadable: the next sync writes it anew */ }

  async function once(login, { accept }) {
    const call = connect(login, fetchImpl);
    const decrypt = await decrypter(login.passphrase, await checkFormat(call));
    const { pages: now, unreadable } = await list(call, decrypt, outside), problems = [], next = new Map();
    if (unreadable) problems.push({ path: `${unreadable} 個檔案`, why: '屬性加密是舊的格式，看不出是不是 wiki 的頁面' });
    const changed = now.filter(p => pages.get(p.id)?.rev !== p.rev || pages.get(p.id)?.path !== p.path);
    // With nothing new to decrypt, a passphrase that was changed to a wrong one would go unnoticed.
    if (!changed.length) await read(call, decrypt, now.reduce((a, b) => (b.size < a.size ? b : a))).catch(e => { if (e.kind !== 'page') throw e; });
    // ponytail: one page after the other; fetch chunks of several pages together if a first sync ever takes too long
    const fresh = new Map();
    for (const p of changed) {
      try { fresh.set(p.id, { rev: p.rev, path: p.path, mtime: p.mtime, text: await read(call, decrypt, p) }); }
      catch (e) {
        if (e.kind !== 'page') throw e;
        problems.push({ path: p.path, why: e.message }); // this page stays as it was; the others go on
      }
    }
    for (const p of now) { const page = fresh.get(p.id) ?? pages.get(p.id); if (page) next.set(p.id, page); }
    const state = { error: null, problems, conflicts: now.filter(p => p.conflict).map(p => p.path), held: null, guarded: await guarded(call) };
    // Half of the wiki gone looks more like a database being rebuilt than like a person tidying up.
    if (now.length * 2 <= pages.size && !accept) return { ...state, held: { before: pages.size, now: now.length } };
    if (fresh.size || next.size !== pages.size) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ pages: Object.fromEntries(next) }));
      fs.renameSync(`${file}.tmp`, file);
      pages = next;
      syncedAt = fs.statSync(file).mtime;
    } else if (pages.size) {
      syncedAt = new Date();
      fs.utimesSync(file, syncedAt, syncedAt);
    }
    return state;
  }

  return {
    pages: () => [...pages.values()],
    status: () => ({ ...last, syncedAt, count: pages.size }),
    // login: { url, user, password, passphrase }. accept: take a version with half of the pages gone.
    // Never throws for what a person can fix: status().error says it. Asked again meanwhile, it is the same run.
    run(login, { accept = false } = {}) {
      running ??= once(login, { accept })
        .catch(e => ({ ...last, error: e instanceof SyncError ? { kind: e.kind, message: e.message } : { kind: 'internal', message: '同步時出錯' } }))
        .then(state => { last = state; })
        .finally(() => { running = null; });
      return running.then(() => this.status());
    },
  };
}
