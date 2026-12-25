// Pages out of what was synced, and finding things in them. No model, no index: a wiki of a few hundred pages is searched as it is.
const ROOT_SKIP = new Set(['claude.md', 'instructions.md', 'log.md']); // the wiki's own rules, not content

// One page as sync.js keeps it -> { path, title, body, mtime }, or null for one that is not content.
export function parse({ path, text, mtime }) {
  if (ROOT_SKIP.has(path.toLowerCase()) || path.split('/').some(s => s.startsWith('.') || s === 'assets')) return null;
  const raw = text.replace(/^\uFEFF/, ''), body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(raw.slice(0, raw.length - body.length)) ?? /^#\s+(.+)$/m.exec(body);
  return { path, title: title?.[1] ?? path.split('/').at(-1).replace(/\.md$/i, ''), body, mtime: Number(mtime) || 0 };
}

// Whitespace-separated terms; long CJK runs also split into bigrams because Chinese has no word breaks.
function terms(query) {
  const out = new Set();
  for (const w of query.toLowerCase().split(/[\s,，、。？?！!]+/).filter(Boolean)) {
    out.add(w);
    if (/^[一-鿿]{3,}$/.test(w)) for (let i = 0; i < w.length - 1; i++) out.add(w.slice(i, i + 2));
  }
  return [...out];
}

function count(haystack, term) {
  let n = 0, i = -1;
  while (n < 20 && (i = haystack.indexOf(term, i + 1)) !== -1) n++;
  return n;
}

export function search(pages, query) {
  const ts = terms(query);
  return pages.map(p => {
    const title = `${p.title} ${p.path}`.toLowerCase(), body = p.body.toLowerCase();
    let score = 0, first = -1;
    for (const t of ts) {
      score += count(title, t) * 5 + count(body, t);
      const at = body.indexOf(t);
      if (at !== -1 && (first === -1 || at < first)) first = at;
    }
    const start = Math.max(0, first - 40);
    return { p, score, excerpt: p.body.slice(start, start + 160).replace(/\s+/g, ' ').trim() };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
}

// With a query, a long page is cut down to its intro plus the `## ` sections that match the query best,
// kept in page order. Whole sections, because a heading like "## 三個指令" is often the only place
// the question's words appear, while the answer sits in its sub-sections.
const INTRO_CHARS = 500, MIN_PIECE = 300;
export function focus(body, query, max) {
  if (body.length <= max) return body;
  const ts = terms(query);
  const sections = body.split(/\r?\n(?=## )/).map((text, i) => {
    const heading = text.split('\n', 1)[0].toLowerCase(), lower = text.toLowerCase();
    // A heading match outranks any amount of body matches: sections that only mention the words in passing come later.
    return { i, text: text.trim(), score: ts.reduce((s, t) => s + count(lower, t) + (heading.includes(t) ? 1000 : 0), 0) };
  });
  const picked = new Map([[0, sections[0].text.slice(0, INTRO_CHARS)]]);
  let used = picked.get(0).length;
  for (const s of sections.slice(1).filter(s => s.score > 0).sort((a, b) => b.score - a.score)) {
    const room = max - used;
    if (room < MIN_PIECE) break;
    const piece = s.text.length <= room ? s.text : `${s.text.slice(0, room)}\n…`;
    picked.set(s.i, piece);
    used += piece.length;
  }
  const out = [];
  let last = -1;
  for (const [i, text] of [...picked].sort((a, b) => a[0] - b[0])) {
    if (i !== last + 1) out.push('…');
    out.push(text);
    last = i;
  }
  if (last !== sections.length - 1) out.push('…');
  return `${out.join('\n\n')}\n\n（只節錄和問題相關的小節；不帶 query 再讀一次可看全文開頭）`;
}
