'use strict';
// 工具目录与实现。全部为无密钥数据源，失败时返回可读的中文原因，不抛栈。
const TIMEOUT = 9000;

function decodeGBK(buf) {
  try { return new TextDecoder('gbk').decode(buf); }
  catch (_) {
    try { return new TextDecoder('gb18030').decode(buf); } catch (__) { return Buffer.from(buf).toString('utf8'); }
  }
}

// 编码判断：先看 charset / XML 声明；没声明就按 utf8 试，出现替换字符再退回 GBK。
// 新浪行情接口是 GBK 且不带 charset，靠这条兜住；新浪 RSS 声明 utf-8，不会被误判成 GBK。
function pickText(buf, ctype) {
  const head = buf.slice(0, 200).toString('latin1');
  const decl = /encoding=["']([\w-]+)["']/i.exec(head);
  const cs = ((ctype.match(/charset=([\w-]+)/i) || [])[1] || (decl && decl[1]) || '').toLowerCase();
  if (/gb|gbk|gb2312|gb18030/.test(cs)) return decodeGBK(buf);
  if (/utf-?8/.test(cs)) return buf.toString('utf8');
  const u = buf.toString('utf8');
  if (u.includes('\uFFFD')) return decodeGBK(buf);
  return u;
}

async function get(url, opts = {}) {
  const res = await fetch(url, {
    headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }, opts.headers || {}),
    signal: AbortSignal.timeout(opts.timeout || TIMEOUT),
    redirect: 'follow'
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  return { status: res.status, ok: res.ok, text: pickText(buf, ctype), buf, ctype };
}

const now = () => new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'full', timeStyle: 'medium', hour12: false
}).format(new Date());

// ---------- 简易算数求值（不用 eval） ----------
function calc(expr) {
  const s = String(expr).replace(/[，,]/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/\s+/g, '');
  let i = 0;
  const peek = () => s[i];
  const eat = (c) => { if (s[i] === c) { i++; return true; } return false; };
  function factor() {
    if (eat('(')) { const v = addsub(); if (!eat(')')) throw new Error('括号不配对'); return v; }
    if (eat('-')) return -factor();
    if (eat('+')) return factor();
    const m = /^\d+(\.\d+)?/.exec(s.slice(i));
    if (!m) throw new Error('看不懂的符号：' + (s[i] || '结尾'));
    i += m[0].length;
    let v = parseFloat(m[0]);
    if (eat('^')) v = Math.pow(v, factor());
    if (eat('%')) v = v / 100;
    return v;
  }
  function muldiv() {
    let v = factor();
    for (;;) {
      if (eat('*')) v *= factor();
      else if (eat('/')) v /= factor();
      else return v;
    }
  }
  function addsub() {
    let v = muldiv();
    for (;;) {
      if (eat('+')) v += muldiv();
      else if (eat('-')) v -= muldiv();
      else return v;
    }
  }
  const v = addsub();
  if (i < s.length) throw new Error('多余的符号：' + s.slice(i));
  if (!isFinite(v)) throw new Error('结果不是有限数（可能除以 0）');
  return v;
}

// ---------- 数据源 ----------
const SINA_HQ = 'https://hq.sinajs.cn/list=';
const SINA_REF = { Referer: 'https://finance.sina.com.cn' };

async function sinaQuote(codes) {
  const r = await get(SINA_HQ + codes.join(','), { headers: SINA_REF });
  if (!r.ok) throw new Error('行情源返回 ' + r.status);
  const out = [];
  for (const line of r.text.split('\n')) {
    const m = /var hq_str_([a-zA-Z0-9_]+)="([^"]*)"/.exec(line);
    if (m && m[2]) out.push({ code: m[1], fields: m[2].split(',') });
  }
  return out;
}

async function cityToCode(city) { return String(city || '').trim(); }

