# 小智 MCP 工具箱

用 GitHub 账号登录，给自己的小智智能体配一组 **中文名的 MCP 工具**：天气、金价、股价、汇率、新闻、足球赛程、联网搜索、时间、算数、单位换算。

零依赖（不需要 npm install），一个 `server.js` 起全部服务。

---

## 一、它解决什么问题

小智会聊天，但不知道今天北京多少度、金价多少、有什么球赛。小智官方提供了「MCP 接入点」，可以挂外部工具，但要自己写一个 MCP 服务端、自己维护长连接、自己写中文工具描述。

这个项目把这套东西做成网页：登录 → 建智能体 → 勾工具 → 粘接入点，完事。

---

## 二、协议方向（关键，很多人第一次会搞反）

小智的接入点 **不是** 让你去「调用」它，而是：

```
小智设备  ──>  小智云  ──(xz-mcp-broker)──>  你的服务端
                            ↑ 它是 MCP 客户端，主动连过来
```

小智控制台给你一条 `wss://api.xiaozhi.me/mcp/?token=…`，你的服务端拿这条地址 **主动发起 WebSocket 连接**，然后扮演 **MCP 服务端** 角色应答：

1. 我方连上接入点（`Sec-WebSocket-Version: 13` 标准握手）；
2. broker 发来 `initialize`（clientInfo 为 `xz-mcp-broker`）；
3. 我方回 `result`：`capabilities.tools` + `serverInfo`；
4. broker 发 `notifications/initialized`；
5. broker 发 `tools/list`，我方回中文工具清单；
6. 用户说话触发工具时，broker 发 `tools/call`，我方跑工具、回 `content[0].text`。

工具名直接用中文（如 `查询天气`），broker 接受，小智听得懂「帮我查北京天气」。

---

## 三、三步接入

1. **小智控制台**：进智能体配置 →「MCP 接入点」→ 复制 `wss://…` 那条地址。它带长期令牌，等于你智能体的钥匙，别外传。
2. **本站**：GitHub 登录 → 新建智能体 → 起名字 → 勾工具 → 把地址粘进去 → 保存并连接。
3. **页内试跑**：任意工具点「试跑」，看到真实返回就说明通了；再点「复制说明书」，把那段贴进小智智能体的人设提示词，小智就知道什么时候该用哪个工具。

---

## 四、工具清单

| 工具名 | 参数 | 数据来源 | 需要密钥 |
| --- | --- | --- | --- |
| 查询天气 | city | wttr.in | 否 |
| 查询金价 | 无 | 新浪财经（纽约金 / 伦敦金 / 沪金） | 否 |
| 查询股价 | code（代码或名称） | 新浪财经 | 否 |
| 查询汇率 | 无 | 新浪财经 | 否 |
| 查询新闻 | topic（国内/国际/科技） | 新浪 RSS、人民网、中新网 | 否 |
| 查询足球赛程 | date | thesportsdb | 否 |
| 联网搜索 | q | 必应官方接口 → 百度 → 360 | 官方接口需 `BING_SEARCH_KEY`，否则为公开页抓取，稳定度一般 |
| 现在几点 | 无 | 本地时间（Asia/Shanghai） | 否 |
| 算一下 | expression | 自写解析器，不用 eval | 否 |
| 单位换算 | value/from/to | 内置单位表 | 否 |

工具失败时返回中文原因（例如「几个公开搜索页这次都没给出有效结果」），不会抛栈、不会编数字。

---

## 五、安全与隐私

- 接入点里的 token 只存在服务端 `data/db.json`，页面上只显示尾号（`…T6kw`）。
- GitHub 登录只申请 `read:user`，不碰仓库、不写东西，只拿用户名和头像。
- 会话是 HMAC 签名 cookie（HttpOnly、SameSite=Lax、30 天），签名密钥持久化在库里，重启不掉线。
- 每个用户只能看到自己的智能体（按 GitHub 用户 id 隔离）。
- `data/db.json` 每次写盘自动备份到 `data/backups/`，只留最近 40 份。

---

## 六、本地运行

```bash
node server.js          # 默认 3000 端口，读 PORT 环境变量
```

首次启动会生成 `data/db.json`（含会话密钥）。要让 GitHub 登录可用，复制 `data/config.example.json` 为 `data/config.json` 并填：

```json
{
  "clientId": "你的 OAuth App Client ID",
  "clientSecret": "你的 OAuth App Client Secret",
  "baseUrl": "https://你的域名"
}
```

然后在 GitHub → Settings → Developer settings → OAuth Apps 新建应用，回调地址填 `https://你的域名/api/auth/github/callback`。

也可以用环境变量：`GH_CLIENT_ID`、`GH_CLIENT_SECRET`、`BASE_URL`。

自检：`GET /api/diag` 会并行探一遍十个数据源，返回可达性与耗时。

---

## 七、目录

```
server.js          HTTP 路由、GitHub OAuth、会话、智能体 CRUD
lib/ws.js          零依赖 WebSocket 客户端（RFC6455 子集，文本帧 + 心跳）
lib/bridge.js      每个智能体一条常驻连接，扮演 MCP 服务端，断线指数退避重连
lib/tools.js       十个工具的实现、目录、探针
lib/store.js       data/db.json 原子写 + 自动备份
public/            单页前端（登录 / 智能体列表 / 详情 + 试跑 + 说明书生成）
docs/              工具说明与提示词
```

---

## 八、已知限制

- 联网搜索依赖公开搜索页，会被限流或降级；要稳定就配 `BING_SEARCH_KEY` 走官方接口。
- 一条接入点同时只能有一个服务端连接。换绑会先断开旧连接。
- 接入点令牌过期后连接会断开，页面上会显示「连接出错」，重新在小智控制台复制新地址即可。
- 免费数据源可能改版，`/api/diag` 是用来第一时间发现这件事的。

---

署名：竹意飞梦 · 小智 AI 生态第三方工具，非官方项目。
