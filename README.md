<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/wordmark-dark.svg">
    <img src="docs/assets/brand/wordmark-light.svg" width="460" alt="search2api">
  </picture>
</p>

<p align="center">
  <b>把一堆搜索 / 抓取 / SERP 服务，聚合成一个 REST API + MCP Server。</b><br>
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

search2api 在本地起一个网关，把多家服务商统一成三种能力，按你排好的顺序自动兜底：

| 能力 | 用途 | 接口 |
|---|---|---|
| **Search** | 面向 Agent 的语义搜索 + 摘要 | `POST /api/v1/search` · MCP `search_web` |
| **Fetch** | 按 URL 抓取正文，输出 Markdown | `POST /api/v1/fetch` · MCP `fetch_url` |
| **SERP** | Google 原始自然排名（国家 / 语言 / 条数可选） | `POST /api/v1/serp` |

## 特性

- **三条独立路由**：Search、Fetch、SERP 各自一套顺序与开关，互不覆盖。
- **两种调度策略**：严格优先级（按顺序依次兜底，推荐）或均衡轮询（每次请求轮换平台）。
- **多 Key 池**：同一引擎可挂多把 Key，单 Key 独立启停、失败冷却、可配出口代理。
- **额度与余额**：按月 / 按日限额，本地计数 + 支持的平台实时查询余额（如 Keenable、Tavily）。
- **自动兜底可见**：每次返回都带 `attempts`，哪家失败、为什么失败一目了然。
- **中文管理台**：概览、监控、路由编排、密钥池、调试台、请求历史、选型调研、接入设置。
- **多种接入方式**：REST API、MCP（Streamable HTTP / stdio）、零依赖 Python CLI，以及给 Claude Code / Codex / OpenCode 用的 Skill（一句话安装）。
- **安全默认**：只监听 `127.0.0.1`；绑定公网地址时强制要求 Bearer Token。

## 支持的引擎

| 引擎 | Search | Fetch | SERP | 免 Key 可用 |
|---|:-:|:-:|:-:|:-:|
| [Keenable](https://keenable.ai) | ✅ | ✅ | | |
| [Exa](https://exa.ai) | ✅ | ✅ | | ✅ |
| [Tavily](https://tavily.com) | ✅ | ✅ | | ✅ |
| [Firecrawl](https://firecrawl.dev) | ✅ | ✅ | | ✅ |
| [Parallel](https://parallel.ai) | ✅ | ✅ | | ✅ |
| [Jina](https://jina.ai) | ✅ | ✅ | ✅ | ✅ |
| [Serper](https://serper.dev) | ✅ | | ✅ | |
| [SerpApi](https://serpapi.com) | ✅ | | ✅ | |
| [Apify](https://apify.com) | ✅ | ✅ | ✅ | |
| [Google PSE](https://programmablesearchengine.google.com) | ✅ | | ✅ | |
| [You.com](https://you.com) | ✅ | | | ✅ |
| DuckDuckGo HTML | ✅ | | | ✅ |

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

想从已有的 `.env` 批量导入 Key：设置 `SEARCH2API_SEED_ENV=/path/to/keys.env`，启动时只补空缺、不覆盖管理台里的修改。支持 `KEENABLE_API_KEY`、`TAVILY_API_KEY`、`JINA_API_KEY`、`SERPER_API_KEY`、`PARALLEL_API_KEY`、`FIRECRAWL_API_KEY`、`APIFY_API_KEY`、`SERPAPI_API_KEY`。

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
```

- `provider`：`auto`（按路由兜底）或指定引擎 id（如 `keenable`、`serper`）。
- Search 还支持 `timeRange`（`day`/`week`/`month`/`year`）或 `startDate` / `endDate`（`YYYY-MM-DD`）。
- 返回统一包含 `ok`、`engine`、结构化结果、现成的 `markdown` 和 `attempts`。
- 部署了 Token 时加上 `-H "Authorization: Bearer <TOKEN>"`。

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

提供的工具：`search_web` · `fetch_url` · `google_serp` · `get_engine_status` · `update_engine_config` · `open_dashboard`。

### Python CLI

`client/search2api.py` 只用标准库，适合脚本和其他 Agent 框架：

```sh
python3 client/search2api.py search "你的问题"
python3 client/search2api.py fetch  "https://example.com"
python3 client/search2api.py serp   "SEO 关键词" --gl us --hl en --num 10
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

**search2api** turns many web search, page-extraction and SERP providers into **one REST API and one MCP server**, with a local dashboard (Chinese UI) for key pools, routing order and quotas.

- Three independent routes: **Search**, **Fetch** (URL → Markdown) and **SERP** (raw Google organic rankings).
- Strict-priority failover or round-robin, per route.
- Multiple keys per provider with per-key toggles, cooldowns and optional proxy; monthly/daily limits and live balance checks where supported.
- Providers: Keenable, Exa, Tavily, Firecrawl, Parallel, Jina, Serper, SerpApi, Apify, Google PSE, You.com, DuckDuckGo.
- Interfaces: REST (`/api/v1/search|fetch|serp`), MCP over Streamable HTTP (`/mcp`) or stdio, a zero-dependency Python CLI, and an agent **Skill** for Claude Code / Codex / OpenCode with a one-line installer (`install.sh`).
- A simple **monitor** page: request volume, success rate, latency (P50/P95), per-route and per-engine health, recent failures.
- Binds to `127.0.0.1` by default; any non-loopback bind requires a bearer token (`--token` / `SEARCH2API_TOKEN`).

```sh
git clone https://github.com/sasharun/search2api.git && cd search2api
pnpm install && pnpm build && pnpm start   # dashboard at http://127.0.0.1:6277/
```

Forked from [search-rotation](https://github.com/robin-bially/search-rotation-mcp) by Robin Bially (MIT).