const EN2ZH = [
  [/smoke|smoky/i, '烟霾'], [/haze/i, '霾'], [/mist/i, '薄雾'], [/freezing fog/i, '冻雾'], [/fog/i, '雾'],
  [/patchy light drizzle|light drizzle/i, '毛毛雨'], [/drizzle/i, '毛毛雨'],
  [/torrential rain/i, '暴雨'], [/heavy rain/i, '大雨'], [/moderate rain/i, '中雨'], [/light rain|patchy rain/i, '小范围有雨'],
  [/heavy snow/i, '大雪'], [/moderate snow/i, '中雪'], [/light snow|patchy snow/i, '小雪'], [/blizzard/i, '暴雪'],
  [/thundery|thunder/i, '雷阵雨'], [/sleet|ice pellets/i, '雨夹雪'],
  [/overcast/i, '阴'], [/partly cloudy/i, '局部多云'], [/cloudy/i, '多云'], [/sunny|clear/i, '晴']
];

const WMO = {
  0: '晴', 1: '大致晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '小毛毛雨', 53: '毛毛雨', 55: '浓毛毛雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴雨', 85: '阵雪', 86: '强阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹'
};

async function weather(city) {
  if (!city) throw new Error('缺少城市名');
  const r = await get('https://wttr.in/' + encodeURIComponent(city) + '?format=j1&lang=zh');
  if (!r.ok) throw new Error('天气源返回 ' + r.status);
  const j = JSON.parse(r.text);
  const cur = j.current_condition && j.current_condition[0];
  if (!cur) throw new Error('该城市没有返回天气数据');
  const today = j.weather && j.weather[0];
  const raw = (cur.lang_zh && cur.lang_zh[0] && cur.lang_zh[0].value) || '';
  let desc = /[\u4e00-\u9fa5]/.test(raw) ? raw : (WMO[Number(cur.weatherCode)] || '');
  if (!desc) {
    const en = (cur.weatherDesc && cur.weatherDesc[0] && cur.weatherDesc[0].value) || '';
    const hit = EN2ZH.find(([re]) => re.test(en));
    desc = hit ? hit[1] : (en || '天气不明');
  }
  const lines = [
    `${city} 现在 ${desc}，气温 ${cur.temp_C} 摄氏度，体感 ${cur.FeelsLikeC} 摄氏度`,
    `湿度 ${cur.humidity}%，风 ${cur.winddir16Point} ${cur.windspeedKmph} 公里每小时，能见度 ${cur.visibility} 公里`
  ];
  if (today) lines.push(`今天 ${today.mintempC} 到 ${today.maxtempC} 摄氏度，日出 ${today.astronomy[0].sunrise}，日落 ${today.astronomy[0].sunset}`);
  return lines.join('；') + '。';
}

async function goldPrice() {
  const q = await sinaQuote(['hf_GC', 'nf_AU0', 'hf_XAU']);
  if (!q.length) throw new Error('黄金行情没有返回数据');
  const out = [];
  for (const it of q) {
    const f = it.fields;
    if (it.code === 'hf_GC' && f[0]) out.push(`纽约黄金主力 ${f[0]} 美元每盎司`);
    else if (it.code === 'hf_XAU' && f[0]) out.push(`伦敦金现货 ${f[0]} 美元每盎司`);
    else if (it.code === 'nf_AU0') {
      const last = Number(f[8]);
      const prev = Number(f[10]);
      const pct = prev ? ((last - prev) / prev * 100).toFixed(2) : null;
      out.push(`上海黄金主力 ${last} 元每克` + (pct !== null ? `，较昨结 ${pct > 0 ? '+' : ''}${pct}%` : ''));
    }
  }
  return out.length ? out.join('；') + '。' : '黄金行情暂时读不到。';
}

function normalizeStockCode(input) {
  const s = String(input || '').trim().toLowerCase();
  if (/^(sh|sz|bj)\d{6}$/.test(s)) return s;
  if (/^\d{6}$/.test(s)) {
    if (/^6/.test(s)) return 'sh' + s;
    if (/^(0|3)/.test(s)) return 'sz' + s;
    if (/^(4|8)/.test(s)) return 'bj' + s;
    return 'sh' + s;
  }
  return null;
}

async function nameToCode(name) {
  const r = await get('https://suggest3.sinajs.cn/suggest/type=11,12,13,14,15&key=' + encodeURIComponent(name), { headers: SINA_REF });
  const m = /"([^"]+)"/.exec(r.text);
  if (!m || !m[1]) return null;
  const first = m[1].split(';')[0].split(',');
  return first.length > 3 ? first[3] : null;
}

