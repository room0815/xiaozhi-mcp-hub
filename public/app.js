'use strict';
// 前端逻辑：单页三视图（未登录 / 列表 / 详情），全部走 /api
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let ME = { loggedIn: false };
let TOOLS = [];
let AGENTS = [];
let CUR = null;
let CUR_TOOLS = [];

const STATE_TEXT = { connected: '已连接', connecting: '连接中', error: '连接出错', off: '未绑定' };

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('show'), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' }, opts));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('请求失败：HTTP ' + res.status));
  return data;
}

function show(id) {
  for (const v of ['view-login', 'view-list', 'view-detail']) $('#' + v).classList.toggle('hidden', v !== id);
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

function renderWho() {
  if (ME.loggedIn) {
    $('#who').innerHTML =
      (ME.user.avatar ? '<img src="' + esc(ME.user.avatar) + '" alt="">' : '') +
      '<span>' + esc(ME.user.name || ME.user.login) + '</span>' +
      '<button class="btn sm ghost" id="btn-logout">退出</button>';
    $('#btn-logout').onclick = async () => {
      await api('/api/logout', { method: 'POST' });
      ME = { loggedIn: false };
      renderWho();
      show('view-login');
      toast('已退出');
    };
  } else {
    $('#who').innerHTML = '';
  }
}

function renderToolPreview() {
  $('#tool-preview').innerHTML = TOOLS.map((t) =>
    '<div class="card" style="padding:16px">' +
    '<h3 style="margin-bottom:4px">' + esc(t.name) + '</h3>' +
    '<p style="margin:0;font-size:14px;color:var(--muted)">' + esc(t.summary) + '</p></div>'
  ).join('');
}

async function loadAgents() {
  const d = await api('/api/agents');
  AGENTS = d.agents;
  const box = $('#agents');
  if (!AGENTS.length) {
    box.innerHTML = '<div class="empty">还没有智能体。<br>点右上角「新建智能体」，起个名字就能开始。</div>';
    return;
  }
  box.innerHTML = AGENTS.map((a) => {
    const st = a.status || {};
    const s = st.state || 'off';
    return '<button class="agent" data-id="' + esc(a.id) + '">' +
      '<span><span class="title">' + esc(a.name) + '</span>' +
      '<span class="meta"><span class="state" data-s="' + esc(s) + '">' + esc(STATE_TEXT[s] || s) + '</span>' +
      '<span>' + (a.tools || []).length + ' 个工具</span>' +
      '<span>' + (a.hasEndpoint ? esc(st.endpointHint || '已绑定接入点') : '还没绑接入点') + '</span></span></span>' +
      '<span aria-hidden="true" style="color:var(--dim);font-size:20px">›</span></button>';
  }).join('');
  box.querySelectorAll('.agent').forEach((el) => {
    el.onclick = () => openAgent(el.dataset.id);
  });
}

function argsHint(key) {
  return { weather: '北京', stock: '600519', search: '今天有什么新闻', news: '国内', football: '', calc: '(128+56)*0.8', unit: '1 米 英尺' }[key] || '';
}

function defaultArgs(key, raw) {
  const v = String(raw || '').trim();
  if (key === 'weather') return { city: v || '北京' };
  if (key === 'stock') return { code: v || '600519' };
  if (key === 'search') return { q: v || '小智 AI' };
  if (key === 'news') return { topic: v || '国内' };
  if (key === 'football') return { date: v || '' };
  if (key === 'calc') return { expression: v || '1+1' };
  if (key === 'unit') {
    const p = v.split(/\s+/);
    return { value: Number(p[0] || 1), from: p[1] || '米', to: p[2] || '英尺' };
  }
  return {};
}

function renderDetail(a) {
  CUR = a;
  CUR_TOOLS = a.tools || [];
  $('#d-h').textContent = a.name;
  $('#d-sub').textContent = a.hasEndpoint ? '接入点已绑定：' + (a.status.endpointHint || '') : '还没绑接入点，绑定后自动连接小智。';
  $('#f-name').value = a.name;
  $('#f-endpoint').value = a.endpoint || '';

  $('#toolpick').innerHTML = TOOLS.map((t) => {
    const on = CUR_TOOLS.includes(t.key) ? ' checked' : '';
    return '<label class="tool"><input type="checkbox" value="' + esc(t.key) + '"' + on + '>' +
      '<span><b>' + esc(t.name) + '</b><small>' + esc(t.summary) + '</small></span></label>';
  }).join('');

  renderStatus(a);
  renderTry();
  renderPrompt();
}

function renderStatus(a) {
  const st = a.status || {};
  const s = st.state || 'off';
  const el = $('#s-state');
  el.dataset.s = s;
  el.textContent = STATE_TEXT[s] || s;
  $('#s-endpoint').textContent = st.endpointHint || '—';
  $('#s-tools').textContent = (st.toolsCount || 0) + ' 个';
  $('#s-since').textContent = st.since ? new Date(st.since).toLocaleString('zh-CN') : '—';
  $('#s-err').textContent = st.lastError || '—';
  const calls = st.calls || [];
  $('#calls').innerHTML = calls.length
    ? calls.map((c) => '<li><span class="' + (c.ok ? 'okmark' : 'badmark') + '">' + (c.ok ? '成功' : '失败') + '</span>' +
      '<span>' + esc(c.name) + (c.err ? '（' + esc(c.err) + '）' : '') + '</span>' +
      '<span>' + (c.ms || 0) + ' ms</span></li>').join('')
    : '<li>还没有调用记录</li>';
}

function renderTry() {
  const box = $('#trylist');
  const sel = TOOLS.filter((t) => CUR_TOOLS.includes(t.key));
  if (!sel.length) { box.innerHTML = '<p class="hintline" style="margin:0">还没有勾选工具。</p>'; return; }
  box.innerHTML = sel.map((t) => {
    const hasArg = Object.keys(t.schema.properties || {}).length > 0;
    return '<div style="border:1px solid var(--line);border-radius:10px;padding:12px 14px">' +
      '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:' + (hasArg ? '8px' : '0') + '">' +
      '<b style="font-size:15px">' + esc(t.name) + '</b>' +
      '<button class="btn sm ghost" data-try="' + esc(t.key) + '">试跑</button></div>' +
      (hasArg ? '<input type="text" data-arg="' + esc(t.key) + '" placeholder="' + esc(argsHint(t.key)) + '" value="' + esc(argsHint(t.key)) + '">' : '') +
      '<div data-out="' + esc(t.key) + '" style="font-size:14px;color:var(--muted);margin-top:8px;white-space:pre-wrap;line-height:1.6"></div></div>';
  }).join('');
  box.querySelectorAll('[data-try]').forEach((b) => {
    b.onclick = () => tryTool(b.dataset.try);
  });
}

async function tryTool(key) {
  const out = document.querySelector('[data-out="' + key + '"]');
  const input = document.querySelector('[data-arg="' + key + '"]');
  if (out) out.textContent = '正在调用…';
  try {
    const d = await api('/api/agents/' + CUR.id + '/test', { method: 'POST', body: JSON.stringify({ tool: key, args: defaultArgs(key, input ? input.value : '') }) });
    if (out) out.textContent = (d.ok ? '' : '失败：') + d.text + '\n（' + d.ms + ' 毫秒）';
  } catch (e) {
    if (out) out.textContent = '失败：' + e.message;
  }
}

function renderPrompt() {
  const sel = TOOLS.filter((t) => CUR_TOOLS.includes(t.key));
  const lines = [];
  lines.push('你的名字是「' + (CUR.name || '小智') + '」。你除了聊天，还可以调用一组外部工具来查实时信息。');
  lines.push('');
  lines.push('你可以调用的工具（工具名是中文，直接说名字就能用）：');
  if (!sel.length) lines.push('（当前还没有配置任何工具）');
  sel.forEach((t, i) => lines.push((i + 1) + '. ' + t.name + '：' + t.description));
  lines.push('');
  lines.push('使用规则：');
  lines.push('1. 凡是问天气、金价、股价、汇率、新闻、球赛、算数、单位换算、想查资料，先调用对应工具，再回答；不要凭记忆给数字。');
  lines.push('2. 只要用户提到某个城市、某只股票、某一天，就把这些词原样填进对应参数，不要自己换成别的。');
  lines.push('3. 工具返回结果后，用口语把关键数字念出来，不要念表格、不要念字段名。');
  lines.push('4. 工具报错或查不到时，照实说「这会儿查不到」，不要编一个数字顶上。');
  lines.push('5. 用户没问这些事时，正常聊天就行，不要主动调用工具。');
  $('#prompt').textContent = lines.join('\n');
}

async function openAgent(id) {
  try {
    const d = await api('/api/agents/' + id + '/status');
    renderDetail(d.agent);
    show('view-detail');
    pollStatus(id);
  } catch (e) { toast(e.message); }
}

let pollTimer = null;
function pollStatus(id) {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (document.hidden || !CUR || CUR.id !== id) return;
    try {
      const d = await api('/api/agents/' + id + '/status');
      CUR = d.agent;
      renderStatus(d.agent);
    } catch (_) {}
  }, 5000);
}

