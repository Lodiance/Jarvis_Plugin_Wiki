// Jarvis plugin kit, spec 0.7 (spec/plugin-spec.md). Copy this file into your plugin folder; do not edit the copy.
// The canonical version lives in the Jarvis repo at plugin-kit/plugin-kit.js, and its tests check that the
// example plugins carry an identical copy.
//
// Serves the four endpoints the Jarvis host calls (ADR 0008):
//   GET /manifest   GET /cards/:id   POST /tools/:name   GET /health
// A manifest with `mcp` (0.7, ADR 0017) offers its tools over MCP at that path instead of /tools/:name; cards,
// the manifest and health stay as they are. The handlers are written the same way in both modes.
// Every request must carry the x-plugin-key the host gave this process; anything else gets 401.
import http from 'node:http';

// The plugin spec this copy of the kit was written for. `npm run plugin:check` compares a plugin's copy with
// the host's and names both versions when they differ.
export const KIT_SPEC = '0.7';

export function servePlugin({ manifest, cards = {}, tools = {}, setup }) {
  const key = process.env.PLUGIN_KEY;
  if (!key) throw new Error('PLUGIN_KEY is not set; plugins are started by the Jarvis host');
  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const mcp = typeof manifest.mcp === 'string' ? mcpServer(manifest, tools) : null;
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-plugin-key'] !== key) return send(res, 401, { error: 'bad plugin key' });
    const { pathname } = new URL(req.url, 'http://plugin');
    // ADR 0012: only the secret names this manifest declares and the person has filled in, never logged here.
    let secrets = {};
    const secretsHeader = req.headers['x-plugin-secrets'];
    if (secretsHeader) { try { secrets = JSON.parse(Buffer.from(String(secretsHeader), 'base64url').toString('utf8')); } catch {} }
    try {
      if (req.method === 'GET' && pathname === '/manifest') return send(res, 200, manifest);
      if (req.method === 'GET' && pathname === '/health') {
        if (!setup) return send(res, 200, { ok: true, version: manifest.version });
        let setupResult;
        try { setupResult = await setup(secrets); } catch (e) { setupResult = { ok: false, error: e.message }; }
        return send(res, 200, { ok: true, version: manifest.version, setup: setupResult });
      }
      const card = /^\/cards\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && card) {
        if (!cards[card[1]]) return send(res, 404, { error: 'no such card' });
        return send(res, 200, await cards[card[1]](secrets));
      }
      if (mcp && pathname === manifest.mcp) {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const [code, body] = await mcp(req.headers, raw, secrets);
        return send(res, code, body);
      }
      const tool = /^\/tools\/([^/]+)$/.exec(pathname);
      if (req.method === 'POST' && tool && !mcp) {
        const name = decodeURIComponent(tool[1]);
        if (!tools[name]) return send(res, 404, { error: 'no such tool' });
        let raw = '';
        for await (const chunk of req) raw += chunk;
        return send(res, 200, await tools[name](raw ? JSON.parse(raw) : {}, secrets));
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  }).listen(Number(process.env.PORT), process.env.HOST ?? '127.0.0.1');

  // On a PC the host runs plugins as child processes and keeps our stdin open. When the host exits, even
  // by a crash, the pipe closes and we leave too instead of lingering on a port nobody calls.
  if (process.env.PLUGIN_EXIT_WITH_HOST === '1') {
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('error', () => process.exit(0));
    process.stdin.resume();
  }
  return server;
}

// ---- MCP 2026-07-28 (spec/plugin-spec.md §11): Streamable HTTP, JSON answers only, no session ----

export const MCP_VERSION = '2026-07-28';
const MCP_TYPES = { string: { type: 'string' }, number: { type: 'number' }, boolean: { type: 'boolean' }, 'string[]': { type: 'array', items: { type: 'string' } } };
const TOOLS_TTL_MS = 300_000;

// Mcp-Name arrives plain or as =?base64?…?=
const decodeName = v => { const m = /^=\?base64\?(.*)\?=$/.exec(v ?? ''); return m ? Buffer.from(m[1], 'base64').toString('utf8') : v; };

// The answer to one POST to the MCP path, as [HTTP status, JSON body]. Tool names drop the `<id>.` prefix the
// manifest uses; a handler's Jarvis tool response becomes the MCP result: `result` for the model as
// structuredContent (and as text), what is for the screen under _meta["jarvis/result"], a throw as isError.
function mcpServer(manifest, tools) {
  const prefix = `${manifest.id}.`;
  const declared = (manifest.tools ?? []).filter(t => t.name.startsWith(prefix));
  const list = declared.map(t => ({
    name: t.name.slice(prefix.length),
    description: t.description ?? t.name,
    inputSchema: { type: 'object', properties: Object.fromEntries(Object.entries(t.input ?? {}).map(([k, type]) => [k, MCP_TYPES[type]])) },
  }));
  const serverInfo = { name: manifest.id, version: manifest.version ?? '0.0.0' };
  const meta = extra => ({ ...extra, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo, ...extra?._meta } });
  const error = (status, id, code, message, data) => [status, { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }];
  const versionError = (id, requested) => error(400, id, -32022, 'Unsupported protocol version', { supported: [MCP_VERSION], requested: String(requested ?? '') });

  return async (headers, raw, secrets) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return error(400, null, -32700, 'Parse error'); }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(400, msg?.id, -32600, 'Invalid request');
    const { id, method } = msg;
    const params = msg.params ?? {};
    // an earlier client's handshake: say which version this server speaks
    if (method === 'initialize') return versionError(id, params.protocolVersion);
    const version = headers['mcp-protocol-version'];
    if (!version) return error(400, id, -32020, 'MCP-Protocol-Version header is required');
    const _meta = params._meta ?? {};
    const inBody = _meta['io.modelcontextprotocol/protocolVersion'];
    if (inBody === undefined || _meta['io.modelcontextprotocol/clientCapabilities'] === undefined) return error(400, id, -32602, 'params._meta needs protocolVersion and clientCapabilities');
    if (inBody !== version) return error(400, id, -32020, 'MCP-Protocol-Version header does not match params._meta');
    if (version !== MCP_VERSION) return versionError(id, version);
    if (headers['mcp-method'] !== method) return error(400, id, -32020, 'Mcp-Method header does not match the method');
    const ok = result => [200, { jsonrpc: '2.0', id, result: meta({ resultType: 'complete', ...result }) }];

    if (method === 'server/discover') return ok({ supportedVersions: [MCP_VERSION], capabilities: { tools: {} }, ttlMs: TOOLS_TTL_MS, cacheScope: 'private' });
    if (method === 'tools/list') return ok({ tools: list, ttlMs: TOOLS_TTL_MS, cacheScope: 'private' });
    if (method !== 'tools/call') return error(404, id, -32601, `Method not found: ${method}`);

    if (decodeName(headers['mcp-name']) !== params.name) return error(400, id, -32020, 'Mcp-Name header does not match params.name');
    const handler = declared.some(t => t.name === prefix + params.name) ? tools[prefix + params.name] : null;
    if (!handler) return error(400, id, -32602, `Unknown tool: ${params.name}`);
    let out;
    try { out = (await handler(params.arguments ?? {}, secrets)) ?? {}; } catch (e) {
      return ok({ content: [{ type: 'text', text: e.message }], isError: true });
    }
    const { result = null, ...screen } = out;
    const extra = Object.keys(screen).length ? { _meta: { 'jarvis/result': screen } } : {};
    return ok({ ...(result === null ? { content: [] } : { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }), ...extra });
  };
}
