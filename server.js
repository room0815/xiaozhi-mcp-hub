'use strict';
// 小智 MCP 工具箱 —— 单端口 Node 服务（零 npm 依赖）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/store');
const bridge = require('./lib/bridge');
const tools = require('./lib/tools');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const CONFIG_FILE = path.join(__dirname, 'data', 'config.json');

function loadConfig() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (_) {}
  return {
    clientId: process.env.GH_CLIENT_ID || c.clientId || '',
    clientSecret: process.env.GH_CLIENT_SECRET || c.clientSecret || '',
    baseUrl: (process.env.BASE_URL || c.baseUrl || '').replace(/\/$/, ''),
    diagKey: process.env.DIAG_KEY || c.diagKey || ''
  };
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.woff2': 'font/woff2'
};

// ---------- 会话 ----------
function sign(uid, exp) {
  const s = store.get().secret;
  return crypto.createHmac('sha256', s).update(uid + '|' + exp).digest('hex').slice(0, 40);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionUser(req) {
  const c = parseCookies(req);
  const raw = c.xz_session;
  if (!raw) return null;
  const [uid, exp, sig] = raw.split('.');
  if (!uid || !exp || !sig) return null;
  if (Number(exp) < Date.now()) return null;
  if (sig !== sign(uid, exp)) return null;
  const u = store.users()[uid];
  return u || null;
}

function setSession(res, uid) {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const val = uid + '.' + exp + '.' + sign(uid, exp);
  res.setHeader('Set-Cookie', 'xz_session=' + val + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (30 * 24 * 3600) + (isHttps ? '; Secure' : ''));
}

let isHttps = false;

// ---------- 工具函数 ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (_) { resolve({}); } });
  });
}

function baseUrl(req) {
  const cfg = loadConfig();
  if (cfg.baseUrl) return cfg.baseUrl;
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return proto + '://' + host;
}

function publicAgent(a) {
  const b = bridge.get(a);
  return {
    id: a.id, name: a.name, tools: a.tools || [], updatedAt: a.updatedAt,
    endpointHint: bridge.get(a).status().endpointHint,
    hasEndpoint: !!(a.endpoint || '').trim(),
    status: b.status()
  };
}

function ownedAgent(user, id) {
  const a = store.agents()[id];
  if (!a || a.userId !== String(user.id)) return null;
  return a;
}

// ---------- 静态文件 ----------
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // 前端是单页应用，未匹配的路径回落到 index.html
      fs.readFile(path.join(PUBLIC, 'index.html'), (e2, html) => {
        if (e2) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': TYPES['.html'] });
        res.end(html);
      });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream' };
    headers['Cache-Control'] = /\.(html)$/.test(ext) ? 'no-cache' : 'public, max-age=300';
    res.writeHead(200, headers);
    res.end(buf);
  });
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  isHttps = (req.headers['x-forwarded-proto'] || '').includes('https') || baseUrl(req).startsWith('https');
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const m = req.method;

  try {
    if (p.startsWith('/api/')) return await api(req, res, m, p, u);

    if (p === '/healthz') return json(res, 200, { ok: true, ts: Date.now() });
    serveStatic(req, res, p);
  } catch (e) {
    json(res, 500, { error: '服务器内部错误：' + (e && e.message) });
  }
});

