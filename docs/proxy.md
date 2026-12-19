# 代理池（Proxy）模块

把多家住宅代理供应商的账号挂进 search2api，Agent 只要说“给我一个美国的、粘性 30 分钟的代理”，就拿到一条**已经自检过**的代理地址（走本机中继），不好用就上报再要一个。流量、出口 IP、干净度按池 / 供应商 / 国家统计。

## 工作方式

```
Agent ──HTTP/SOCKS5──▶ search2api 中继 (0.0.0.0:7900, 租约账号) ──▶ 供应商网关 (按租约生成的用户名) ──▶ 目标站
```

1. `POST /api/v1/proxy/lease` 选池（按权重随机、粘性/轮换能力、国家白名单、剩余流量），生成新会话 id 和供应商用户名。
2. 通过上游会话自检：`http://ip-api.com/json?fields=...`（约 1 KB），失败再试 `https://ipinfo.io/json`。要求国家一致、不在坏 IP 名单（全局或按目标域名）、不是机房 IP（`hosting`，可用 `allowHosting:true` 放开）、不在调用方 `exclude` 里；给了 `target` 才额外探测目标站（状态码 < 400 且不是验证码页）。不通过就换新会话 / 换池，默认最多 4 次。自检流量计入池子。
3. 返回中继地址 + 一次性租约账号（密码只在这次响应里出现，服务端只存哈希）。中继按租约转发到对应上游会话，逐连接计上下行字节。
4. 用着不行：`POST /api/v1/proxy/lease/:id/report {"ok":false,"reason":"captcha","target":"https://site.com"}` → 出口 IP 进坏名单（默认 24 h，给了 target 只对该域名），粘性租约作废；再 lease 一个即可。
5. 上游返回 `x-proxy-error: strict-session-unavailable`（Rainproxy strict 会话设备离线，SOCKS5 回 0x04）时，中继回 502 并自动把租约标记为 dead。

## API

所有 `/api/v1/proxy/*` 与其他 `/api/v1` 一样用 `Authorization: Bearer <TOKEN>`。

```sh
# 领取（默认 sticky:true, minutes:30, check:true）
curl -s $S2A/api/v1/proxy/lease -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"country":"us","sticky":true,"minutes":30}'
# → {leaseId, proxyUrl, httpUrl, socks5Url, host, port, username, password, protocol, sticky, minutes, expiresAt,
#    vendor, poolId, poolLabel, exitIp, country, city, asn, isp,
#    checks:{countryMatch, hosting, proxyFlag, blacklisted, targetOk, latencyMs}, attempts, failedAttempts[], quotaWarning?}

curl -x "$PROXY_URL" https://example.com            # HTTP 代理（CONNECT / 绝对 URI）
curl -x "${SOCKS5_URL}" https://example.com         # 同一端口也认 SOCKS5（用户名/密码）

# 轮换 IP（每个新连接一个新出口）
-d '{"country":"us","sticky":false}'
# 其他参数：type（池类型：residential 默认 / mobile / datacenter / isp / any；移动流量贵，只在明确需要时用 mobile）、protocol:"socks5"（proxyUrl 用 socks5h://）、pool（池 id 或备注）、vendor、target、exclude:[ip]、check:false、allowHosting、maxAttempts

POST   /api/v1/proxy/lease/:id/report   {ok:boolean, reason?, target?}
DELETE /api/v1/proxy/lease/:id          释放
GET    /api/v1/proxy/lease/:id
GET    /api/v1/proxy/leases?limit=100&active=1
GET    /api/v1/proxy/stats?by=pool|vendor|country&since=ISO
       → groups[]: leases, active, dead, checks, checkPass, checkPassRate, failReasons, uniqueIps, duplicateIpRate,
         hostingFlagged, proxyFlagged, reports, reportFailRate, bytesUp, bytesDown, checkBytes, conns, connErrors, avgCheckLatencyMs
         + pools[]: quota / traffic
```

失败：`503 NO_POOL`（没有能满足的池，例如要粘性但只有轮换池）、`502 CHECK_FAILED`（`attempts[]` 列出每次的池和原因）、`400 INVALID_INPUT`。

MCP 工具：`get_proxy`（参数同上）、`report_proxy`（leaseId, ok, reason?, target?）。Python CLI / Skill：`search2api.py proxy lease|report|release|leases|stats`。

## 管理（管理台「代理池」页或 API）

```
GET    /api/proxy/vendors                 内置供应商、用户名模板、能力
GET    /api/proxy/pools                   列表（用户名、密码、vendorApiKey 全部打码）
POST   /api/proxy/pools  {lines:"host:port:user:pass\n...", vendor?, label?, protocol?(http|socks5|auto), userTemplate?, passTemplate?, weight?, quota?}
POST   /api/proxy/pools/:id/detect        重新探测上游协议
PATCH  /api/proxy/pools/:id {label, enabled, weight, countries, userTemplate, passTemplate, sidStyle, sticky, rotating, maxStickyMinutes, protocol, vendorApiKey, ...}
DELETE /api/proxy/pools/:id
POST   /api/proxy/pools/:id/test {country?, sticky?, target?}   单次自检，不建租约
PUT    /api/proxy/pools/:id/quota {baselineRemainingGB, baselineAt?, estimate?, warnRatio?} | {clear:true}
POST   /api/proxy/pools/:id/balance       供应商余额 API 钩子（配置了 vendorApiKey 且该供应商已实现时重设基线）
GET/PUT /api/proxy/settings {relayEnabled, relayHost, relayPort, publicHost, checkAttempts, badIpTtlHours, maxConnsPerLease, quotaWarnRatio, graceSec}
```

