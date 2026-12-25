// The wiki for Jarvis (ADR 0025, spec/wiki-spec.md): pages come from LiveSync's CouchDB through sync.js, and are searched
// and read from the copy in DATA_DIR. Nothing here can change a note.
import fs from 'node:fs';
import path from 'node:path';
import { servePlugin } from './plugin-kit.js';
import { createSync } from './sync.js';
import { focus, parse, search } from './search.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url)));
const EVERY_MS = 5 * 60_000;
const WAIT_MS = 5000; // the host gives a request 8 s; a first sync may take longer and goes on by itself
const MODEL_CHARS = 6000, FOCUS_CHARS = 2500, VIEW_CHARS = 18000;
const LABELS = Object.entries(manifest.setup.secrets).map(([name, { label }]) => [name, label]);
const FIELDS = { connection: 'couchdb_url', login: 'couchdb_password', passphrase: 'vault_passphrase' };

const sync = createSync({ file: path.join(process.env.DATA_DIR, 'wiki.json') });

// ---- the passwords: as the last request brought them, in memory only ----

let login = null, missing = LABELS.map(([, label]) => label), known = '', running = null;

// Every request goes through here. One without all of them means the person took one away: what is held goes too.
function use(secrets) {
  const now = JSON.stringify(LABELS.map(([name]) => secrets[name] ?? null));
  if (now === known) return;
  known = now;
  missing = LABELS.filter(([name]) => !secrets[name]).map(([, label]) => label);
  login = missing.length ? null : { url: secrets.couchdb_url.trim(), user: secrets.couchdb_user, password: secrets.couchdb_password, passphrase: secrets.vault_passphrase };
  if (login) start();
}

// Syncs until it was done with the login there is now: it may be changed while one is under way.
function start(options) {
  running ??= (async () => {
    let done;
    do { done = login; await sync.run(done, options); options = {}; } while (login && login !== done);
  })().finally(() => { running = null; });
  return running;
}
setInterval(() => { if (login) start(); }, EVERY_MS).unref();

// Waits for the sync under way, but not longer than the host would. Whether it is done.
const settled = () => Promise.race([Promise.resolve(running).then(() => true), new Promise(r => { setTimeout(r, WAIT_MS, false).unref(); })]);

const unset = () => `還沒設定${missing.map(l => `「${l}」`).join('、')}，請到 Jarvis 市集頁的「已安裝」填寫`;

// ---- the pages ----

const parsed = new WeakMap(); // a page keeps its object until its content changes
function pages() {
  return sync.pages().map(p => { if (!parsed.has(p)) parsed.set(p, parse(p)); return parsed.get(p); }).filter(Boolean);
}
function content() {
  const all = pages();
  if (!all.length) throw new Error(`wiki 還沒有內容：${login ? sync.status().error?.message ?? '正在第一次同步，等一下再試' : unset()}`);
  return all;
}