async function api(req, res, m, p, u) {
  const cfg = loadConfig();

  // ---- 登录状态 ----
  if (p === '/api/me') {
    const user = sessionUser(req);
    return json(res, 200, {
      loggedIn: !!user,
      user: user ? { login: user.login, name: user.name, avatar: user.avatar } : null,
      oauthReady: !!(cfg.clientId && cfg.clientSecret),
      loginUrl: '/api/auth/github/start'
    });
  }

  if (p === '/api/auth/github/start') {
    if (!cfg.clientId) return json(res, 503, { error: 'GitHub 登录尚未配置：缺少 OAuth 应用凭据' });
    const state = crypto.randomBytes(16).toString('hex');
    const redirect = baseUrl(req) + '/api/auth/github/callback';
    const url = 'https://github.com/login/oauth/authorize?client_id=' + encodeURIComponent(cfg.clientId) +
      '&redirect_uri=' + encodeURIComponent(redirect) +
      '&scope=read:user&state=' + state;
    res.writeHead(302, {
      Location: url,
      'Set-Cookie': 'xz_state=' + state + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=600' + (isHttps ? '; Secure' : '')
    });
    return res.end();
  }

  if (p === '/api/auth/github/callback') {
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state');
    const saved = parseCookies(req).xz_state;
    if (!code) return redirectTo(res, '/?login=failed&reason=' + encodeURIComponent('没有拿到授权码'));
    if (!saved || saved !== state) return redirectTo(res, '/?login=failed&reason=' + encodeURIComponent('state 校验不通过'));
    try {
      const tokRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: baseUrl(req) + '/api/auth/github/callback' }),
        signal: AbortSignal.timeout(15000)
      });
      const tok = await tokRes.json();
      if (!tok.access_token) throw new Error(tok.error_description || tok.error || '换取令牌失败');
      const meRes = await fetch('https://api.github.com/user', {
        headers: { Authorization: 'Bearer ' + tok.access_token, Accept: 'application/vnd.github+json', 'User-Agent': 'xiaozhi-mcp-hub' },
        signal: AbortSignal.timeout(15000)
      });
      if (!meRes.ok) throw new Error('读取 GitHub 账号失败：HTTP ' + meRes.status);
      const prof = await meRes.json();
      const user = store.upsertUser(prof);
      setSession(res, user.id);
      return redirectTo(res, '/');
    } catch (e) {
      return redirectTo(res, '/?login=failed&reason=' + encodeURIComponent(e.message));
    }
  }

  if (p === '/api/logout') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'xz_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ---- 工具目录（登录前也能看，用于介绍） ----
  if (p === '/api/tools') return json(res, 200, { tools: tools.CATALOG });

  // ---- 一次性自检：用密钥保护，确认本机能连上某条接入点（验证完即删除） ----
  if (p === '/api/selftest' && m === 'GET') {
    const key = u.searchParams.get('key') || '';
    const ep = u.searchParams.get('ep') || '';
    if (!cfg.diagKey || key !== cfg.diagKey) return json(res, 403, { error: 'forbidden' });
    if (!/^wss:\/\//.test(ep)) return json(res, 400, { error: 'ep 必须是 wss 地址' });
    const { TinyWS } = require('./lib/ws');
    const out = await new Promise((resolve) => {
      const r = { opened: false, initialized: false, tools: 0, names: [], error: '', svr: '' };
      let ws;
      try { ws = new TinyWS(ep); } catch (e) { r.error = e.message; return resolve(r); }
      const done = () => { try { ws.close(); } catch (_) {} resolve(r); };
      setTimeout(done, 9000);
      ws.on('open', () => { r.opened = true; });
      ws.on('message', (txt) => {
        let msg; try { msg = JSON.parse(txt); } catch (_) { return; }
        if (msg.method === 'initialize') {
          r.svr = (msg.params && msg.params.clientInfo && msg.params.clientInfo.name) || '';
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'xiaozhi-toolbox', version: '1.0.0' } } }));
          r.initialized = true;
        } else if (msg.method === 'tools/list') {
          const list = tools.TOOLS.map((t) => tools.toMcp(t.key));
          r.tools = list.length;
          r.names = list.map((x) => x.name);
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: list } }));
          setTimeout(done, 600);
        }
      });
      ws.on('error', (e) => { r.error = e.message; });
      ws.on('close', () => {});
    });
    return json(res, 200, out);
  }

  // ---- 数据源自检（公开，只报可达性，不含用户数据） ----
  if (p === '/api/diag' && m === 'GET') {
    const out = {};
    await Promise.all(tools.TOOLS.map(async (t) => {
      const t0 = Date.now();
      try { const r = await t.probe(); out[t.name] = { ok: r === 'ok' || /^\d{4}/.test(r), note: String(r), ms: Date.now() - t0 }; }
      catch (e) { out[t.name] = { ok: false, note: (e && e.message) || '失败', ms: Date.now() - t0 }; }
    }));
    const who = sessionUser(req);
    const body = { tools: out, checkedAt: new Date().toISOString() };
    if (who) body.agents = store.listAgents(who.id).map((a) => ({ id: a.id, name: a.name, status: bridge.get(a).status() }));
    return json(res, 200, body);
  }

  // ---- 以下都需要登录 ----
  const user = sessionUser(req);
  if (!user) return json(res, 401, { error: '请先用 GitHub 登录' });

  if (p === '/api/agents' && m === 'GET') {
    return json(res, 200, { agents: store.listAgents(user.id).map(publicAgent) });
  }

  if (p === '/api/agents' && m === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return json(res, 400, { error: '请给智能体起个名字' });
    const a = store.createAgent(user.id, name, Array.isArray(body.tools) ? body.tools : ['weather', 'clock']);
    bridge.get(a);
    return json(res, 200, { agent: publicAgent(a) });
  }

  const am = /^\/api\/agents\/([a-z0-9_]+)(\/[a-z-]+)?$/.exec(p);
  if (am) {
    const id = am[1];
    const sub = am[2] || '';
    const a = ownedAgent(user, id);
    if (!a) return json(res, 404, { error: '没有这个智能体' });

    if (!sub && (m === 'PATCH' || m === 'PUT')) {
      const body = await readBody(req);
      const patch = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.tools !== undefined) patch.tools = body.tools;
      if (body.endpoint !== undefined) patch.endpoint = body.endpoint;
      const updated = store.updateAgent(id, patch);
      const b = bridge.reload(updated);
      return json(res, 200, { agent: publicAgent(updated), status: b.status() });
    }

    if (!sub && m === 'DELETE') {
      bridge.remove(id);
      store.removeAgent(id);
      return json(res, 200, { ok: true });
    }

    if (sub === '/status' && m === 'GET') {
      const fresh = store.agents()[id] || a;
      return json(res, 200, { agent: publicAgent(fresh) });
    }

    if (sub === '/connect' && m === 'POST') {
      const body = await readBody(req);
      if (body.endpoint !== undefined) store.updateAgent(id, { endpoint: body.endpoint });
      const fresh = store.agents()[id];
      if (!(fresh.endpoint || '').trim()) return json(res, 400, { error: '请先填入小智 MCP 接入点地址' });
      const b = bridge.reload(fresh);
      await new Promise((r) => setTimeout(r, 1200));
      return json(res, 200, { status: b.status() });
    }

    if (sub === '/disconnect' && m === 'POST') {
      bridge.remove(id);
      store.updateAgent(id, { endpoint: '' });
      return json(res, 200, { ok: true });
    }

    if (sub === '/test' && m === 'POST') {
      const body = await readBody(req);
      const t = tools.byKey(body.tool);
      if (!t) return json(res, 400, { error: '未知工具：' + body.tool });
      const t0 = Date.now();
      try {
        const text = await t.run(body.args || {});
        return json(res, 200, { ok: true, text, ms: Date.now() - t0 });
      } catch (e) {
        return json(res, 200, { ok: false, text: (e && e.message) || '调用失败', ms: Date.now() - t0 });
      }
    }
  }

  return json(res, 404, { error: '没有这个接口：' + p });
}

function redirectTo(res, to) {
  res.writeHead(302, { Location: to });
  res.end();
}

// ---------- 启动 ----------
store.get();
const all = Object.values(store.agents());
bridge.startAll(all);
setInterval(() => store.save(), 60000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('[hub] listening on ' + PORT + ' | agents=' + all.length + ' | tools=' + tools.TOOLS.length);
  const cfg = loadConfig();
  console.log('[hub] oauth configured: ' + !!(cfg.clientId && cfg.clientSecret));
});
