<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/wordmark-dark.svg">
    <img src="docs/assets/brand/wordmark-light.svg" width="460" alt="search2api">
  </picture>
</p>

<p align="center">
  <b>把一堆搜索 / 抓取 / SERP / 地图 / AI 答案 / 邮箱验证 / 云浏览器服务，聚合成一个 REST API + MCP Server。</b><br>
  多 Key 池 · 优先级兜底 / 均衡轮询 · 额度与余额监控 · 中文管理台
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-10b981"></a>
  <img alt="Node 20.3+" src="https://img.shields.io/badge/node-%E2%89%A520.3-6366f1">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%7C%20stdio-0ea5e9">
</p>

<p align="center"><a href="#english">English</a> · 中文</p>

---

![search2api 管理台概览](docs/assets/dashboard-overview.png)

## 它解决什么问题

给 AI Agent 接搜索时，单一服务商总会遇到：免费额度用完、限流、某些页面抓不动、SERP 和语义搜索要分开买……

search2api 在本地起一个网关，把多家服务商统一成七种能力，按你排好的顺序自动兜底：

| 能力 | 用途 | 接口 |
|---|---|---|
| **Search** | 面向 Agent 的语义搜索 + 摘要 | `POST /api/v1/search` · MCP `search_web` |
| **Fetch** | 按 URL 抓取正文，输出 Markdown | `POST /api/v1/fetch` · MCP `fetch_url` |
| **SERP** | Google 原始自然排名（国家 / 语言 / 条数可选） | `POST /api/v1/serp` · MCP `google_serp` |
| **Maps** | Google Maps 本地商家：名称、地址、坐标、评分、评论数、类别、电话、网站、placeId、营业状态 | `POST /api/v1/maps` · MCP `search_maps` |
| **AI 答案** | ChatGPT / Copilot / Gemini 的真实回答 + 引用来源（AI 可见度追踪），平台可单独开关 | `POST /api/v1/ai` · MCP `ai_answer` |
| **邮箱验证** | valid / invalid / catch_all / unknown + 评分、一次性邮箱、角色账号、MX、邮件服务商，支持批量 | `POST /api/v1/email/verify` · MCP `verify_email` |
| **Browse 云浏览器** | 真浏览器渲染 JS 页面：Markdown / HTML / 正文 / 链接 + 标题、状态码、最终 URL，或托管截图 / PDF | `POST /api/v1/browse` · MCP `browse_page` |

## 特性

- **七条独立路由**：Search、Fetch、SERP、Maps、AI 答案、邮箱验证、Browse 各自一套顺序、开关与超时，互不覆盖；AI 答案还能按平台（chatgpt / copilot / gemini）单独开关和单独排序。
- **两种调度策略**：严格优先级（按顺序依次兜底，推荐）或均衡轮询（每次请求轮换平台）。
- **多 Key 池**：同一引擎可挂多把 Key，单 Key 独立启停、失败冷却、可配出口代理。
- **额度与余额**：按月 / 按日限额，本地计数 + 支持的平台实时查询余额（如 Keenable、Tavily、Serper、Searlo）。
- **自动兜底可见**：每次返回都带 `attempts`，哪家失败、为什么失败一目了然。
- **中文管理台**：概览、监控、路由编排、密钥池、调试台、请求历史、选型调研、接入设置。
- **住宅代理池（中继）**：粘贴 `host:port:user:pass` 挂多家住宅代理，Agent 只需 `POST /api/v1/proxy/lease`（不带 body = 美国、粘性 30 分钟）就领到已自检（国家、坏 IP、机房 IP）的代理，池子严格按管理员设定的顺序依次尝试，经本机中继（HTTP + SOCKS5 同端口）转发，按租约计流量、按池 / 供应商 / 国家统计干净度和剩余流量。详见 [docs/proxy.md](docs/proxy.md)。
- **多种接入方式**：REST API、MCP（Streamable HTTP / stdio）、零依赖 Python CLI，以及给 Claude Code / Codex / OpenCode 用的 Skill（一句话安装）。
- **安全默认**：只监听 `127.0.0.1`；绑定公网地址时强制要求 Bearer Token。

## 支持的引擎

