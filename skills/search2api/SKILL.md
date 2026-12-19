---
name: search2api
description: 联网查资料的首选工具：search 搜网页、fetch 抓整页原文转 markdown、serp 查 Google 排名、maps 查 Google 地图本地商家、ai 看 ChatGPT/Copilot/Gemini 怎么回答、email 验证邮箱、browse 用云浏览器打开 JS 页面 / 截图、proxy 领一个按国家筛选并已自检干净的住宅代理，统一走自建 search2api 网关（多引擎自动降级）。需要上网查信息、读网页全文、看搜索排名、找附近商家、做 AI 可见度检查、验证邮箱，或 fetch 抓不到的 JS 页面、需要某国住宅 IP 代理时使用。
---

# search2api

在终端里运行本 skill 目录下的脚本（零依赖，只要 Python 3）：

```bash
S2A=~/.agents/skills/search2api/scripts/search2api.py   # Claude Code 下也可以用 ~/.claude/skills/search2api/scripts/search2api.py
python3 $S2A search "完整的问题，带上时间、地区、型号等限定"
python3 $S2A fetch "https://example.com/some/page"
python3 $S2A serp "关键词" --gl us --hl en --num 10
python3 $S2A maps "coffee" --location "San Jose, CA"          # 或 --ll @37.3382,-121.8863,13z
python3 $S2A ai "best crm for startups" --platform chatgpt     # chatgpt | copilot | gemini
python3 $S2A email someone@example.com [more@example.com ...]  # 最多 25 个
python3 $S2A browse "https://example.com" --max-chars 20000     # --format html|readability|links|screenshot|pdf，--delay 2000，--screenshot
python3 $S2A proxy lease                                      # stdout 一行代理 URL（默认美国、粘性 30 分钟）；--country de 换国家，--json 看全部字段
python3 $S2A proxy report <leaseId> bad --reason captcha       # 用着不行就报告，然后重新 lease（该 IP 自动排除）
python3 $S2A proxy stats --by vendor
```

- `search`：返回网页链接 + 摘录。网关按后台配置的顺序自动选引擎，某家限流或失效会自动换下一家。
- `fetch`：返回整页 markdown（保留代码块）。单页被目标站拦截时网关会顺延到下一家抓取引擎。
- `serp`：返回 Google 自然排名（标题、链接、位置），适合查 SEO 排名；比较慢，最长可能要一两分钟。
- `maps`：返回 Google Maps 商家列表（名称、地址、坐标、评分、评论数、电话、网站、营业状态）。用 `--ll` 精确定位，或 `--location` 写地点文字；都不给时默认全美范围（按 `--gl` 国家）。
- `ai`：返回该 AI 助手给普通用户的真实回答和引用来源，用于 AI 可见度 / 品牌提及检查；每次 15-60 秒、消耗 credits（Gemini 4、ChatGPT/Copilot 8），不要拿它当通用大模型调用，也不要并发多次刷同一问题。
- `email`：返回 valid / invalid / catch_all / unknown 及评分、一次性邮箱、角色账号等；不会发信。每个明确结论消耗 5 credits。
- `browse`：用云浏览器（Steel）真渲染页面，返回 markdown（或 html / 正文 / 链接）、标题、状态码、最终 URL；`--format screenshot|pdf` 或 `--screenshot` 给托管文件链接。每次计费（约 $0.005 + 几秒浏览器时长），先用 `fetch`，抓不到或内容是空壳再用它。结果带 `BLOCKED` 说明拿到的是反爬验证码页，不是正文。不要加 `--use-proxy`（账户未验证会直接失败）。
- `proxy lease`：什么都不给 = 美国、粘性 30 分钟；要别的国家给 `--country de`，不限国家 `--country any`。网关自己挑池、开新会话、先自检出口 IP（国家对得上、不在坏 IP 名单、不是机房 IP）再给你，直接把输出的 URL 当 HTTP 代理用（`curl -x "$URL" ...`；`--json` 里还有 `socks5Url`、出口 IP、到期时间）。默认粘性 30 分钟同一个 IP；返回的 `sticky=false` 表示这个代理每个连接可能换 IP（stderr 会有 note）。代理连不上、被封、出验证码：`proxy report <leaseId> bad --reason ...`，再 `proxy lease` 一个新的，被报告的 IP 不会再发给你，不用管别的。流量按池子计费，不要用它下载大文件；只在确实需要代理 IP 时用。用完可以 `proxy release <leaseId>`。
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