const updatedAt = () => sync.status().syncedAt?.toISOString();
// In words, as the plugin does not know the person's time zone.
function ago(ms) {
  const hours = (Date.now() - ms) / 3_600_000;
  return hours < 1 ? '剛剛' : hours < 24 ? `${Math.floor(hours)} 小時前` : hours < 24 * 60 ? `${Math.floor(hours / 24)} 天前` : new Date(ms).toISOString().slice(0, 10);
}
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…（內容過長，已截斷）` : s);
const source = (p, read) => ({ path: p.path, title: p.title, read });
const open = p => ({ tool: 'wiki.read', input: { path: p.path } });

// What a person should know about the sync, most important first.
function notices() {
  const { error, held, guarded, problems, conflicts, count } = sync.status(), out = [];
  const kept = count ? '現在用的是上次同步的版本。' : '';
  if (!login) out.push({ type: 'callout', tone: 'warn', title: count ? '沒有在同步' : '還沒設定', text: `${unset()}。${kept}` });
  else if (error) out.push({ type: 'callout', tone: 'error', title: '同步失敗', text: `${error.message}。${kept}` });
  if (login && held) out.push({ type: 'callout', tone: 'warn', title: 'wiki 少了一半以上的頁面', text: `上次有 ${held.before} 頁，現在只有 ${held.now} 頁，所以先保留舊版。確定是你刪的，再換成新版。` },
    { type: 'button', label: '換成新版', style: 'danger', confirm: `Jarvis 看到的 wiki 會變成 ${held.now} 頁。你的筆記不受影響。`, action: { tool: 'wiki.sync', input: { accept: true } } });
  if (login && guarded === false) out.push({ type: 'callout', tone: 'warn', title: '唯讀規則不見了', text: '這個帳號現在可能改得到筆記。LiveSync 重建過資料庫的話，要重跑 couchdb-reader.mjs（見 README）。' });
  if (problems.length + conflicts.length) out.push({ type: 'details', summary: `${problems.length + conflicts.length} 個頁面要注意`, children: [{ type: 'list', items: [
    ...problems.map(p => ({ text: p.path, meta: `沒更新：${p.why}`, tone: 'warn' })),
    ...conflicts.map(p => ({ text: p, meta: '兩台裝置改到同一頁，請在 Obsidian 解決衝突', tone: 'warn' })),
  ].slice(0, 30) }] });
  return out;
}

servePlugin({
  manifest,
  async setup(secrets) {
    use(secrets);
    if (!login) return { ok: false, error: unset(), field: LABELS.find(([name]) => !secrets[name])[0] };
    if (!await settled()) return { ok: true }; // it got in, and is still reading
    const { error } = sync.status();
    return error ? { ok: false, error: error.message, field: FIELDS[error.kind] } : { ok: true };
  },
  cards: {
    async window(secrets) {
      use(secrets);
      if (!sync.status().syncedAt) await settled();
      const all = pages(), recent = [...all].sort((a, b) => b.mtime - a.mtime).slice(0, 6);
      return {
        updated_at: updatedAt(),
        view: { type: 'stack', children: [
          ...notices(),
          ...(all.length ? [
            { type: 'search', tool: 'wiki.search', param: 'query', placeholder: '搜尋 wiki…' },
            { type: 'text', mono: true, tone: 'muted', text: `最近更新 · 共 ${all.length} 頁` },
            { type: 'list', items: recent.map(p => ({ text: p.title, meta: ago(p.mtime), action: open(p) })) },
          ] : login && !sync.status().error ? [{ type: 'text', tone: 'muted', text: '正在第一次同步…' }] : []),
          ...(login ? [{ type: 'button', label: '立即同步', action: { tool: 'wiki.sync', input: {} } }] : []),
        ] },
      };
    },
  },
  tools: {
    'wiki.search'({ query = '' }, secrets) {
      use(secrets);
      const hits = search(content(), String(query));
      return {
        result: { hits: hits.map(h => ({ path: h.p.path, title: h.p.title, excerpt: h.excerpt, score: h.score })) },
        sources: hits.map(h => source(h.p, false)),
        updated_at: updatedAt(),
        view: { type: 'list', empty: '沒有符合的頁面', items: hits.map(h => ({ text: h.p.title, meta: h.excerpt, action: open(h.p) })) },
      };
    },
    'wiki.read'({ path: wanted, query }, secrets) {
      use(secrets);
      const p = content().find(x => x.path === wanted);
      if (!p) throw new Error(`wiki 裡沒有這個頁面：${wanted}`);
      return {
        result: { path: p.path, title: p.title, content: query ? focus(p.body, query, FOCUS_CHARS) : cut(p.body, MODEL_CHARS) },
        sources: [source(p, true)],
        updated_at: updatedAt(),
        view: { type: 'stack', children: [
          { type: 'text', title: true, text: p.title },
          { type: 'text', mono: true, tone: 'muted', text: `${p.path} · ${ago(p.mtime)}更新` },
          // [[page|label]] shows as its label; a first heading that says the title again is left out
          { type: 'markdown', text: cut(p.body.replace(/^\s*# (.+)\r?\n/, (line, h) => (h.trim() === p.title ? '' : line)), VIEW_CHARS).replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, page, label) => label || page) },
        ] },
      };
    },
    async 'wiki.sync'({ accept }, secrets) {
      use(secrets);
      if (!login) throw new Error(unset());
      // One under way knows nothing of `accept`, and may have looked before the last change: this one comes after it.
      if (!await settled()) return { result: { done: false }, notice: '還在同步，等一下再看' };
      start({ accept: accept === true });
      if (!await settled()) return { result: { done: false }, notice: '還在同步，等一下再看' };
      const { error, count, held } = sync.status();
      if (error) throw new Error(error.message);
      return { result: { done: true, pages: count, ...(held ? { kept_old: held } : {}) }, notice: held ? '少了一半以上的頁面，先保留舊版' : `同步完成，共 ${count} 頁` };
    },
  },
});