async function stockPrice(code) {
  let c = normalizeStockCode(code);
  if (!c) { const hit = await nameToCode(code); if (hit) c = hit; }
  if (!c) throw new Error('认不出这个股票代码或名称：' + code);
  const q = await sinaQuote([c]);
  if (!q.length) throw new Error('没有查到 ' + c + ' 的行情');
  const f = q[0].fields;
  const name = f[0], open = f[1], prev = f[2], price = f[3];
  const pct = prev && Number(prev) ? ((Number(price) - Number(prev)) / Number(prev) * 100).toFixed(2) : '—';
  const dir = Number(price) > Number(prev) ? '涨' : Number(price) < Number(prev) ? '跌' : '平';
  return `${name}（${c.toUpperCase()}）最新价 ${price} 元，${dir} ${pct}%，今开 ${open} 元，昨收 ${prev} 元，最高 ${f[4]} 元，最低 ${f[5]} 元，成交 ${Number(f[8] || 0) / 100} 手。`;
}

const FX = [
  ['fx_susdcny', '美元'], ['fx_seurcny', '欧元'], ['fx_sjpycny', '日元'],
  ['fx_sgbpcny', '英镑'], ['fx_shkdcny', '港元'], ['fx_saudcny', '澳元'], ['fx_skrwcny', '韩元']
];

async function fxRate() {
  const q = await sinaQuote(FX.map((x) => x[0]));
  if (!q.length) throw new Error('汇率源没有返回数据');
  const map = {};
  for (const it of q) map[it.code] = it.fields;
  const out = [];
  for (const [code, zh] of FX) {
    const f = map[code];
    if (f && f[1]) out.push(`1 ${zh} 兑 ${Number(f[1]).toFixed(4)} 元`);
  }
  return out.length ? '人民币汇率中间价附近：' + out.join('，') + '。' : '汇率暂时读不到。';
}

const NEWS_FEEDS = [
  ['https://rss.sina.com.cn/news/china/focus15.xml', '新浪 国内'],
  ['https://rss.sina.com.cn/news/world/focus15.xml', '新浪 国际'],
  ['http://www.people.com.cn/rss/politics.xml', '人民网 时政'],
  ['https://www.chinanews.com.cn/rss/scroll-news.xml', '中新网']
];

function parseRSS(xml, limit) {
  const items = [];
  const re = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) && items.length < limit) {
    const b = m[1];
    const pick = (tag) => {
      const t = new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(b);
      return t ? t[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim() : '';
    };
    const title = pick('title');
    if (title) items.push({ title, desc: pick('description').slice(0, 120), date: pick('pubDate') });
  }
  return items;
}

async function news(topic) {
  const order = [];
  const t = String(topic || '');
  if (/国际|世界|海外/.test(t)) order.push(1, 0, 2);
  else if (/科技|技术/.test(t)) order.push(2, 0, 1);
  else order.push(0, 1, 2);
  for (const idx of order.concat([3])) {
    const [url, label] = NEWS_FEEDS[idx];
    try {
      const r = await get(url, { timeout: 7000 });
      if (!r.ok) continue;
      const items = parseRSS(r.text, 6);
      if (!items.length) continue;
      const lines = items.map((it, i) => `${i + 1}. ${it.title}`);
      return `来自${label}的最新 ${items.length} 条：\n` + lines.join('\n');
    } catch (_) { continue; }
  }
  throw new Error('新闻源当前都读不到，稍后再试');
}

async function football(date) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : bjDate();
  const r = await get('https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=' + d + '&s=Soccer');
  if (!r.ok) throw new Error('赛事源返回 ' + r.status);
  const j = JSON.parse(r.text);
  const evs = (j.events || []).filter((e) => e.strSport === 'Soccer').slice(0, 10);
  if (!evs.length) return `${d} 没有查到足球赛事（或该源当天无数据）。`;
  const lines = evs.map((e) => {
    const score = e.intHomeScore !== null && e.intHomeScore !== undefined ? `${e.intHomeScore}:${e.intAwayScore}` : (e.strTime || '').slice(0, 5) + ' 开赛';
    return `${e.strLeague}：${e.strHomeTeam} ${score} ${e.strAwayTeam}`;
  });
  return `${d} 的足球赛事 ${evs.length} 场：\n` + lines.join('\n');
}

