'use strict';
// 存储：data/db.json，原子写 + 每次写盘自动备份，进程重启后会话密钥不变。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');
const BAK = path.join(DATA_DIR, 'backups');

function ensure() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BAK, { recursive: true });
}

const DEFAULT = () => ({
  secret: crypto.randomBytes(32).toString('hex'),
  users: {},
  agents: {},
  createdAt: new Date().toISOString()
});

let db = null;
let writeTimer = null;

function load() {
  if (db) return db;
  ensure();
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    db = JSON.parse(raw);
    if (!db.secret) db.secret = crypto.randomBytes(32).toString('hex');
    for (const k of ['users', 'agents']) if (!db[k]) db[k] = {};
    if (!db.createdAt) db.createdAt = new Date().toISOString();
  } catch (_) {
    db = DEFAULT();
    save(true);
  }
  return db;
}

function save(immediate = false) {
  const doWrite = () => {
    ensure();
    const tmp = FILE + '.tmp';
    const text = JSON.stringify(db, null, 2);
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, FILE); } catch (_) { fs.writeFileSync(FILE, text, 'utf8'); }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try { fs.writeFileSync(path.join(BAK, 'db-' + stamp + '.json'), text, 'utf8'); } catch (_) {}
    // 备份只留最近 40 份
    try {
      const list = fs.readdirSync(BAK).filter((f) => f.startsWith('db-')).sort();
      while (list.length > 40) fs.unlinkSync(path.join(BAK, list.shift()));
    } catch (_) {}
  };
  if (immediate) { clearTimeout(writeTimer); writeTimer = null; doWrite(); return; }
  if (writeTimer) return;
  writeTimer = setTimeout(() => { writeTimer = null; try { doWrite(); } catch (_) {} }, 800);
}

const get = () => load();
const users = () => load().users;
const agents = () => load().agents;

function upsertUser(profile) {
  const d = load();
  const id = String(profile.id);
  const u = d.users[id] || { id, createdAt: new Date().toISOString() };
  u.login = profile.login;
  u.name = profile.name || profile.login;
  u.avatar = profile.avatar_url || '';
  u.lastLogin = new Date().toISOString();
  d.users[id] = u;
  save(true);
  return u;
}

function listAgents(userId) {
  const d = load();
  return Object.values(d.agents).filter((a) => a.userId === String(userId))
    .sort((x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || ''));
}

function createAgent(userId, name, tools) {
  const d = load();
  const id = 'ag_' + crypto.randomBytes(6).toString('hex');
  const a = {
    id, userId: String(userId), name: String(name || '未命名智能体').slice(0, 30),
    endpoint: '', tools: Array.isArray(tools) ? tools : [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  d.agents[id] = a;
  save(true);
  return a;
}

function updateAgent(id, patch) {
  const d = load();
  const a = d.agents[id];
  if (!a) return null;
  if (patch.name !== undefined) a.name = String(patch.name).slice(0, 30);
  if (patch.endpoint !== undefined) a.endpoint = String(patch.endpoint).trim();
  if (Array.isArray(patch.tools)) a.tools = patch.tools.slice(0, 40);
  a.updatedAt = new Date().toISOString();
  save(true);
  return a;
}

function removeAgent(id) {
  const d = load();
  if (!d.agents[id]) return false;
  delete d.agents[id];
  save(true);
  return true;
}

module.exports = { get, users, agents, upsertUser, listAgents, createAgent, updateAgent, removeAgent, save };
