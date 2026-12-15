---
name: search2api
description: 联网查资料的首选工具：search 搜网页、fetch 抓整页原文转 markdown、serp 查 Google 排名，统一走自建 search2api 网关（Keenable / Exa / Tavily / Jina 等多引擎自动降级）。需要上网查信息、读某个网页全文或看搜索排名时使用。
---

# search2api

在终端里运行本 skill 目录下的脚本（零依赖，只要 Python 3）：

```bash
S2A=~/.agents/skills/search2api/scripts/search2api.py   # Claude Code 下也可以用 ~/.claude/skills/search2api/scripts/search2api.py
python3 $S2A search "完整的问题，带上时间、地区、型号等限定"
python3 $S2A fetch "https://example.com/some/page"
python3 $S2A serp "关键词" --gl us --hl en --num 10
```

- `search`：返回网页链接 + 摘录。网关按后台配置的顺序自动选引擎，某家限流或失效会自动换下一家。
- `fetch`：返回整页 markdown（保留代码块）。单页被目标站拦截时网关会顺延到下一家抓取引擎。
- `serp`：返回 Google 自然排名（标题、链接、位置），适合查 SEO 排名；比较慢，最长可能要一两分钟。
- 排查时可加 `--provider <引擎id>` 指定单路，例如 `--provider keenable`、`--provider exa`、`--provider tavily`、`--provider jina`。
- 版本号、价格这类时效信息不要直接采信搜索摘录：能用 `npm view`、`gh api`、官方页面直接查的就去查，或用 `fetch` 打开原文核对日期。

## 使用建议

搜多深看问题本身，下面只是建议，不是固定流程。

- 简单问题（单一事实、找某个官方页面）：搜一次，结果够用就直接答。
- 复杂问题（时效性强、说法不一、要对比或下判断）：多搜几轮，换关键词或中英文各搜一次，再对照结果。
- 关键事实最好有两个独立来源对得上。说法不一致时用 `fetch` 打开原文核对，并在回答里说明分歧。
- 问题写完整通常比零散关键词效果好。

## 失败处理

脚本失败时退出码为 1，stderr 打印原因：

- `HTTP 401`：Token 不对或没配置，检查 `~/.config/search2api.env`。
- `HTTP 503` / 所有引擎都失败：网关这一刻没有可用引擎，稍后再试。
- 连接失败：网关地址不通。

这时 search 改用内置 WebSearch，fetch 改用内置 WebFetch，并在回答里说明 search2api 失败了。

## 配置

网关地址和访问 Token 在 `~/.config/search2api.env`（也可以用同名环境变量覆盖）：

```
SEARCH2API_URL=https://你的网关域名
SEARCH2API_TOKEN=访问 Token
```

不要把 Token 打印出来或写进别的文件。引擎的 API Key 都保存在网关服务器上，客户端不需要。