每个池有 `type`（residential / mobile / datacenter / isp，按主机自动识别，例如 mobile.kookeey.info 为 mobile，可 PATCH 修改）；租约默认只用 residential 池，`type:"mobile"` 才会用移动池，指定 `pool` 时不按类型过滤。

池子的唯一标识是 `host + port + 基础用户名 + 密码` 的哈希：同一个供应商多个子账号基础用户名一样、只有密码不同时也会各算一个池。粘贴的用户名会去掉已知的 `country / session / sesstime / time / ttl / quality / strict ...` 片段得到基础用户名，`quality-high`、`strict-true` 作为池默认值保留，国家 / 时长 / 会话每次租约重新生成。

### 剩余流量

每个池可设 `quota.baselineRemainingGB`（从供应商后台读到的剩余量）。剩余 = 基线 − 设基线之后中继统计的上下行字节（含自检流量），1 GB 按 10^9 字节算。低于 `warnRatio`（默认 10%）时列表标黄、租约响应带 `quotaWarning`；≤ 1 MB 时不再分配该池。`estimate:true` 表示是估计值。供应商余额 API 是可插拔钩子（`VendorSpec.balance`），目前没有实现：Rainproxy 有 `b2.rainproxy.io/api/v1`（Bearer `rpc_` key），SerpProxies 据称有只读 API，Nyxon 普通用户没有。

## 供应商与用户名模板

用户名模板 `userTemplate` 和密码模板 `passTemplate`（有的供应商把国家/会话放在密码里，比如 Kookeey），占位符：`{base}`（基础用户名）`{basePass}`（基础密码）`{cc}`（小写国家）`{CC}`（大写国家）`{sid}` `{min}`/`{ttlMin}` `{ttlSec}` `{quality}` `{strict}`；`{name|默认值}` 在值为空时用默认值（如 `{cc|global}`）；`[...]` 里只要有一个（不带默认值的）占位符为空整段就省略（轮换租约没有 sid/min/ttlSec，不指定国家就没有 cc）。generic 池可以在池上设 `userTemplate`，新供应商不用改代码。

| vendor | 识别主机 | 模板 | 粘性 | 轮换 | 2026-12-19 实测 |
|---|---|---|---|---|---|
| `rainproxy` | `*.rainproxy.io` | `{base}[-country-{cc}][-quality-{quality}][-time-{min}-session-{sid}][-strict-{strict}]`（gb→uk） | 1–1440 min | ✅ | 3333 端口 HTTP / SOCKS5 都通 |
| `nyxon-budget` | `budget.gw.nyxon.sh` | `{base}[-country-{cc}]` | ❌ | ✅ 每连接换 IP | 9696、6969 都同时认 HTTP 和 SOCKS5 |
| `nyxon` | `*.nyxon.sh`（geo.gw） | `{base}[-country-{cc}][-session-{sid}-time-{ttlSec}]` | ✅ | ✅ | 未测（无账号） |
| `serpproxies-udp` | `*.serpproxies.com` | `{base}[_country-{cc}][_session-{sid}_sesstime-{min}]` | 30 min | ❌ | `_country-de` 前后位置都行；`-country-de` 连字符 407 |
| `loopway-udp` | `*.loopway.io`（非 private-） | 同上 | 30 min | ❌ | `_country-de` 有效，1710 端口两种协议都通 |
| `loopway-private` | `private-residential.loopway.io` | `{base}[-country-{cc}][-session-{sid}-ttl-{ttlSec}]`，会话 id 为 8 位数字 | 30 min | ❌ | `-country-de` 前后位置都行，5555 端口两种协议都通 |
| `kookeey` | `gate.kookeey.info`（住宅）/ `mobile.kookeey.info`（移动，type=mobile） | 用户名原样，密码 `{basePass}-{cc|global}-{sid}`，会话 8 位数字（粘贴的密码会去掉末尾 `-国家-会话`） | 后台设定 | ❌ | 小写 `us` 和大写 `US` 都行，`global` = 不限国家；1000 / 1086 端口两种协议都通 |
| `generic` | 其他 | `{base}` 或池的 `userTemplate` | 视配置 | ✅ | — |

上游协议按池的 `protocol`：添加时不指定（或 `"auto"`）会探测端口，先发 SOCKS5 握手、再发不带凭据的 CONNECT，两种都通时选 SOCKS5（域名交给上游解析，remote DNS），结果存在池上；`POST /api/proxy/pools/:id/detect` 可重新探测。中继对 HTTP 和 SOCKS5 上游都能串联。

## 中继与日志

- 一个端口同时支持 HTTP 代理（CONNECT 与 `http://` 绝对 URI 转发）和 SOCKS5（用户名/密码），按首字节区分。默认 `0.0.0.0:7900`，有池子时随服务启动（`proxy.relayEnabled:false` 关闭）。服务器有公网 IP 时把 `proxy.publicHost` 设成它，返回的 URL 才能直接用；端口要在防火墙 / 云安全组放行。Cloudflare 只代理 HTTP(S)，所以中继端口必须直连公网 IP。
- 鉴权失败每个来源 IP 每分钟超过 30 次直接断开；每个租约并发连接上限 64；租约到期后有 60 秒宽限。
- 每个连接写一行日志到 `SEARCH2API_HOME/proxy-logs/proxy-YYYY-MM-DD.jsonl`：`ts, type:"conn", leaseId, poolId, vendor, exitIp, kind, target(host:port), up, down, ms, result, error?, leaseDead?, client`；租约、上报、释放也各有一行。永远不写密码或上游用户名。
- 租约、自检记录、坏 IP 名单、每池字节计数保存在 `SEARCH2API_HOME/proxy-state.json`（5 秒合并写，退出时落盘），重启后统计不丢。
