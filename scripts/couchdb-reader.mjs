// Makes the account the wiki plugin reads CouchDB with, and the rule that keeps it from writing (spec/wiki-spec.md §6).
//   node scripts/couchdb-reader.mjs https://host/database [name]     asks for the passwords; run by the person, once
// Run again after LiveSync rebuilt the database, which drops the rule and the permission. LiveSync itself goes on as before.
// The rule does not cover `_local` documents, CouchDB asks nobody about those: with this account LiveSync's sync
// parameters could be damaged, but no note changed.
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { GUARD } from '../sync.js';

const ROLE = 'jarvis-reader';
const RULE = `function (newDoc, oldDoc, userCtx) { if (userCtx.roles.indexOf('${ROLE}') !== -1) { throw({ forbidden: 'read only' }); } }`;

// admin: { user, password } of a CouchDB admin. reader: { user, password } to make, or to give a new password.
export async function setUp(url, admin, reader) {
  const db = new URL(url), root = `${db.origin}${db.pathname.replace(/\/+$/, '')}`;
  const authorization = `Basic ${Buffer.from(`${admin.user}:${admin.password}`).toString('base64')}`;
  async function call(at, body, missing = false) {
    const r = await fetch(at, { method: body ? 'PUT' : 'GET', headers: { authorization, 'content-type': 'application/json' }, body: body && JSON.stringify(body), redirect: 'error' });
    if (r.status === 404 && missing) return null;
    if (r.status === 401) throw new Error('CouchDB 不收這個管理員帳號或密碼（401）。什麼都還沒改，可以再執行一次');
    if (!r.ok) throw new Error(`${new URL(at).pathname}：CouchDB 回應 ${r.status}`);
    return r.json();
  }
  const { userCtx } = await call(`${db.origin}/_session`);
  if (!userCtx.roles.includes('_admin')) throw new Error('要用 CouchDB 的管理員帳號');
  if (reader.user === admin.user) throw new Error('唯讀帳號不能和管理員同名');
  await call(root); // the database is there

  const user = `${db.origin}/_users/org.couchdb.user:${encodeURIComponent(reader.user)}`, had = await call(user, null, true);
  if (had && !had.roles.includes(ROLE)) throw new Error(`帳號 ${reader.user} 已經有別的用途，請換一個名稱`);
  // The rule goes in before the account may read, so there is no moment in which it could write.
  const rule = await call(`${root}/${GUARD}`, null, true);
  if (rule?.validate_doc_update !== RULE) await call(`${root}/${GUARD}`, { ...(rule ? { _rev: rule._rev } : {}), _id: GUARD, validate_doc_update: RULE });
  await call(user, { ...(had ? { _rev: had._rev } : {}), _id: `org.couchdb.user:${reader.user}`, name: reader.user, type: 'user', roles: [ROLE], password: reader.password });

  // No members at all means every account may read. Naming the first one would shut out all others, LiveSync's too.
  const security = await call(`${root}/_security`), members = security.members ?? {};
  if ((members.names?.length || members.roles?.length) && !members.roles?.includes(ROLE)) {
    await call(`${root}/_security`, { ...security, members: { ...members, roles: [...(members.roles ?? []), ROLE] } });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, name = 'jarvis-reader'] = process.argv.slice(2);
  if (!url) { console.error('用法：node scripts/couchdb-reader.mjs https://主機/資料庫 [帳號名稱]'); process.exit(1); }
  let quiet = false; // passwords are not shown while typed
  const output = new Writable({ write(chunk, enc, done) { if (!quiet) process.stdout.write(chunk); done(); } });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  const secret = async label => { const answer = rl.question(label); quiet = true; try { return await answer; } finally { quiet = false; process.stdout.write('\n'); } };
  const admin = { user: await rl.question('CouchDB 管理員帳號：'), password: await secret('管理員密碼：') };
  const reader = { user: name, password: await secret(`給 ${name} 的新密碼：`) };
  rl.close();
  try { await setUp(url, admin, reader); console.log(`完成：${name} 可以讀，不能寫`); } catch (e) { console.error(e.message); process.exit(1); }
}
