'use strict';
// 极简 WebSocket 客户端（RFC 6455 子集，仅文本帧）。零依赖，Node 18+。
// 用途：连接小智 MCP 接入点 wss://api.xiaozhi.me/mcp/?token=...
const tls = require('tls');
const crypto = require('crypto');
const { URL } = require('url');

class TinyWS {
  constructor(url, opts = {}) {
    this.url = url;
    this.opts = opts;
    this.handlers = { open: [], message: [], close: [], error: [] };
    this.buf = Buffer.alloc(0);
    this.open = false;
    this.closed = false;
    this.frag = [];
    this.fragOp = 0;
    this.connect();
  }

  on(ev, fn) { (this.handlers[ev] || []).push(fn); return this; }
  emit(ev, ...a) { for (const f of this.handlers[ev] || []) { try { f(...a); } catch (_) {} } }

  connect() {
    const u = new URL(this.url);
    const host = u.hostname;
    const isTLS = u.protocol === 'wss:';
    const port = Number(u.port) || (isTLS ? 443 : 80);
    const path = (u.pathname || '/') + (u.search || '');
    const key = crypto.randomBytes(16).toString('base64');

    const sock = isTLS
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : require('net').connect({ host, port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(0);

    const req = [
      `GET ${path} HTTP/1.1`,
      `Host: ${host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      'User-Agent: xiaozhi-mcp-hub/1.0'
    ].join('\r\n') + '\r\n\r\n';

    let handshakeDone = false;
    let raw = Buffer.alloc(0);

    sock.on(isTLS ? 'secureConnect' : 'connect', () => sock.write(req));

    sock.on('data', (chunk) => {
      if (!handshakeDone) {
        raw = Buffer.concat([raw, chunk]);
        const idx = raw.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = raw.slice(0, idx).toString('latin1');
        const rest = raw.slice(idx + 4);
        handshakeDone = true;
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          this.die('握手失败: ' + head.split('\r\n')[0]);
          return;
        }
        const accept = crypto.createHash('sha1')
          .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (!head.toLowerCase().includes(accept.toLowerCase())) {
          this.die('握手校验失败');
          return;
        }
        this.open = true;
        this.emit('open');
        if (rest.length) this.parse(rest);
        return;
      }
      this.parse(chunk);
    });

    sock.on('error', (e) => this.die('socket 错误: ' + (e && e.message)));
    sock.on('close', () => this.finish(1006, 'socket closed'));
    this._hb = setInterval(() => { if (this.open) this.ping(); }, 25000);
  }

  parse(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      let maskKey = null;
      if (masked) { if (b.length < off + 4) return; maskKey = b.slice(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      this.buf = b.slice(off + len);

      if (op === 0x8) { this.finish(payload.length >= 2 ? payload.readUInt16BE(0) : 1000, payload.slice(2).toString()); return; }
      if (op === 0x9) { this.sendFrame(0xA, payload); continue; }
      if (op === 0xA) continue;

      if (op === 0x1 || op === 0x2) {
        if (fin) { this.deliver(op, payload); }
        else { this.frag = [payload]; this.fragOp = op; }
        continue;
      }
      if (op === 0x0) {
        this.frag.push(payload);
        if (fin) { const all = Buffer.concat(this.frag); this.frag = []; this.deliver(this.fragOp, all); }
      }
    }
  }

  deliver(op, payload) {
    if (op === 0x1) this.emit('message', payload.toString('utf8'));
  }

  sendFrame(op, payload) {
    if (!this.sock || this.sock.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.alloc(2); head[1] = 0x80 | len; }
    else if (len < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = 0x80 | op;
    const mask = crypto.randomBytes(4);
    const body = Buffer.alloc(len);
    for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i % 4];
    try { this.sock.write(Buffer.concat([head, mask, body])); } catch (e) { this.die('写帧失败: ' + e.message); }
  }

  send(text) { if (this.open) this.sendFrame(0x1, Buffer.from(String(text), 'utf8')); }
  ping() { this.sendFrame(0x9, Buffer.alloc(0)); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const b = Buffer.alloc(2 + Buffer.byteLength(reason));
    b.writeUInt16BE(code, 0);
    b.write(reason, 2);
    this.sendFrame(0x8, b);
    setTimeout(() => this.finish(code, reason), 300);
  }

  die(msg) {
    this.lastError = msg;
    this.emit('error', new Error(msg));
    try { this.sock && this.sock.destroy(); } catch (_) {}
    this.finish(1006, msg);
  }

  finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    clearInterval(this._hb);
    this.emit('close', code, reason);
  }
}

module.exports = { TinyWS };