const NOISE = /(相关搜索|其他人还搜了|猜您关注|相关推荐|扫码下载|百度App|意见反馈|搜索热榜|展开全部|查看更[多少]|上一页|下一页|广告)/;

function stripTags(s) {
  return String(s)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\b(href|class|style|src|data-[\w-]+|target|rel)="[^"]*"/gi, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// 北京时间当天日期（YYYY-MM-DD），避免用 UTC 日期造成差一天
function bjDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

// 通用结果抽取：把标题块（h3/h2）后面的正文当摘要，过滤导航杂项
function extractSerp(html) {
  const out = [];
  const re = /<h[23][^>]*>([\s\S]{0,400}?)<\/h[23]>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 6) {
    const title = stripTags(m[1]);
    if (!title || title.length < 4 || NOISE.test(title)) continue;
    const tail = stripTags(html.slice(m.index + m[0].length, m.index + m[0].length + 700));
    if (!tail || NOISE.test(tail.slice(0, 15))) continue;
    const clean = tail.split('{')[0]
      .replace(/<[^>]*$/g, ' ')
      .replace(/\S*=\S*/g, ' ')
      .replace(/["'<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cjk = (clean.match(/[\u4e00-\u9fa5]/g) || []).length;
    if (clean.length < 8 || cjk < 8) continue;
    out.push(`${out.length + 1}. ${title}——${clean.slice(0, 110)}`);
  }
  return out;
}

async function bingApi(q) {
  const key = process.env.BING_SEARCH_KEY || '';
  if (!key) return [];
  const host = process.env.BING_SEARCH_ENDPOINT || 'https://api.bing.microsoft.com/v7.0';
  const r = await get(host.replace(/\/$/, '') + '/search?q=' + encodeURIComponent(q) + '&mkt=zh-CN&count=6&responseFilter=Webpages',
    { headers: { 'Ocp-Apim-Subscription-Key': key }, timeout: 10000 });
  if (!r.ok) return [];
  const j = JSON.parse(r.text);
  return ((j.webPages && j.webPages.value) || []).slice(0, 6)
    .map((v, i) => `${i + 1}. ${v.name}——${String(v.snippet || '').slice(0, 110)}`);
}

async function webSearch(q) {
  if (!q) throw new Error('缺少搜索词');
  const tries = [
    ['必应官方接口', () => bingApi(q)],
    ['百度', async () => extractSerp((await get('https://www.baidu.com/s?wd=' + encodeURIComponent(q) + '&ie=utf-8&rn=10', { timeout: 11000 })).text)],
    ['360搜索', async () => extractSerp((await get('https://www.so.com/s?q=' + encodeURIComponent(q), { timeout: 11000 })).text)]
  ];
  const failed = [];
  for (const [name, fn] of tries) {
    try {
      const list = await fn();
      if (list && list.length >= 2) return `关于“${q}”的搜索结果（来源：${name}）：\n` + list.join('\n');
      failed.push(name + '：结果不足');
    } catch (e) { failed.push(name + '：' + ((e && e.message) || '失败').slice(0, 40)); }
  }
  throw new Error('几个公开搜索页这次都没给出有效结果（' + failed.join('；') + '）。可以稍后再试，或给服务配 BING_SEARCH_KEY 走官方接口');
}

const UNITS = {
  长度: { 米: 1, 千米: 1000, 厘米: 0.01, 毫米: 0.001, 英寸: 0.0254, 英尺: 0.3048, 英里: 1609.344, 里: 500 },
  重量: { 千克: 1, 克: 0.001, 吨: 1000, 斤: 0.5, 两: 0.05, 磅: 0.45359237, 盎司: 0.028349523125 },
  面积: { 平方米: 1, 平方千米: 1e6, 公顷: 1e4, 亩: 666.6666667, 平方英尺: 0.09290304 },
  容量: { 升: 1, 毫升: 0.001, 立方米: 1000, 加仑: 3.785411784 }
};

async function convert(a) {
  const v = Number(a.value);
  if (!isFinite(v)) throw new Error('数值不对：' + a.value);
  const from = String(a.from || '').trim(), to = String(a.to || '').trim();
  const t = String(a.type || '');
  if (/(摄氏|华氏|温度|℃|℉)/.test(t) || /^(摄氏|华氏|℃|℉)$/.test(from)) {
    let c;
    if (/华氏|℉/.test(from)) c = (v - 32) * 5 / 9; else c = v;
    const r = /华氏|℉/.test(to) ? c * 9 / 5 + 32 : c;
    return `${v} ${from} = ${Number(r.toFixed(4))} ${to}`;
  }
  for (const kind of Object.keys(UNITS)) {
    const tbl = UNITS[kind];
    if (tbl[from] && tbl[to]) return `${v} ${from} = ${Number((v * tbl[from] / tbl[to]).toFixed(6))} ${to}`;
  }
  throw new Error('这两个单位我换不了，支持长度、重量、面积、容量与摄氏华氏温度');
}

// ---------- 工具目录 ----------
const TOOLS = [
  {
    key: 'weather', name: '查询天气', icon: '☀',
    summary: '查任意城市的实时天气和今日温度区间。',
    description: '查询指定城市此刻的天气、气温、体感温度、湿度、风向风力和今日最低最高温、日出日落时间。用户问“今天天气怎么样”“出门要不要带伞”“北京冷不冷”时调用。',
    schema: { type: 'object', properties: { city: { type: 'string', description: '城市名，中文即可，例如 北京、上海、杭州' } }, required: ['city'] },
    async run(a) { return weather(a.city); },
    async probe() { const r = await get('https://wttr.in/Beijing?format=j1'); return r.ok ? 'ok' : 'HTTP ' + r.status; }
  },
  {
    key: 'gold', name: '查询金价', icon: '◆',
    summary: '查纽约金、伦敦金和上海金的当前价格。',
    description: '查询当前黄金价格，返回纽约黄金主力、伦敦金现货（美元每盎司）和上海黄金主力合约（元每克）及涨跌。用户问“金价多少”“黄金现在什么价”“金子涨了吗”时调用，不需要参数。',
    schema: { type: 'object', properties: {} },
    async run() { return goldPrice(); },
    async probe() { const q = await sinaQuote(['hf_GC']); return q.length ? 'ok' : '空数据'; }
  },
  {
    key: 'stock', name: '查询股价', icon: '▲',
    summary: '查 A 股个股的实时价格与涨跌幅。',
    description: '查询 A 股某只股票的最新价、涨跌幅度、今开昨收、最高最低和成交量。参数可以是六位代码（如 600519），也可以是股票名称（如 贵州茅台）。用户问“茅台多少钱”“这只股票涨跌多少”时调用。',
    schema: { type: 'object', properties: { code: { type: 'string', description: '六位股票代码或股票中文名称，例如 600519 或 贵州茅台' } }, required: ['code'] },
    async run(a) { return stockPrice(a.code); },
    async probe() { const q = await sinaQuote(['sh600519']); return q.length ? 'ok' : '空数据'; }
  },
  {
    key: 'fx', name: '查询汇率', icon: '⇄',
    summary: '查人民币对主要货币的汇率。',
    description: '查询人民币兑美元、欧元、日元、英镑、港元、澳元、韩元的当前汇率。用户问“汇率多少”“美元换人民币几个钱”“日元现在合多少”时调用，不需要参数。',
    schema: { type: 'object', properties: {} },
    async run() { return fxRate(); },
    async probe() { const q = await sinaQuote(['fx_susdcny']); return q.length ? 'ok' : '空数据'; }
  },
  {
    key: 'news', name: '查询新闻', icon: '≡',
    summary: '拉取最新的国内、国际或科技新闻标题。',
    description: '获取最新的新闻标题列表。参数 topic 可选，写“国内”“国际”“科技”之一来指定版面，不写则默认国内。用户问“今天有什么新闻”“国际上发生了什么”“最近科技圈有啥”时调用。',
    schema: { type: 'object', properties: { topic: { type: 'string', description: '可选。国内、国际或科技' } }, required: [] },
    async run(a) { return news(a.topic); },
    async probe() { const r = await get(NEWS_FEEDS[0][0], { timeout: 7000 }); return r.ok && parseRSS(r.text, 1).length ? 'ok' : 'HTTP ' + r.status + ' 解析 ' + parseRSS(r.text, 1).length; }
  },
  {
    key: 'football', name: '查询足球赛程', icon: '⚽',
    summary: '查某一天的足球比赛安排与比分。',
    description: '查询指定日期（YYYY-MM-DD）的足球赛事列表，含联赛名、主客队与比分或开赛时间。不传日期则查今天。用户问“今天有什么球赛”“昨天谁赢了”“周末有几场”时调用。',
    schema: { type: 'object', properties: { date: { type: 'string', description: '可选。日期，格式 2026-12-06，不填则为今天' } }, required: [] },
    async run(a) { return football(a.date); },
    async probe() { const r = await get('https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=' + bjDate() + '&s=Soccer'); return r.ok ? 'ok' : 'HTTP ' + r.status; }
  },
  {
    key: 'search', name: '联网搜索', icon: '⌕',
    summary: '用关键词搜网页，返回标题和摘要（无密钥，稳定度一般）。',
    description: '当用户问的东西超出本地工具范围、需要查资料或看最新网页信息时调用。返回若干条网页标题与摘要，可以再针对其中一条追问。参数 q 是搜索词。',
    schema: { type: 'object', properties: { q: { type: 'string', description: '搜索关键词' } }, required: ['q'] },
    async run(a) { return webSearch(a.q); },
    async probe() { const r = await get('https://www.baidu.com/s?wd=test'); return r.ok ? 'ok' : 'HTTP ' + r.status; }
  },
  {
    key: 'clock', name: '现在几点', icon: '◷',
    summary: '报当前日期、星期和北京时间。',
    description: '返回当前日期、星期与北京时间。用户问“现在几点”“今天几号”“今天星期几”时调用，不需要参数。',
    schema: { type: 'object', properties: {} },
    async run() { return '现在是' + now() + '（北京时间）。'; },
    async probe() { return now(); }
  },
  {
    key: 'calc', name: '算一下', icon: '±',
    summary: '算四则运算、百分数和乘方。',
    description: '计算数学表达式，支持加减乘除、括号、百分号和乘方（用 ^），例如 (128+56)*0.8。用户问“帮我算一下”“这个打八折多少钱”时调用。',
    schema: { type: 'object', properties: { expression: { type: 'string', description: '算式，例如 (128+56)*0.8' } }, required: ['expression'] },
    async run(a) { const v = calc(a.expression); return `${a.expression} = ${Number(v.toFixed(10))}`; },
    async probe() { return calc('1+1') === 2 ? 'ok' : '异常'; }
  },
  {
    key: 'unit', name: '单位换算', icon: '⇋',
    summary: '换算长度、重量、面积、容量和温度。',
    description: '做单位换算。支持长度（米千米厘米毫米英寸英尺英里里）、重量（千克克吨斤两磅盎司）、面积（平方米平方千米公顷亩）、容量（升毫升立方米加仑）以及摄氏华氏温度。',
    schema: {
      type: 'object',
      properties: {
        value: { type: 'number', description: '数值' },
        from: { type: 'string', description: '原单位，如 米、斤、华氏' },
        to: { type: 'string', description: '目标单位，如 英尺、千克、摄氏' },
        type: { type: 'string', description: '可选。类别：长度、重量、面积、容量、温度' }
      },
      required: ['value', 'from', 'to']
    },
    async run(a) { return convert(a); },
    async probe() { const r = await convert({ value: 1, from: '米', to: '厘米' }); return String(r).includes('100') ? 'ok' : '异常'; }
  }
];

const CATALOG = TOOLS.map((t) => ({ key: t.key, name: t.name, icon: t.icon, summary: t.summary, description: t.description, schema: t.schema }));

function byKey(k) { return TOOLS.find((t) => t.key === k); }

function toMcp(k) {
  const t = byKey(k);
  if (!t) return null;
  return { name: t.name, description: t.description, inputSchema: t.schema || { type: 'object', properties: {} } };
}

module.exports = { TOOLS, CATALOG, byKey, toMcp, now };