| 引擎 | Search | Fetch | SERP | Maps | AI 答案 | 邮箱验证 | Browse | 免 Key 可用 |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| [Keenable](https://keenable.ai) | ✅ | ✅ | | | | | | |
| [Exa](https://exa.ai) | ✅ | ✅ | | | | | | ✅ |
| [Tavily](https://tavily.com) | ✅ | ✅ | | | | | | ✅ |
| [Firecrawl](https://firecrawl.dev) | ✅ | ✅ | | | | | | ✅ |
| [Parallel](https://parallel.ai) | ✅ | ✅ | | | | | | ✅ |
| [Jina](https://jina.ai) | ✅ | ✅ | ✅ | | | | | ✅ |
| [Serper](https://serper.dev) | ✅ | | ✅ | ✅ | | | | |
| [SerpApi](https://serpapi.com) | ✅ | | ✅ | | | | | |
| [Apify](https://apify.com) | ✅ | ✅ | ✅ | | | | | |
| [Google PSE](https://programmablesearchengine.google.com) | ✅ | | ✅ | | | | | |
| [You.com](https://you.com) | ✅ | | | | | | | ✅ |
| DuckDuckGo HTML | ✅ | | | | | | | ✅ |
| [Searlo](https://searlo.tech) | ✅ | | ✅ | ✅ | ✅ ChatGPT / Copilot / Gemini | ✅ | | |
| [Steel](https://steel.dev) | | | | | ✅ ChatGPT（浏览器驱动） | | ✅ | |

> Searlo 计费（credits）：Search / Maps 1；SERP 走 `/search/web`，10 条以内 1、11-100 条单次 10（11-90 条改为按 10 条一页分页，每页 1，更便宜），`rich:true` 走 `/serp` 完整结果页每页 3（AI Overview 需渲染时 8）；AI 答案 Gemini 4、ChatGPT / Copilot 8（每次约 15-60 秒，Gemini 偶尔约 120 秒），邮箱验证 5（unknown 不计费）；注册送 3000 credits。Serper Maps 每次 3 credits。Searlo 默认只开 Maps / AI / 邮箱三条路由，Search / SERP 需要在「路由编排」里手动打开。
>
> **Searlo AI 每日额度**：未充值账户每个 UTC 日最多 20 次 AI 答案（三个引擎合计，按账户计，网页上手动测试也算），Searlo 没有查询接口，所以 search2api 按 Key 本地计数（配置目录 `searlo-state.json`，重启不丢）。可在 Key 上设 `aiDailyLimit`（管理台「编辑 Key」，或 `PATCH /api/keys/searlo/<keyId> {"aiDailyLimit": 0}`；0 = 不限，适合已充值账户）。到上限的 Key 会被跳过，全部用完时 Searlo AI 被跳过（有其他 AI 引擎就兜底），否则返回 429 `QUOTA_EXHAUSTED` 和 `resetAt`（下一个 00:00 UTC）。Searlo 返回带 used/limit/resetAt 的 429 时会同步计数并让这把 Key 的 AI 冷却到 resetAt（不影响它的 SERP / Maps）；429 `AT_CAPACITY` 只按 Retry-After 冷却该平台。perplexity / aimode / grok 已被 Searlo 关闭（403），不提供。
>
> **AI 超时与计费**：Searlo 客户端超时默认 ChatGPT / Copilot 180 秒、Gemini 150 秒（引擎附加字段 `aiTimeoutSec` 可改，如 `200` 或 `chatgpt=200,gemini=160`），AI 路由总超时默认 200 秒。客户端超时**不会**取消 Searlo 那边的生成，照样计费，所以超时后不重试、不换 Key、不换引擎，返回 `maybeCharged: true`。经 Cloudflare 的公网域名大约 100 秒就会断开请求，长 AI 调用请直接走源站 / 本机 `127.0.0.1:6277` 或 MCP。

> **Steel（Browse）**：云端真浏览器，quick action 一次请求出结果：`/v1/scrape`（markdown / html / cleaned_html / readability + 元数据 + 链接，可附截图 / PDF）、`/v1/screenshot`、`/v1/pdf`（返回 Steel 托管的文件 URL，不是 base64）。计费：免费 Launch 一次性送 $30（90 天有效）；浏览器 $0.10/小时按秒计，`/scrape` 另收 $5/千次（截图、PDF 只收浏览器时长）；quick action 每个客户端 IP 每分钟 20 次；并发 10 个会话（实测 10 个只成 9 个，search2api 每 Key 限 8，引擎附加字段 `maxConcurrent` 可改）。`useProxy`（Steel 住宅代理）、验证码、Stealth 需要一次性充值 $10 验证账户，否则返回 403 `deposit_required`：search2api 默认不发 `useProxy`，遇到 `deposit_required` 不换 Key、不冷却，直接返回 `INVALID_INPUT` 和说明。自带代理免费：请求里给 `proxyUrl`，或在 Key 上设「浏览器代理」，会改走完整会话（创建会话 → CDP 读取 → 一定释放），默认屏蔽图片 / 字体 / 媒体。Steel 没有余额 API，管理台余额显示 n/a（只校验 Key 是否有效），费用看 app.steel.dev。G2 这类 DataDome 站点不开代理时会拿到验证码页，返回 `blocked:true`。
>
> **Steel ChatGPT（AI 答案兜底）**：Steel 也在 AI 路由里提供 `chatgpt` 平台，排在 Searlo 后面（`aiOrder: ["searlo","steel"]`）：在 Steel 会话里用 playwright-core `connectOverCDP` 打开未登录的 chatgpt.com（不走代理），等 0.8 秒后一次性 `insertText` 输入、回车，仍停在 “Where should we begin?” 就重发一次；读最后一个 `[data-assistant-markdown-root]`，文字超过 200 字且连续 3 次（每秒一次）不变即完成，总上限 120 秒，超时有内容则返回 `complete:false, truncated:true`。屏蔽图片 / 字体 / 媒体和 Google 登录脚本，会话一定释放。返回 `answer, answerMarkdown, headings, citations[]`（答案里的链接，保留 `utm_source`）、`sources`、`costUsd`（Steel 会话精确费用）。实测约 14-29 秒、$0.0004-0.0008/次，没有每日 20 次的限制，Searlo 当天额度用完时自动顶上。Copilot / Gemini 仍只走 Searlo。
>
> **下一步（未做）**：Steel 还支持会话级的浏览器操作（点击、填表、登录态保存），可以做成“自然语言驱动的浏览器任务”路由；本轮只做一次性取页。

> “免 Key 可用”指服务商提供按 IP 限额的匿名访问，额度和稳定性以各家官方为准，详见 [docs/provider-access.md](docs/provider-access.md)。

## 快速开始

需要 **Node.js 20.3+**。

```sh
git clone https://github.com/sasharun/search2api.git
cd search2api
pnpm install        # 或 npm install
pnpm build
pnpm start          # = node dist/index.js --http --port 6277
```

打开 <http://127.0.0.1:6277/>，在「密钥池」里填 Key，在「路由编排」里拖好顺序，就能用了。

常用启动参数：

| 参数 | 说明 |
|---|---|
| `--http` | 启动 HTTP（管理台 + REST + MCP） |
| `--port 6277` | 端口 |
| `--host 0.0.0.0` | 监听地址；非本机地址必须配合 Token |
| `--token <TOKEN>` | Bearer Token，也可用环境变量 `SEARCH2API_TOKEN` |
| `--public-origin <URL>` | 反代 / 公网部署时的外部访问地址 |
| `--no-dashboard` | 不提供管理台页面 |
| `--open` | 启动后自动打开浏览器 |

配置、用量和历史保存在 `~/.config/search2api/`（可用 `SEARCH2API_HOME` 改位置）。旧版 `~/.config/web-research-hub/` 会被自动沿用。

可选环境变量：

| 变量 | 说明 |
|---|---|
| `SEARCH2API_CLIENT_TOKEN` | 只能搜索的 Token：可用 `/mcp` 和 `/api/v1/search` 等查询接口，不能访问管理台、设置和代理池 |
| `SEARCH2API_MCP_TOOLS` | 只提供列出的 MCP 工具，逗号分隔，如 `search_web,fetch_url`；留空为全部 |
| `PARALLEL_BASE_URL` | Parallel 区域端点，如 `https://eu.parallel.ai`；设置后 Parallel 必须填 Key（免 Key 入口只在美国） |

想从已有的 `.env` 批量导入 Key：设置 `SEARCH2API_SEED_ENV=/path/to/keys.env`，启动时只补空缺、不覆盖管理台里的修改。支持 `KEENABLE_API_KEY`、`TAVILY_API_KEY`、`JINA_API_KEY`、`SERPER_API_KEY`、`PARALLEL_API_KEY`、`FIRECRAWL_API_KEY`、`APIFY_API_KEY`、`SERPAPI_API_KEY`。

### Docker

```sh
docker run -d --name search2api -p 6277:6277 -v search2api:/data \
  -e SEARCH2API_TOKEN=<TOKEN> ghcr.io/sasharun/search2api:latest \
  --public-origin http://<服务器地址>:6277
```

`latest` 为中文，`latest-en` 为英文界面。`--public-origin` 必须与浏览器访问的地址一致。本地构建：`docker build --build-arg LOCALE=en .`

### 界面语言

默认中文。英文版不改动源码，在构建后按 `locales/en.json` 替换文字：

```sh
pnpm build && pnpm localize en   # 输出到 build/，用 node build/dist/index.js --http 启动
pnpm localize en --missing       # 列出还没有翻译的文字（未翻译的保持中文）
```

## 接入方式

### REST API

```sh
# Search
curl -s http://127.0.0.1:6277/api/v1/search -H "Content-Type: application/json" \
  -d '{"query":"Python 3.13 release notes","provider":"auto","numResults":5}'

# Fetch
curl -s http://127.0.0.1:6277/api/v1/fetch -H "Content-Type: application/json" \
  -d '{"url":"https://example.com"}'

# SERP
curl -s http://127.0.0.1:6277/api/v1/serp -H "Content-Type: application/json" \
  -d '{"query":"cloudflare workers pricing","gl":"us","hl":"en","num":10}'

# Maps（ll 视口优先；只给 location 文字时会拼到查询里：“coffee in San Jose, CA”）
curl -s http://127.0.0.1:6277/api/v1/maps -H "Content-Type: application/json" \
  -d '{"query":"coffee","ll":"@37.3382,-121.8863,13z","gl":"us","hl":"en","num":10}'

# SERP，Serper 风格参数：tbs 时间过滤、location（国家，或城市——城市级会跳过只支持国家的 Searlo），rich 完整结果页
curl -s http://127.0.0.1:6277/api/v1/serp -H "Content-Type: application/json" \
  -d '{"query":"cnc machining service","gl":"us","num":10,"tbs":"qdr:w","location":"United States"}'

# AI 答案（platform: chatgpt | copilot | gemini；约 15-60 秒，Gemini 偶尔约 120 秒；总超时默认 200 秒）
# fresh:true 跳过 Searlo 约 1 小时的答案缓存（照常计费）；retryIncomplete:true 答案疑似被截断时用 fresh 重跑一次（再计费一次）
curl -s --max-time 210 http://127.0.0.1:6277/api/v1/ai -H "Content-Type: application/json" \
  -d '{"query":"best crm for startups","platform":"chatgpt","gl":"us","hl":"en"}'

# 邮箱验证（单个 email，或 emails 数组批量，最多 25 个）
curl -s http://127.0.0.1:6277/api/v1/email/verify -H "Content-Type: application/json" \
  -d '{"email":"someone@example.com"}'

# Browse 云浏览器（format: markdown | html | cleaned_html | readability | links | screenshot | pdf）
curl -s http://127.0.0.1:6277/api/v1/browse -H "Content-Type: application/json" \
  -d '{"url":"https://example.com","format":"markdown","maxChars":20000,"delay":1000}'
```

- `provider`：`auto`（按路由兜底）或指定引擎 id（如 `keenable`、`serper`）。
- Search 还支持 `timeRange`（`day`/`week`/`month`/`year`）或 `startDate` / `endDate`（`YYYY-MM-DD`）。
- 返回统一包含 `ok`、`engine`、结构化结果、现成的 `markdown` 和 `attempts`。
- Maps 返回 `places[]`：`position, title, address, lat, lng, rating, reviews, category, phone, website, placeId, cid, hours, openNow, openState, businessStatus`。
- SERP 额外参数：`tbs`（`qdr:h/d/w/m/y`，可带数字如 `qdr:d3`；Searlo 网页搜索映射为 `dateRestrict`，按小时会放宽到天，不支持的部分丢弃并在 `warnings` 里说明）、`location`、`rich`（Searlo `/serp`：`places` 本地包、`peopleAlsoAsk`、`knowledgeGraph`、`relatedSearches`、`aiOverview{text,references[]}`、`answerBox`（Searlo 没有，恒为 null））、`creditsDeducted`。被跳过的引擎会以 `ok:false, ms:0` 出现在 `attempts` 里，不产生调用。
- AI 答案返回 `answer, answerMarkdown, citations[{url,title,domain,snippet?,date?}]`（URL 原样保留，含 `utm_source`）、`sources, related, platform, model, complete, cached, creditsDeducted, upstreamCoalesced, quota{usedToday,dailyLimit,resetAt}`；疑似被截断（Searlo `complete=false`，或结尾是 “Searching the web”、句子没写完、说有五项只列了两项）时 `complete:false, truncated:true, truncatedReason`。`GET /api/v1/ai/platforms` 列出平台及其开关。
- Searlo 余额优先取最近一次调用的响应头 `X-Credits-Remaining`（`/credit/balance` 会滞后），管理台 Key 列表同时显示 AI 今日用量 / 上限 / 重置时间。
- 邮箱验证返回 `email, status (valid|invalid|catch_all|unknown|error), rawStatus, score, reason, disposable, roleAccount, catchAll, freeProvider, mxFound, smtpCheck, provider, didYouMean`；批量返回 `results[]` 和 `summary`。
- Browse 参数：`url`（必填，缺协议补 https）、`format`（默认 markdown）、`screenshot` / `pdf`（同时附托管文件 URL）、`fullPage`（format=screenshot 时截整页）、`delay`（别名 `waitFor`，加载后再等多少毫秒，≤30000）、`useProxy`（Steel 住宅代理，需验证账户，默认关）、`proxyUrl`（自带代理，走会话模式；会话模式没有托管截图，要截图须加 `base64:true` 返回 PNG base64）、`region`（如 `us-east`；2026-12 实测只有 us-east 可用，填别的返回 400）、`timeout`（秒）、`maxChars`（默认 100000，0 不截断）、`includeLinks`。返回 `url, finalUrl, statusCode, title, description, language, format, content, contentChars, totalChars, truncated, links?, linksCount, screenshotUrl?, pdfUrl?, blocked?, blockedReason?, warnings?, mode (quick|session), costUsd?（会话模式，Steel 返回的精确费用）, estimatedCostUsd（按 Launch 费率本地估算）`。
- 超时：Search 20s、Fetch 45s、SERP 90s、Maps 30s、AI 200s、Email 60s、Browse 90s（「路由编排」可改，5-300 秒）。AI 的失败（如 429 满载）只冷却该平台，不影响同一引擎的 Maps / 邮箱路由。
- 部署了 Token 时加上 `-H "Authorization: Bearer <TOKEN>"`。

住宅代理租约（详见 [docs/proxy.md](docs/proxy.md)）：

```sh
curl -s http://127.0.0.1:6277/api/v1/proxy/lease -H "Content-Type: application/json" \
  -X POST                    # 最简用法：不带 body = 美国、粘性 30 分钟；其他国家 -d '{"country":"de"}'，不限国家 "any" → proxyUrl / socks5Url / exitIp / sticky / expiresAt
curl -s http://127.0.0.1:6277/api/v1/proxy/lease/<leaseId>/report -H "Content-Type: application/json" \
  -d '{"ok":false,"reason":"captcha"}'                 # 不好用就报告，再 lease 一个（该 IP 自动排除）
curl -s "http://127.0.0.1:6277/api/v1/proxy/stats?by=vendor"
```

### Skill（Claude Code / Codex / OpenCode）

不想占 MCP 工具上下文，可以装成 Skill：AI 在终端里调用零依赖的 `search2api.py`。一句话安装：

```sh
curl -fsSL https://raw.githubusercontent.com/sasharun/search2api/main/install.sh \
  | bash -s -- --url https://你的网关域名 --token <TOKEN>
```

- 装到 `~/.agents/skills/search2api`（Codex、OpenCode 读取），并链接到 `~/.claude/skills/search2api`（Claude Code 读取）。
- URL 和 Token 写进 `~/.config/search2api.env`（权限 600）。
- 末尾加 `--mcp`：同时把 MCP 注册到本机已装的 claude / codex / opencode；`--mcp-only` 只注册 MCP。
- 也可以用 `npx skills add sasharun/search2api -g`，再自己写 `~/.config/search2api.env`。

Skill 源码在 [`skills/search2api`](skills/search2api)。管理台「接入与设置」页会按你的域名生成好所有命令，填入 Token 后一键复制。

### MCP

服务启动后 MCP 地址是 `http://127.0.0.1:6277/mcp`（Streamable HTTP）。以 Claude Code / Codex 为例：

```sh
# Claude Code
claude mcp add --transport http --scope user search2api http://127.0.0.1:6277/mcp \
  --header "Authorization: Bearer <TOKEN>"

# Codex
export SEARCH2API_TOKEN=<TOKEN>
codex mcp add search2api --url http://127.0.0.1:6277/mcp --bearer-token-env-var SEARCH2API_TOKEN

# OpenCode
opencode mcp add search2api --global --url http://127.0.0.1:6277/mcp --header "Authorization=Bearer <TOKEN>"
```

本地免 Token 运行时可以去掉鉴权参数。

也可以走 stdio：让客户端执行 `node /path/to/search2api/dist/index.js`（不带参数）。

提供的工具：`search_web` · `fetch_url` · `google_serp` · `search_maps` · `ai_answer` · `verify_email` · `browse_page` · `get_engine_status` · `update_engine_config` · `open_dashboard` · `get_proxy` · `report_proxy`（住宅代理租约）。

### Python CLI

`client/search2api.py` 只用标准库，适合脚本和其他 Agent 框架：

```sh
python3 client/search2api.py search "你的问题"
python3 client/search2api.py fetch  "https://example.com"
python3 client/search2api.py serp   "SEO 关键词" --gl us --hl en --num 10
python3 client/search2api.py maps   "coffee" --ll @37.3382,-121.8863,13z     # 或 --location "San Jose, CA"
python3 client/search2api.py ai     "best crm for startups" --platform gemini
python3 client/search2api.py email  someone@example.com other@example.com
python3 client/search2api.py browse "https://example.com" --format markdown --max-chars 20000
python3 client/search2api.py proxy lease                          # 输出一行美国代理 URL；--country de / --rotating / --socks5 / --json
python3 client/search2api.py proxy report <leaseId> bad --reason captcha   # 然后再 lease 一个
python3 client/search2api.py proxy stats --by vendor
```

从环境变量或 `~/.config/search2api.env` 读取 `SEARCH2API_URL`、`SEARCH2API_TOKEN`、`SEARCH2API_TIMEOUT`。

## 管理台

**监控**：参考 sub2api 做的简化版，只看最关心的几件事：请求量、成功率、平均耗时（P50 / P95）、近 1 小时、请求趋势、Search / Fetch / SERP 分项、各引擎健康度和最近失败，24 小时 / 7 天 / 30 天切换，30 秒自动刷新。数据按小时聚合存在配置目录的 `metrics.json`，保留 31 天。

![监控](docs/assets/dashboard-monitor.png)

| 路由编排 | 接入与设置 |
|---|---|
| ![路由编排](docs/assets/dashboard-routing.png) | ![接入与设置](docs/assets/dashboard-guide.png) |

## 开发

```sh
pnpm dev         # tsx 热启动，端口 6277
pnpm typecheck
pnpm test
```

> 测试套件继承自上游，正在随中文化和新引擎逐步迁移，目前有部分用例未适配。

## 致谢

search2api 基于 Robin Bially 的 [search-rotation](https://github.com/robin-bially/search-rotation-mcp)（MIT）二次开发，在此基础上新增了 SERP 能力、Keenable / Serper / SerpApi / Apify 引擎、多 Key 池、三路独立路由、余额查询、Python CLI 和全新的中文管理台。

## License

[MIT](LICENSE)

---

<a id="english"></a>

## English

![Dashboard in English](docs/assets/dashboard-overview-en.png)

**search2api** turns many web search, page-extraction and SERP providers into **one REST API and one MCP server**, with a local dashboard (Chinese or English) for key pools, routing order and quotas.

- Seven independent routes: **Search**, **Fetch** (URL → Markdown), **SERP** (raw Google organic rankings), **Maps** (Google Maps local businesses), **AI answers** (what ChatGPT / Copilot / Gemini answer, with cited sources) **Email verification** and **Browse** (render a page in a real cloud browser: markdown / HTML / readable text / links, or a hosted screenshot / PDF).
- Strict-priority failover or round-robin, per route; AI answers can additionally be switched on/off and ordered per platform.
- Multiple keys per provider with per-key toggles, cooldowns and optional proxy; monthly/daily limits and live balance checks where supported.
- Providers: Keenable, Exa, Tavily, Firecrawl, Parallel, Jina, Serper, SerpApi, Apify, Google PSE, You.com, DuckDuckGo, Searlo, Steel.
- Interfaces: REST (`/api/v1/search|fetch|serp|maps|ai|email/verify|browse`), MCP over Streamable HTTP (`/mcp`) or stdio, a zero-dependency Python CLI, and an agent **Skill** for Claude Code / Codex / OpenCode with a one-line installer (`install.sh`).

| Provider | Search | Fetch | SERP | Maps | AI answers | Email verify | Browse | Keyless |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Keenable | ✅ | ✅ | | | | | | |
| Exa / Tavily / Firecrawl / Parallel | ✅ | ✅ | | | | | | ✅ |
| Jina | ✅ | ✅ | ✅ | | | | | ✅ |
| Serper | ✅ | | ✅ | ✅ (3 credits) | | | | |
| SerpApi / Google PSE | ✅ | | ✅ | | | | | |
| Apify | ✅ | ✅ | ✅ | | | | | |
| You.com / DuckDuckGo | ✅ | | | | | | | ✅ |
| Searlo | ✅ | | ✅ | ✅ (1 credit) | ✅ ChatGPT / Copilot (8) · Gemini (4) | ✅ (5, unknown free) | | |
| Steel | | | | | ✅ ChatGPT (browser-driven, ~$0.0008) | | ✅ (~$0.005 + browser seconds) | |

| Route | REST | MCP tool | Default timeout |
|---|---|---|---|
| Maps | `POST /api/v1/maps {query, ll?, location?, gl, hl, num, page}` → `places[]` | `search_maps` | 30 s |
| AI answers | `POST /api/v1/ai {query, platform, gl, hl, fresh?, retryIncomplete?}` → `answer, answerMarkdown, citations[], sources, platform, model, complete, truncated?, cached, creditsDeducted, quota` | `ai_answer` | 200 s |
| Email | `POST /api/v1/email/verify {email}` or `{emails:[…≤25]}` → `status, score, reason, disposable, roleAccount, catchAll, mxFound, provider` | `verify_email` | 60 s |
| Browse | `POST /api/v1/browse {url, format?, screenshot?, pdf?, fullPage?, delay?/waitFor?, useProxy?, proxyUrl?, region?, timeout?, maxChars?, includeLinks?, base64?}` → `finalUrl, statusCode, title, content, truncated, totalChars, links?, linksCount, screenshotUrl?, pdfUrl?, blocked?, mode, costUsd?, estimatedCostUsd` | `browse_page` | 90 s |
- **Steel specifics (Browse)**: quick actions (`/v1/scrape`, `/v1/screenshot`, `/v1/pdf`) return hosted file URLs, not base64. Free Launch plan: one-time $30 credits; browser time $0.10/h billed per second plus $5 per 1,000 `/scrape` calls; 20 quick actions per minute per client IP; 10 concurrent sessions (search2api caps each key at 8, `maxConcurrent` extra). `useProxy`, CAPTCHA solving and Stealth need a one-time $10 deposit, otherwise Steel answers 403 `deposit_required`: search2api never sends `useProxy` unless asked and returns that as a non-retryable `INVALID_INPUT` without cooling the key. Your own proxy is free: pass `proxyUrl` (or set a per-key browser proxy) and the page is read in a full session (create → CDP → always released; images / fonts / media blocked). Steel has no balance API, so the dashboard shows n/a. Steel also serves the AI route's `chatgpt` platform after Searlo (`aiOrder: ["searlo","steel"]`): it drives logged-out chatgpt.com in a Steel session (playwright-core `connectOverCDP`, no proxy; wait 0.8 s, one `insertText`, Enter, resend once if the page still says "Where should we begin?"; done when the last `[data-assistant-markdown-root]` is over 200 chars and unchanged for three 1 s polls; 120 s cap, `complete:false` if still growing), returns `answer, answerMarkdown, headings, citations` (links in the answer, `utm_source` kept) and the exact session `costUsd`. Measured 14-29 s and $0.0004-0.0008 per answer with no daily cap, so it takes over when Searlo's 20-a-day quota is used up. Next step, not built yet: session-driven browser tasks (click, fill, stay signed in) from natural-language instructions.
- **Searlo specifics**: free accounts get 20 AI answers per UTC day (all engines, per account); search2api counts them locally per key (`aiDailyLimit`, 0 = unlimited), skips exhausted keys and returns 429 `QUOTA_EXHAUSTED` with `resetAt` when none is left. AI client timeouts default to 180 s (ChatGPT / Copilot) and 150 s (Gemini); a timed-out answer is still billed upstream, so it is never retried and the error carries `maybeCharged: true`. Cloudflare cuts proxied requests at ~100 s: call long AI answers on the origin / `127.0.0.1:6277` or via MCP. SERP accepts Serper-style `tbs` (`qdr:…` → `dateRestrict`), `location` (city/state skips Searlo, which is country-only) and `rich: true` (full `/serp`: local pack, People Also Ask, knowledge graph, related searches, AI Overview).
- **Residential proxy pools (relay mode)**: paste `host:port:user:pass` lines from several vendors (Rainproxy, Nyxon, SerpProxies, Loopway, or any vendor via a username template). Minimal agent usage is a bare `POST /api/v1/proxy/lease` with no body (= US, sticky 30 min; pass `{"country":"de"}` for another country, `"any"` for no restriction), then use `proxyUrl`; the exit IP was already self-checked (country, bad-IP list, datacenter flag, optional target probe). Pools are tried strictly in the admin's priority order, falling through to the next only when one fails. On failure call `POST /api/v1/proxy/lease/:id/report {ok:false}` (blacklists the IP, ends the lease) and lease again. One relay port speaks HTTP and SOCKS5, counts bytes per lease, logs every connection, and tracks remaining traffic and cleanliness per pool / vendor / country. MCP tools `get_proxy` / `report_proxy`. See [docs/proxy.md](docs/proxy.md).
- A simple **monitor** page: request volume, success rate, latency (P50/P95), per-route and per-engine health, recent failures.
- Binds to `127.0.0.1` by default; any non-loopback bind requires a bearer token (`--token` / `SEARCH2API_TOKEN`).
- English dashboard and messages: `pnpm build && pnpm localize en`, then `node build/dist/index.js --http`, or the Docker image `ghcr.io/sasharun/search2api:latest-en` (`-e SEARCH2API_TOKEN=…`, `-v search2api:/data`, `--public-origin http://<host>:6277`). The texts are in `locales/en.json`.
- Optional: `SEARCH2API_CLIENT_TOKEN` is a second token that can only search (no dashboard, settings or proxies), `SEARCH2API_MCP_TOOLS` limits the offered MCP tools (`search_web,fetch_url`), and `PARALLEL_BASE_URL` selects a Parallel region such as `https://eu.parallel.ai` (needs a key).

```sh
git clone https://github.com/sasharun/search2api.git && cd search2api
pnpm install && pnpm build && pnpm start   # dashboard at http://127.0.0.1:6277/
```

Forked from [search-rotation](https://github.com/robin-bially/search-rotation-mcp) by Robin Bially (MIT).