async function refreshTools() {
  const d = await api('/api/tools');
  TOOLS = d.tools;
}

async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.get('login') === 'failed') toast('登录没成功：' + (q.get('reason') || '未知原因'), 6000);

  const me = await api('/api/me');
  ME = me;
  renderWho();
  await refreshTools();
  renderToolPreview();

  if (!ME.loggedIn) {
    if (!ME.oauthReady) {
      $('#login-note').textContent = 'GitHub 登录还没配置好（缺少 OAuth 应用凭据），暂时无法登录。';
      $('#login-btn').setAttribute('aria-disabled', 'true');
      $('#login-btn').style.pointerEvents = 'none';
      $('#login-btn').style.opacity = '.5';
    }
    show('view-login');
    return;
  }

  await loadAgents();
  show('view-list');

  $('#btn-new').onclick = () => {
    const f = $('#new-form');
    f.classList.toggle('hidden');
    if (!f.classList.contains('hidden')) { $('#new-name').value = ''; $('#new-name').focus(); }
  };

  $('#btn-cancel-new').onclick = () => $('#new-form').classList.add('hidden');

  const createAgent = async () => {
    const name = $('#new-name').value.trim();
    if (!name) { toast('先给它起个名字'); $('#new-name').focus(); return; }
    try {
      const d = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name, tools: ['weather', 'clock', 'calc'] }) });
      $('#new-form').classList.add('hidden');
      await loadAgents();
      openAgent(d.agent.id);
      toast('建好了，接着填接入点');
    } catch (e) { toast(e.message); }
  };
  $('#btn-create').onclick = createAgent;
  $('#new-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') createAgent(); });

  $('#btn-back').onclick = async (e) => {
    e.preventDefault();
    clearInterval(pollTimer);
    await loadAgents();
    show('view-list');
  };

  $('#btn-save').onclick = async () => {
    const name = $('#f-name').value.trim();
    const endpoint = $('#f-endpoint').value.trim();
    const picked = [...document.querySelectorAll('#toolpick input:checked')].map((i) => i.value);
    if (!name) return toast('名字不能空着');
    if (endpoint && !/^wss?:\\/\\//i.test(endpoint)) return toast('接入点地址要以 wss:// 开头');
    try {
      const d = await api('/api/agents/' + CUR.id, { method: 'PATCH', body: JSON.stringify({ name, endpoint, tools: picked }) });
      CUR = d.agent;
      CUR_TOOLS = d.agent.tools;
      renderDetail(d.agent);
      await loadAgents();
      toast(endpoint ? '已保存，正在连接小智…' : '已保存');
    } catch (e) { toast(e.message); }
  };

  $('#btn-disconnect').onclick = async () => {
    try {
      await api('/api/agents/' + CUR.id + '/disconnect', { method: 'POST' });
      $('#f-endpoint').value = '';
      const d = await api('/api/agents/' + CUR.id + '/status');
      renderDetail(d.agent);
      await loadAgents();
      toast('已断开，小智那边现在用不了这些工具');
    } catch (e) { toast(e.message); }
  };

  // 删除用两步确认，不弹原生 confirm
  let armed = false;
  let armTimer = null;
  const delBtn = $('#btn-del');
  delBtn.onclick = async () => {
    if (!armed) {
      armed = true;
      delBtn.textContent = '再点一次就删除';
      delBtn.classList.add('primary');
      armTimer = setTimeout(() => {
        armed = false;
        delBtn.textContent = '删除这个智能体';
        delBtn.classList.remove('primary');
      }, 5000);
      return;
    }
    clearTimeout(armTimer);
    try {
      await api('/api/agents/' + CUR.id, { method: 'DELETE' });
      clearInterval(pollTimer);
      await loadAgents();
      show('view-list');
      toast('已删除');
    } catch (e) { toast(e.message); }
  };

  $('#btn-status').onclick = async () => {
    try {
      const d = await api('/api/agents/' + CUR.id + '/status');
      renderStatus(d.agent);
      toast('状态已刷新');
    } catch (e) { toast(e.message); }
  };

  $('#btn-tryall').onclick = async () => {
    const picked = CUR_TOOLS.slice(0, 3);
    if (!picked.length) return toast('还没有勾工具');
    for (const k of picked) await tryTool(k);
    toast('试跑完成，结果在下方');
  };

  $('#btn-copy').onclick = async () => {
    const text = $('#prompt').textContent;
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制，粘到小智的人设里就行');
    } catch (_) {
      const r = document.createRange();
      r.selectNodeContents($('#prompt'));
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      toast('已选中，按 Ctrl+C 复制');
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && CUR && !$('#view-detail').classList.contains('hidden')) {
      api('/api/agents/' + CUR.id + '/status').then((d) => { CUR = d.agent; renderStatus(d.agent); }).catch(() => {});
    }
  });
}

boot().catch((e) => {
  document.body.insertAdjacentHTML('afterbegin', '<p style="padding:20px;color:#ff6b6b">页面加载失败：' + esc(e.message) + '</p>');
});
