'use strict';
// MCP 桥接：每个智能体保持一条到小智接入点的长连接，我方充当 MCP 服务端。
const { TinyWS } = require('./ws');
const tools = require('./tools');

const RETRY_MIN = 3000;
const RETRY_MAX = 60000;

const registry = new Map(); // agentId -> Bridge

class Bridge {
  constructor(agent) { this.apply(agent); }

  apply(agent) {
    this.agent = agent;
    this.state = 'off';
    this.since = null;
    this.lastError = '';
    this.calls = [];
    this.toolsCount = 0;
    this.retries = 0;
    this.closedByUs = false;
  }

  status() {
    const a = this.agent || {};
    return {
      state: this.state,
      since: this.since,
      lastError: this.lastError,
      toolsCount: this.toolsCount,
      hasEndpoint: !!a.endpoint,
      endpointHint: hint(a.endpoint),
      calls: this.calls.slice(0, 8),
      retries: this.retries
    };
  }

  start() {
    this.stop(true);
    const ep = this.agent && this.agent.endpoint;
    if (!ep) { this.state = 'off'; return; }
    if (!/^wss?:\/\//i.test(ep)) { this.state = 'error'; this.lastError = '接入点地址必须以 wss:// 开头'; return; }
    this.state = 'connecting';
    this.closedByUs = false;
    let ws;
    try { ws = new TinyWS(ep); } catch (e) { this.state = 'error'; this.lastError = '建立连接失败：' + e.message; return; }
    this.ws = ws;

    ws.on('open', () => {
      this.state = 'connected';
      this.since = new Date().toISOString();
      this.lastError = '';
      this.retries = 0;
    });

    ws.on('message', (txt) => this.onMessage(txt));

    ws.on('error', (e) => {
      if (!this.closedByUs) {
        this.state = 'error';
        this.lastError = (e && e.message) || '连接出错';
      }
    });

    ws.on('close', (code) => {
      if (this.closedByUs) return;
      this.state = 'error';
      if (!this.lastError) this.lastError = '与服务端断开（code ' + code + '）';
      this.scheduleRetry();
    });
  }

  scheduleRetry() {
    const delay = Math.min(RETRY_MAX, RETRY_MIN * Math.pow(2, Math.min(this.retries, 5)));
    this.retries += 1;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.closedByUs) this.start(); }, delay);
  }

  stop(silent = false) {
    this.closedByUs = true;
    clearTimeout(this.timer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
    if (!silent) { this.state = 'off'; this.since = null; }
  }

  selected() {
    const keys = (this.agent && this.agent.tools) || [];
    return keys.map((k) => tools.byKey(k)).filter(Boolean);
  }

  reply(id, result) {
    if (!this.ws || !this.ws.open) return;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  replyError(id, code, message) {
    if (!this.ws || !this.ws.open) return;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
  }

  async onMessage(txt) {
    let m;
    try { m = JSON.parse(txt); } catch (_) { return; }
    const method = m.method;
    const id = m.id;

    if (method === 'initialize') {
      this.reply(id, {
        protocolVersion: (m.params && m.params.protocolVersion) || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xiaozhi-toolbox', version: '1.0.0' }
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') return;
    if (method === 'ping') { this.reply(id, {}); return; }

    if (method === 'tools/list') {
      const list = this.selected().map((t) => tools.toMcp(t.key)).filter(Boolean);
      this.toolsCount = list.length;
      this.reply(id, { tools: list });
      return;
    }

    if (method === 'tools/call') {
      const p = m.params || {};
      const name = String(p.name || '');
      const hit = this.selected().find((t) => t.name === name || t.key === name);
      const t0 = Date.now();
      if (!hit) {
        this.replyError(id, -32602, '没有叫「' + name + '」的工具');
        this.pushCall(name, false, Date.now() - t0, '未启用');
        return;
      }
      try {
        const text = await hit.run(p.arguments || {});
        const ms = Date.now() - t0;
        this.pushCall(hit.name, true, ms, '');
        this.reply(id, { content: [{ type: 'text', text: String(text) }], isError: false });
      } catch (e) {
        const ms = Date.now() - t0;
        const msg = '调用「' + hit.name + '」没成功：' + (e && e.message ? e.message : '未知原因');
        this.pushCall(hit.name, false, ms, e && e.message ? e.message : '');
        this.reply(id, { content: [{ type: 'text', text: msg }], isError: true });
      }
      return;
    }

    // 未知方法：协议要求 -32601
    if (id !== undefined && id !== null && method) this.replyError(id, -32601, '不支持的方法：' + method);
  }

  pushCall(name, ok, ms, err) {
    this.calls.unshift({ name, ok, ms, err: err || '', at: new Date().toISOString() });
    if (this.calls.length > 20) this.calls.pop();
  }
}

function hint(ep) {
  if (!ep) return '';
  try {
    const u = new URL(ep);
    const tok = u.searchParams.get('token') || '';
    return u.host + u.pathname + (tok ? '?token=…' + tok.slice(-4) : '');
  } catch (_) { return '（地址格式无法解析）'; }
}

function get(agent) {
  let b = registry.get(agent.id);
  if (!b) {
    b = new Bridge(agent);
    registry.set(agent.id, b);
    if ((agent.endpoint || '').trim()) b.start();
  } else {
    b.agent = agent;
  }
  return b;
}

// 配置变更后重建连接（工具清单变化要向 broker 重新 tools/list）
function reload(agent) {
  const old = registry.get(agent.id);
  if (old) old.stop(true);
  const b = new Bridge(agent);
  registry.set(agent.id, b);
  if (agent.endpoint) b.start();
  return b;
}

function remove(agentId) {
  const b = registry.get(agentId);
  if (b) b.stop();
  registry.delete(agentId);
}

function startAll(agents) {
  for (const a of agents) get(a); // get() 会给已绑定接入点的智能体自动建连
}

module.exports = { Bridge, get, reload, remove, startAll, registry };
