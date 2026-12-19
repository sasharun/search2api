"use strict";

/* search2api — 现代中文聚合管理台（概览 / 路由编排 / 密钥池 / 调试台 / 历史 / 接入设置） */

const $ = (s) => document.querySelector(s);

const state = {
  meta: null,
  config: null,
  status: [],
  history: [],
  route: "/",
  activeKeyPlatform: "keenable",
  testOutputs: {},       // { "search:keenable": { loading, ok, ms, text, error } }
  keyTestOutputs: {},    // { keyId: { loading, ok, ms, text } }
  balanceLoading: new Set(),
  historyOpen: new Set(),
  histFilter: { kind: "all", engine: "", q: "" },
  research: {
    data: null,
    tab: "summary",      // "summary" | "recommended" | "excluded" | "unverified" | "sources"
    q: "",
    filter: "all",       // "all" | "no-card" | "monthly"
    openRows: new Set(),
  },
  chat: {
    mode: "search",      // "search" | "fetch" | "serp" | "maps" | "ai" | "email" | "browse"
    provider: "auto",
    platform: "chatgpt", // AI 答案平台
    location: "",        // Maps 地点（文字或 @lat,lng,zoomz）
    gl: "us",
    hl: "en",
    num: 10,
    loading: false,
    messages: [],
  },
  monitor: { range: "24h", data: null, loading: false, error: "" },
  guideTab: "skill",
  guideToken: "",
  unauthorized: false,
  proxy: { loaded: false, loading: false, pools: [], leases: [], stats: null, settings: null, relay: null, by: "pool", test: {} },
};

const PAGE_META = {
  "/": { title: "概览", desc: "Search / Fetch / SERP 三链路状态、密钥余额与本月统计" },
  "/monitor": { title: "监控", desc: "请求量、成功率、耗时与各引擎健康度，30 秒自动刷新" },
  "/routing": { title: "路由编排", desc: "Search、Fetch、SERP、Maps、AI 答案、邮箱验证六个独立面板分别管理优先级与启停" },
  "/keys": { title: "密钥池", desc: "查看各平台已挂载 Key、实时余额、冷却状态与独立出口代理" },
  "/chat": { title: "调试台", desc: "交互式测试自动链路或指定平台的 Search / Fetch / SERP / Maps / AI / Email / Browse" },
  "/history": { title: "请求历史", desc: "查看最近 200 条调用记录、耗时与降级详情" },
  "/research": { title: "选型调研", desc: "2026-12-14 实测汇总与免费联网搜索 API 对比库" },
  "/proxy": { title: "代理池", desc: "住宅代理供应商池 · 按国家领取已自检的代理 · 流量与 IP 干净度统计" },
  "/guide": { title: "接入与设置", desc: "Skill 一键安装 · MCP 接入（Claude Code / Codex / OpenCode）· REST API" },
};

/* ---------- 工具函数 ---------- */

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return "–";
  return ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : Math.round(ms) + " ms";
}

function fmtTime(ts) {
  if (!ts) return "–";
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return String(ts);
  }
}

function fmtCooldown(until) {
  const sec = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  if (sec <= 0) return "";
  if (sec >= 60) return `${Math.floor(sec / 60)}分${sec % 60}秒`;
  return `${sec}秒`;
}

function toast(kind, msg) {
  const wrap = $("#toasts");
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<span>${kind === "ok" ? "✅" : kind === "error" ? "❌" : "ℹ️"}</span><span>${esc(msg)}</span>`;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function engineById(id) {
  return state.status.find((e) => e.id === id);
}

function logoHtml(e) {
  return `<img class="engine-logo" src="/engine-logos/${encodeURIComponent(e.id)}.png" alt="" onerror="this.style.display='none'">`;
}

/** 汇总某平台全部启用 Key 的总池子余额（忽略已停用 Key，多把同单位自动求和）。 */
function summarizeEngineBalance(e) {
  const enabledKeys = (e.keys || []).filter((k) => k.enabled !== false);
  const withBal = enabledKeys.filter((k) => k.balance && k.balance.label);
  if (!withBal.length) return "";
  if (withBal.length === 1) return withBal[0].balance.label;

  // Group numeric remaining balances by unit (USD / credits / searches / tokens)
  const numeric = withBal.filter((k) => typeof k.balance.remaining === "number" && Number.isFinite(k.balance.remaining));
  if (numeric.length > 0) {
    const unit = numeric[0].balance.unit || "credits";
    const sameUnit = numeric.filter((k) => (k.balance.unit || "credits") === unit);
    const totalRem = sameUnit.reduce((sum, k) => sum + k.balance.remaining, 0);
    const allHaveLimit = sameUnit.every((k) => typeof k.balance.limit === "number" && k.balance.limit > 0);
    const totalLim = allHaveLimit ? sameUnit.reduce((sum, k) => sum + k.balance.limit, 0) : null;
    if (unit === "USD") {
      return totalLim !== null
        ? `池总计剩 $${totalRem.toFixed(2)} / $${totalLim.toFixed(2)}`
        : `池总计剩 $${totalRem.toFixed(2)}`;
    }
    return totalLim !== null
      ? `池总计剩 ${totalRem.toLocaleString()} / ${totalLim.toLocaleString()} ${unit}`
      : `池总计剩 ${totalRem.toLocaleString()} ${unit}`;
  }

  const okCount = withBal.filter((k) => k.balance.ok).length;
  return `${okCount}/${enabledKeys.length} 把 Key 正常`;
}

/* ---------- 主题 ---------- */

function initTheme() {
  const saved = localStorage.getItem("wr_theme") || "dark";
  setTheme(saved, false);
}

function setTheme(theme, persist = true) {
  document.documentElement.dataset.theme = theme;
  $("#theme-btn").textContent = theme === "dark" ? "☀️" : "🌙";
  document.querySelector('meta[name="theme-color"]').setAttribute("content", theme === "dark" ? "#0b0f17" : "#f4f6fb");
  if (persist) localStorage.setItem("wr_theme", theme);
}

/* ---------- API ---------- */

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url, {
    method: opts.method || "GET",
    headers,
    credentials: "same-origin",
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    state.unauthorized = true;
    $("#view").innerHTML = `<div class="card" style="max-width:420px;margin:60px auto;text-align:center"><h3>🔒 需要登录</h3><p class="muted">当前服务已开启 Token 保护。</p><a class="btn btn-primary" href="/login">前往登录</a></div>`;
    throw new Error("unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function refreshAll(silent = false) {
  try {
    const [meta, config, st, hist] = await Promise.all([
      api("/api/meta"),
      api("/api/config"),
      api("/api/status"),
      api("/api/history?limit=200"),
    ]);
    state.meta = meta;
    state.config = config;
    state.status = st.engines || [];
    state.history = hist.entries || [];
    $("#version").textContent = "v" + meta.version;
    $("#configpath").textContent = meta.configPath;
    $("#configpath").title = meta.configPath;
    render();
    if (state.route === "/monitor") loadMonitor(true);
    if (!silent) toast("ok", "状态已刷新");
  } catch (err) {
    if (err.message !== "unauthorized") toast("error", "加载失败：" + err.message);
  }
}

/* ---------- 路由 ---------- */

function parseHash() {
  const h = location.hash.replace(/^#/, "") || "/";
  return PAGE_META[h] ? h : "/";
}

function setRoute(route) {
  state.route = route;
  document.querySelectorAll(".nav-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.route === route);
  });
  const meta = PAGE_META[route] || PAGE_META["/"];
  $("#page-title").textContent = meta.title;
  $("#page-desc").textContent = meta.desc;
  render();
}

function render() {
  if (state.unauthorized || !state.config) return;
  const view = $("#view");
  if (state.route === "/") view.innerHTML = renderOverview();
  else if (state.route === "/monitor") {
    view.innerHTML = renderMonitor();
    const m = state.monitor;
    if (!m.data && !m.loading && !m.error) loadMonitor();
  }
  else if (state.route === "/routing") view.innerHTML = renderRouting();
  else if (state.route === "/keys") view.innerHTML = renderKeys();
  else if (state.route === "/chat") {
    view.innerHTML = renderChat();
    const box = $("#chat-messages");
    if (box) box.scrollTop = box.scrollHeight;
  } else if (state.route === "/history") view.innerHTML = renderHistory();
  else if (state.route === "/research") {
    if (!state.research.data) {
      view.innerHTML = '<div class="card"><p class="muted" style="text-align:center;padding:30px 0">⏳ 正在加载调研数据...</p></div>';
      loadResearchData();
    } else {
      view.innerHTML = renderResearch();
    }
  } else if (state.route === "/proxy") {
    view.innerHTML = renderProxy();
    if (!state.proxy.loaded && !state.proxy.loading) loadProxy();
  } else if (state.route === "/guide") view.innerHTML = renderGuide();
}

/* ---------- 辅助：当前生效链路 ---------- */

function getSearchRows() {
  return state.status
    .filter((e) => (e.supportedCapabilities || e.capabilities || []).includes("search"))
    .sort((a, b) => a.searchPosition - b.searchPosition);
}

function getFetchRows() {
  const order = state.config.fetchOrder || [];
  const idxOf = (id) => {
    const i = order.indexOf(id);
    return i >= 0 ? i : 999;
  };
  return state.status
    .filter((e) => (e.supportedCapabilities || e.capabilities || []).includes("fetch"))
    .sort((a, b) => idxOf(a.id) - idxOf(b.id));
}

function getSerpRows() {
  const order = state.config.serpOrder || [];
  const idxOf = (id) => {
    const i = order.indexOf(id);
    return i >= 0 ? i : 999;
  };
  return state.status
    .filter((e) => (e.supportedCapabilities || e.capabilities || []).includes("serp"))
    .sort((a, b) => idxOf(a.id) - idxOf(b.id));
}

/* ---------- 新链路：Maps / AI 答案 / 邮箱验证 ---------- */

const EXTRA_KINDS = ["maps", "ai", "email", "browse"];
const KIND_NAME = { search: "Search", fetch: "Fetch", serp: "SERP", maps: "Maps", ai: "AI 答案", email: "邮箱验证", browse: "Browse 浏览器" };
const KIND_PILL = { search: "pill-search", fetch: "pill-fetch", serp: "pill-serp", maps: "pill-maps", ai: "pill-ai", email: "pill-email", browse: "pill-browse" };

function kindPill(kind) {
  return `<span class="pill ${KIND_PILL[kind] || "pill-muted"}">${esc(KIND_NAME[kind] || kind)}</span>`;
}

function getExtraRows(kind) {
  const order = state.config[`${kind}Order`] || [];
  const idxOf = (id) => {
    const i = order.indexOf(id);
    return i >= 0 ? i : 999;
  };
  return state.status
    .filter((e) => (e.supportedCapabilities || e.capabilities || []).includes(kind))
    .sort((a, b) => idxOf(a.id) - idxOf(b.id));
}

function rowsFor(kind) {
  if (kind === "search") return getSearchRows();
  if (kind === "fetch") return getFetchRows();
  if (kind === "serp") return getSerpRows();
  return getExtraRows(kind);
}

function capFlag(e, kind, what) {
  return Boolean(e[`${kind}${what}`]);
}

function chainBarHtml() {
  const sChain = getSearchRows().filter((e) => e.searchEligible);
  const fChain = getFetchRows().filter((e) => e.fetchEligible);
  const rChain = getSerpRows().filter((e) => e.serpEligible);
  const renderNodes = (list, kind) =>
    list.length
      ? list
          .map((e, i) => {
            const extra = kind === "fetch" && e.id === "tavily" ? ` (${e.extrasPreview?.extractDepth || "advanced"})` : "";
            return `<span class="chain-node">${logoHtml(e)}<span>${i + 1}. ${esc(e.label)}${esc(extra)}</span></span>`;
          })
          .join('<span class="chain-arrow">→</span>')
      : '<span class="muted">当前无可用引擎，请前往「路由编排」或「密钥池」配置</span>';

  return `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head" style="margin-bottom:10px">
        <div>
          <h2 class="card-title">当前生效链路 <span class="pill pill-muted">${state.config.settings.routingMode === "round-robin" ? "均衡轮询模式" : "严格优先级兜底"}</span></h2>
        </div>
        <a class="btn btn-sm" href="#/routing">调整顺序 →</a>
      </div>
      <div class="chain-box">
        <div class="chain-line"><span class="pill pill-search">Search</span>${renderNodes(sChain, "search")}</div>
        <div class="chain-line"><span class="pill pill-fetch">Fetch</span>${renderNodes(fChain, "fetch")}</div>
        <div class="chain-line"><span class="pill pill-serp">SERP</span>${renderNodes(rChain, "serp")}</div>
        ${EXTRA_KINDS.map((k) => `<div class="chain-line">${kindPill(k)}${renderNodes(getExtraRows(k).filter((e) => capFlag(e, k, "Eligible")), k)}</div>`).join("")}
      </div>
    </div>
  `;
}

/* ---------- 页面 1：概览 ---------- */

function renderOverview() {
  let totalSearch = 0, totalFetch = 0, totalSerp = 0, totalErr = 0, totalKeys = 0, activeKeys = 0;
  for (const e of state.status) {
    totalSearch += e.used?.search || 0;
    totalFetch += e.used?.fetch || 0;
    totalSerp += e.used?.serp || 0;
    totalErr += e.used?.errors || 0;
    totalKeys += e.keyCount || 0;
    activeKeys += e.enabledKeyCount || 0;
  }
  const okHist = state.history.filter((h) => h.ok);
  const avgMs = okHist.length ? Math.round(okHist.reduce((a, b) => a + (b.ms || 0), 0) / okHist.length) : 0;
  const successRate = state.history.length ? Math.round((okHist.length / state.history.length) * 100) : 100;

  const balanceItems = [];
  for (const e of state.status) {
    const sum = summarizeEngineBalance(e);
    if (sum) balanceItems.push(`${e.label}: ${sum}`);
  }

  const featured = ["keenable", "epochal", "octen", "exa", "tavily", "jina", "serper", "apify", "parallel", "firecrawl", "serpapi"];
  const platformCards = state.status
    .filter((e) => e.enabled || e.keyCount > 0 || featured.includes(e.id))
    .map((e) => {
      const bal = summarizeEngineBalance(e) || (e.keyCount === 0 && e.keyless === "ip" ? "免 Key 模式" : "未查询");
      const cooledCount = (e.keys || []).filter((k) => k.cooledUntil > Date.now()).length;
      const calls = (e.used?.search || 0) + (e.used?.fetch || 0) + (e.used?.serp || 0) + (e.used?.maps || 0) + (e.used?.ai || 0) + (e.used?.email || 0) + (e.used?.browse || 0);
      return `
        <div class="route-row" style="justify-content:space-between">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            ${logoHtml(e)}
            <div style="min-width:0">
              <div class="route-name">
                ${esc(e.label)}
                ${e.searchEligible ? '<span class="pill pill-search">Search</span>' : ""}
                ${e.fetchEligible ? '<span class="pill pill-fetch">Fetch</span>' : ""}
                ${e.serpEligible ? '<span class="pill pill-serp">SERP</span>' : ""}
                ${EXTRA_KINDS.filter((k) => capFlag(e, k, "Eligible")).map((k) => kindPill(k)).join("")}
                ${cooledCount > 0 ? `<span class="pill pill-warn">${cooledCount} 把冷却中</span>` : ""}
              </div>
              <div class="route-sub">
                <span>密钥：${e.keyCount > 0 ? `${e.enabledKeyCount}/${e.keyCount} 把` : e.keyless === "ip" ? "免 Key 可用" : "未配置"}</span>
                <span>·</span>
                <span>余额：<strong>${esc(bal)}</strong></span>
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-shrink:0">
            <span class="muted" style="font-size:12px">本月 ${calls} 次</span>
            <button class="btn btn-sm" data-act="goto-keys" data-id="${esc(e.id)}">管理</button>
          </div>
        </div>
      `;
    })
    .join("");

  const recentRows = state.history.slice(0, 10).map((h) => `
    <tr>
      <td>${kindPill(h.kind)}</td>
      <td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(h.input)}">${esc(h.input)}</td>
      <td>${h.ok ? `<span class="pill pill-ok">${esc(h.engine)}</span>` : '<span class="pill pill-err">失败</span>'}</td>
      <td class="mono">${fmtMs(h.ms)}</td>
      <td class="muted" style="font-size:12px">${fmtTime(h.ts)}</td>
    </tr>
  `).join("");

  return `
    <div class="kpi-grid">
      <div class="card">
        <div class="kpi-label">本月成功调用</div>
        <div class="kpi-val">${totalSearch + totalFetch + totalSerp}</div>
        <div class="kpi-meta">Search ${totalSearch} · Fetch ${totalFetch} · SERP ${totalSerp} · 失败 ${totalErr}</div>
      </div>
      <div class="card">
        <div class="kpi-label">近期成功率 / 平均耗时</div>
        <div class="kpi-val">${successRate}% <span style="font-size:15px;font-weight:500;color:var(--text-2)">/ ${avgMs ? fmtMs(avgMs) : "–"}</span></div>
        <div class="kpi-meta">基于最近 ${state.history.length} 条记录</div>
      </div>
      <div class="card">
        <div class="kpi-label">已挂载密钥池</div>
        <div class="kpi-val">${activeKeys} <span style="font-size:14px;font-weight:500;color:var(--text-3)">/ ${totalKeys} 把</span></div>
        <div class="kpi-meta">支持单 Key 独立开关、冷却与代理</div>
      </div>
      <div class="card">
        <div class="kpi-label">最新余额快照</div>
        <div class="kpi-val" style="font-size:16px;line-height:1.45;margin-top:8px">${balanceItems.length ? esc(balanceItems[0]) : "点击右上角刷新"}</div>
        <div class="kpi-meta">${balanceItems.length > 1 ? esc(balanceItems.slice(1).join(" · ")) : "支持 Keenable / Tavily 实时查询"}</div>
      </div>
    </div>

    ${chainBarHtml()}

    <div class="two-col">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">核心平台状态</h2>
            <div class="card-sub">一眼查看各平台已挂 Key 数、余额与参与链路</div>
          </div>
          <a class="btn btn-sm" href="#/keys">全部密钥 →</a>
        </div>
        <div class="route-list">${platformCards}</div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">最近调用</h2>
            <div class="card-sub">实时记录所有 REST / MCP / 调试台请求</div>
          </div>
          <div style="display:flex;gap:6px">
            <a class="btn btn-sm btn-primary" href="#/chat">打开调试台</a>
            <a class="btn btn-sm" href="#/history">全部</a>
          </div>
        </div>
        ${state.history.length ? `<div class="table-wrap"><table><thead><tr><th>类型</th><th>输入</th><th>命中</th><th>耗时</th><th>时间</th></tr></thead><tbody>${recentRows}</tbody></table></div>` : '<p class="muted" style="text-align:center;padding:30px 0">暂无调用记录，去「调试台」试一下吧。</p>'}
      </div>
    </div>
  `;
}

/* ---------- 页面 2：路由编排（Search / Fetch / SERP 独立三面板） ---------- */

function renderRouteRow(e, kind, idx, total) {
  const enabled = capFlag(e, kind, "Enabled");
  const available = capFlag(e, kind, "Available");
  const eligible = capFlag(e, kind, "Eligible");
  const testKey = `${kind}:${e.id}`;
  const tOut = state.testOutputs[testKey];
  const bal = summarizeEngineBalance(e);

  const statusTag = !available
    ? '<span class="pill pill-warn">缺 Key</span>'
    : eligible
      ? '<span class="pill pill-ok">生效</span>'
      : '<span class="pill pill-muted">关闭</span>';

  const tavilyDepthSelect = kind === "fetch" && e.id === "tavily"
    ? `<select class="btn-sm" data-act="tavily-depth" style="padding:2px 6px;font-size:11.5px" title="Tavily Extract 抓取深度">
         <option value="advanced"${(e.extrasPreview?.extractDepth || "advanced") === "advanced" ? " selected" : ""}>advanced</option>
         <option value="basic"${e.extrasPreview?.extractDepth === "basic" ? " selected" : ""}>basic</option>
       </select>`
    : "";

  const testHtml = tOut
    ? `<div class="test-inline">${tOut.loading ? '<span class="muted">⏳ 正在实测中...</span>' : tOut.ok ? `<span style="color:var(--green)">✓ 成功 (${fmtMs(tOut.ms)}) · ${esc(tOut.summary)}</span>${tOut.preview ? `<pre>${esc(tOut.preview)}</pre>` : ""}` : `<span style="color:var(--red)">✗ 失败 (${fmtMs(tOut.ms)})：${esc(tOut.error)}</span>`}</div>`
    : "";

  return `
    <div>
      <div class="route-row ${eligible ? "active-node" : "off"}">
        <span class="rank-num">${idx + 1}</span>
        ${logoHtml(e)}
        <div class="route-info">
          <div class="route-name">
            <span>${esc(e.label)}</span>
            ${statusTag}
            ${tavilyDepthSelect}
            ${kind === "ai" && (e.aiPlatforms || []).length ? `<span class="muted" style="font-size:11.5px">${esc(e.aiPlatforms.join(" / "))}</span>` : ""}
          </div>
          <div class="route-sub">
            <span>${e.keyCount > 0 ? `${e.enabledKeyCount} Key` : e.keyless === "ip" ? "免 Key" : "无 Key"}</span>
            ${bal ? `<span>· ${esc(bal)}</span>` : ""}
          </div>
        </div>
        <div class="route-actions">
          <button class="btn btn-icon" data-act="route-move" data-kind="${kind}" data-id="${esc(e.id)}" data-dir="-1" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
          <button class="btn btn-icon" data-act="route-move" data-kind="${kind}" data-id="${esc(e.id)}" data-dir="1" ${idx === total - 1 ? "disabled" : ""} title="下移">↓</button>
          <button class="btn btn-sm" data-act="route-test" data-kind="${kind}" data-id="${esc(e.id)}" ${!available ? "disabled" : ""}>测</button>
          <label class="switch" title="${enabled ? "关闭此能力" : "开启此能力"}">
            <input type="checkbox" data-act="route-toggle" data-kind="${kind}" data-id="${esc(e.id)}" ${enabled ? "checked" : ""} ${!available && !enabled ? "disabled" : ""}>
            <span class="slider"></span>
          </label>
        </div>
      </div>
      ${testHtml}
    </div>
  `;
}

function renderRouting() {
  const sRows = getSearchRows();
  const fRows = getFetchRows();
  const rRows = getSerpRows();
  const s = state.config.settings;

  return `
    ${chainBarHtml()}

    <div class="card" style="margin-bottom:16px;padding:13px 18px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap">
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <label style="font-weight:600;font-size:13px">调度策略：</label>
          <select id="rt-mode">
            <option value="priority"${s.routingMode !== "round-robin" ? " selected" : ""}>严格优先级（按面板顺序依次兜底 · 推荐）</option>
            <option value="round-robin"${s.routingMode === "round-robin" ? " selected" : ""}>均衡轮询（每次请求轮换不同平台）</option>
          </select>
          <label style="font-size:13px;color:var(--text-2)">默认条数：</label>
          <input id="rt-num" type="number" min="1" max="20" value="${s.defaultNumResults ?? 5}" style="width:64px">
          <label style="font-size:13px;color:var(--text-2)">Search 超时(秒)：</label>
          <input id="rt-to-search" type="number" min="5" max="300" value="${s.searchTimeoutSec ?? 20}" style="width:68px">
          <label style="font-size:13px;color:var(--text-2)">Fetch 超时(秒)：</label>
          <input id="rt-to-fetch" type="number" min="5" max="300" value="${s.fetchTimeoutSec ?? 45}" style="width:68px">
          <label style="font-size:13px;color:var(--text-2)">SERP 超时(秒)：</label>
          <input id="rt-to-serp" type="number" min="5" max="300" value="${s.serpTimeoutSec ?? 90}" style="width:68px">
          <label style="font-size:13px;color:var(--text-2)">Maps 超时(秒)：</label>
          <input id="rt-to-maps" type="number" min="5" max="300" value="${s.mapsTimeoutSec ?? 30}" style="width:68px">
          <label style="font-size:13px;color:var(--text-2)">AI 超时(秒)：</label>
          <input id="rt-to-ai" type="number" min="5" max="300" value="${s.aiTimeoutSec ?? 120}" style="width:68px" title="AI 答案通常 15-60 秒，建议 ≥ 120">
          <label style="font-size:13px;color:var(--text-2)">Email 超时(秒)：</label>
          <input id="rt-to-email" type="number" min="5" max="300" value="${s.emailTimeoutSec ?? 60}" style="width:68px">
          <label style="font-size:13px;color:var(--text-2)">Browse 超时(秒)：</label>
          <input id="rt-to-browse" type="number" min="5" max="300" value="${s.browseTimeoutSec ?? 90}" style="width:68px" title="云浏览器取页，通常 1-10 秒；自带代理的会话模式更慢">
        </div>
        <button class="btn btn-primary btn-sm" data-act="save-routing-settings">保存策略</button>
      </div>
    </div>

    <div class="three-col">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-search">Search</span> AI 搜索面板</h2>
            <div class="card-sub">面向 Agent 综合检索与长摘要</div>
          </div>
        </div>
        <div class="route-list">
          ${sRows.map((e, i) => renderRouteRow(e, "search", i, sRows.length)).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-fetch">Fetch</span> 抓取原文面板</h2>
            <div class="card-sub">按 URL 提取完整正文 Markdown</div>
          </div>
        </div>
        <div class="route-list">
          ${fRows.map((e, i) => renderRouteRow(e, "fetch", i, fRows.length)).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-serp">SERP</span> 引擎排名面板</h2>
            <div class="card-sub">Google 原始自然排名、国家/语言与收录</div>
          </div>
        </div>
        <div class="route-list">
          ${rRows.map((e, i) => renderRouteRow(e, "serp", i, rRows.length)).join("")}
        </div>
      </div>
    </div>

    <div class="three-col" style="margin-top:16px">
      ${renderExtraPanel("maps", "Google Maps 本地商家", "地点名称、地址、坐标、评分、电话、网站；ll 视口或地点文字")}
      ${renderExtraPanel("ai", "AI 答案面板", "ChatGPT / Copilot / Gemini 的真实回答与引用来源（约 15-60 秒）")}
      ${renderExtraPanel("email", "邮箱验证面板", "有效 / 无效 / catch-all / unknown，含一次性邮箱与角色账号识别")}
    </div>

    <div class="three-col" style="margin-top:16px">
      ${renderExtraPanel("browse", "Browse 云浏览器面板", "真浏览器渲染 JS 页面：Markdown / HTML / 正文 / 链接，或托管截图、PDF（Steel 按次计费）")}
    </div>
  `;
}

function renderAiPlatformChips() {
  const list = state.config.aiPlatforms || [];
  if (!list.length) return "";
  return `
    <div class="ai-platforms" style="display:flex;flex-wrap:wrap;gap:8px;margin:2px 0 10px">
      ${list
        .map(
          (p) => `<label class="pill ${p.enabled ? "pill-ok" : "pill-muted"}" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer" title="${esc(p.engines.join(" → ") || "无引擎")}">
            <input type="checkbox" data-act="ai-platform-toggle" data-platform="${esc(p.id)}" ${p.enabled ? "checked" : ""} style="margin:0">
            ${esc(p.id)}
          </label>`,
        )
        .join("")}
    </div>`;
}

function renderExtraPanel(kind, title, sub) {
  const rows = getExtraRows(kind);
  return `
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">${kindPill(kind)} ${esc(title)}</h2>
            <div class="card-sub">${esc(sub)}</div>
          </div>
        </div>
        ${kind === "ai" ? renderAiPlatformChips() : ""}
        <div class="route-list">
          ${rows.length ? rows.map((e, i) => renderRouteRow(e, kind, i, rows.length)).join("") : '<p class="muted">暂无支持此能力的引擎</p>'}
        </div>
      </div>`;
}

/* ---------- 页面 3：密钥池（sub2api / CPA 风格账号表） ---------- */

function renderKeys() {
  const priorityIds = ["keenable", "epochal", "octen", "tavily", "jina", "exa", "serper", "apify", "parallel", "firecrawl", "serpapi"];
  const orderedIds = [...priorityIds, ...state.status.map((e) => e.id).filter((id) => !priorityIds.includes(id))];
  const platforms = orderedIds.map((id) => engineById(id)).filter(Boolean);
  if (!engineById(state.activeKeyPlatform) && platforms.length) {
    state.activeKeyPlatform = platforms[0].id;
  }
  const cur = engineById(state.activeKeyPlatform);

  const tabsHtml = platforms
    .map((p) => {
      const badge = p.keyCount > 0 ? `${p.enabledKeyCount}/${p.keyCount}` : p.keyless === "ip" ? "免Key" : "0";
      return `<button class="tab-btn ${p.id === cur.id ? "active" : ""}" data-act="select-platform" data-id="${esc(p.id)}">${logoHtml(p)}<span>${esc(p.label)}</span><span class="tab-count">${badge}</span></button>`;
    })
    .join("");

  const keys = cur.keys || [];
  const rowsHtml = keys
    .map((k) => {
      const cooled = k.cooledUntil && k.cooledUntil > Date.now();
      const statusHtml = !k.enabled
        ? '<span class="status-dot dot-off"></span>已停用'
        : cooled
          ? `<span class="status-dot dot-warn"></span>冷却中 (${fmtCooldown(k.cooledUntil)}) ${k.cooldownReason ? `· ${esc(k.cooldownReason)}` : ""}`
          : '<span class="status-dot dot-ok"></span>正常';

      const balHtml = state.balanceLoading.has(k.id)
        ? '<span class="muted">查询中...</span>'
        : k.balance
          ? `<div style="font-weight:600;color:${k.balance.ok ? "var(--green)" : "var(--red)"}">${esc(k.balance.label)}</div><div class="muted" style="font-size:11px">更新于 ${fmtTime(k.balance.checkedAt)}</div>`
          : '<span class="muted">未查询</span>';

      const aiq = k.aiQuota;
      const aiqHtml = aiq
        ? `<div class="muted" style="font-size:11px" title="AI 答案额度（按 UTC 日本地计数）">AI 今日 ${aiq.usedToday}/${aiq.dailyLimit ?? "∞"} · ${aiq.cooledUntil ? "已满，" : ""}${fmtTime(aiq.cooledUntil || aiq.resetAt)} 重置</div>`
        : "";

      const proxyHtml = k.proxyUrlMasked
        ? `<span class="mono" title="${esc(k.proxyUrlMasked)}">${esc(k.proxyUrlMasked)}</span>`
        : '<span class="muted">直连</span>';
      const browserProxyHtml = k.browserProxyUrlMasked ? `<div class="muted mono" style="font-size:11px" title="浏览器代理（Steel 会话）">🌐 ${esc(k.browserProxyUrlMasked)}</div>` : "";

      const kt = state.keyTestOutputs[k.id];
      const ktHtml = kt
        ? `<div style="font-size:11.5px;margin-top:4px;color:${kt.loading ? "var(--text-3)" : kt.ok ? "var(--green)" : "var(--red)"}">${kt.loading ? "测试中..." : kt.text}</div>`
        : "";

      return `
        <tr>
          <td>${statusHtml}</td>
          <td>
            <div style="font-weight:600">${esc(k.label)}</div>
            <div class="mono muted">${esc(k.keyMasked)} ${k.baseUrl ? `<span class="pill pill-muted" style="font-size:10.5px;padding:1px 6px;margin-left:4px" title="自定义端点">${esc(k.baseUrl)}</span>` : ""}</div>
            ${ktHtml}
          </td>
          <td>${balHtml}${aiqHtml}</td>
          <td>${proxyHtml}${browserProxyHtml}</td>
          <td>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              ${cur.canCheckBalance ? `<button class="btn btn-sm" data-act="key-balance" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}">查余额</button>` : ""}
              <button class="btn btn-sm" data-act="key-test" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}">测试</button>
              <button class="btn btn-sm" data-act="key-edit" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}">编辑</button>
              ${cooled ? `<button class="btn btn-sm" data-act="key-unfreeze" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}">解除冷却</button>` : ""}
              <label class="switch" title="${k.enabled ? "停用此 Key" : "启用此 Key"}">
                <input type="checkbox" data-act="key-toggle" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}" ${k.enabled ? "checked" : ""}>
                <span class="slider"></span>
              </label>
              <button class="btn btn-sm btn-danger" data-act="key-delete" data-engine="${esc(cur.id)}" data-keyid="${esc(k.id)}">删除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="tabs">${tabsHtml}</div>

    <div class="card">
      <div class="card-head">
        <div style="display:flex;align-items:center;gap:10px">
          ${logoHtml(cur)}
          <div>
            <h2 class="card-title">${esc(cur.label)} 密钥池 <span class="pill pill-muted">共 ${keys.length} 把 · ${cur.enabledKeyCount} 把启用</span></h2>
            <div class="card-sub">${esc(cur.notes || "")} <a href="${esc(cur.signupUrl || cur.homepage)}" target="_blank" rel="noreferrer">获取 Key ↗</a></div>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${cur.canCheckBalance && keys.length ? `<button class="btn btn-sm" data-act="engine-balance" data-engine="${esc(cur.id)}">↻ 查询全部余额</button>` : ""}
          <button class="btn btn-sm" data-act="engine-proxy" data-engine="${esc(cur.id)}">🌐 默认代理${cur.extrasPreview?.proxyUrl ? " (已配)" : ""}</button>
          <button class="btn btn-primary btn-sm" data-act="open-add-key" data-engine="${esc(cur.id)}">+ 添加 / 批量导入 Key</button>
        </div>
      </div>

      ${
        keys.length
          ? `<div class="table-wrap"><table><thead><tr><th>状态</th><th>备注 / 密钥</th><th>余额 / 额度</th><th>出口代理</th><th>操作</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`
          : `<div style="text-align:center;padding:36px 16px;color:var(--text-2)">
               <p style="margin:0 0 10px">${cur.keyless === "ip" ? `当前未添加 ${esc(cur.label)} Key，系统将自动使用免 Key 模式运行。` : `当前尚未添加 ${esc(cur.label)} 的 API Key。`}</p>
               <button class="btn btn-primary btn-sm" data-act="open-add-key" data-engine="${esc(cur.id)}">+ 立即添加 Key</button>
             </div>`
      }
    </div>
  `;
}

/* ---------- 页面 4：Chat 调试台 ---------- */

function renderChat() {
  const c = state.chat;
  const engines = rowsFor(c.mode);
  const isAvail = (e) => capFlag(e, c.mode, "Available");
  const engineOpts = `<option value="auto"${c.provider === "auto" ? " selected" : ""}>✨ 自动链路（按优先级兜底）</option>` +
    engines.map((e) => `<option value="${esc(e.id)}"${c.provider === e.id ? " selected" : ""}>指定：${esc(e.label)}${isAvail(e) ? "" : " (未配Key)"}</option>`).join("");

  const serpControls = c.mode === "serp"
    ? `<select id="chat-gl" title="国家/地区 gl">
         ${[["us","🇺🇸 US"],["gb","🇬🇧 UK"],["de","🇩🇪 DE"],["jp","🇯🇵 JP"],["sg","🇸🇬 SG"],["hk","🇭🇰 HK"],["tw","🇹🇼 TW"],["cn","🇨🇳 CN"]].map(([v,l]) => `<option value="${v}"${c.gl === v ? " selected" : ""}>${l}</option>`).join("")}
       </select>
       <select id="chat-hl" title="语言 hl">
         ${[["en","EN"],["zh-cn","简体中文"],["zh-tw","繁體中文"],["ja","日本語"],["de","DE"]].map(([v,l]) => `<option value="${v}"${c.hl === v ? " selected" : ""}>${l}</option>`).join("")}
       </select>
       <select id="chat-num" title="目标条数（>10 自动翻页拼接）">
         ${[10, 20, 30, 50, 100].map((n) => `<option value="${n}"${(c.num || 10) === n ? " selected" : ""}>${n} 条${n === 10 ? " (默认)" : " (自动翻页)"}</option>`).join("")}
       </select>`
    : c.mode === "maps"
      ? `<input id="chat-location" type="text" placeholder="地点：San Jose, CA 或 @37.33,-121.88,13z" value="${esc(c.location || "")}" style="width:250px">`
      : c.mode === "ai"
        ? `<select id="chat-platform" title="AI 平台">
             ${(state.config.aiPlatforms || []).map((p) => `<option value="${esc(p.id)}"${c.platform === p.id ? " selected" : ""}${p.enabled ? "" : " disabled"}>${esc(p.id)}${p.enabled ? "" : " (已关闭)"}</option>`).join("")}
           </select>`
        : c.mode === "browse"
          ? `<select id="chat-format" title="返回格式">
               ${["markdown", "readability", "html", "cleaned_html", "links", "screenshot", "pdf"].map((f) => `<option value="${f}"${(c.format || "markdown") === f ? " selected" : ""}>${f}</option>`).join("")}
             </select>`
          : "";

  const msgsHtml = c.messages.length
    ? c.messages
        .map((m) => {
          if (m.role === "user") {
            const modeLabel =
              m.mode === "search"
                ? "🔍 Search"
                : m.mode === "fetch"
                  ? "📄 Fetch"
                  : m.mode === "maps"
                    ? `📍 Maps${m.location ? ` (${m.location})` : ""}`
                    : m.mode === "ai"
                      ? `🤖 AI (${m.platform || "chatgpt"})`
                      : m.mode === "email"
                        ? "✉️ Email"
                        : m.mode === "browse"
                          ? `🌐 Browse (${m.format || "markdown"})`
                          : `📈 SERP (${m.gl || "us"}/${m.hl || "en"} · ${m.num || 10}条)`;
            return `
              <div class="msg-user">
                <div class="msg-user-meta">
                  <span>${modeLabel}</span>
                  <span>·</span>
                  <span>${m.provider === "auto" ? "自动链路" : "指定 " + esc(m.provider)}</span>
                  <span>·</span>
                  <span>${fmtTime(m.ts)}</span>
                </div>
                <div style="word-break:break-word">${esc(m.input)}</div>
              </div>
            `;
          }
          const failChips = (m.attempts || [])
            .filter((a) => !a.ok)
            .map((a) => `<span class="pill pill-warn" title="${esc(a.error || "")}">降级跳过 ${esc(a.engine)}</span>`)
            .join("");
          let body = "";
          if (!m.ok) {
            body = `<div style="color:var(--red);font-weight:500">请求失败：${esc(m.error)}</div>`;
          } else if (m.mode === "maps") {
            body = `<div class="search-results">${(m.places || [])
              .map(
                (p) => `
                  <div class="sr-item">
                    <div class="sr-top"><div style="min-width:0;flex:1">
                      <span class="sr-title"><span class="pill pill-maps" style="margin-right:6px">#${p.position}</span>${esc(p.title)}${p.category ? ` <span class="muted">· ${esc(p.category)}</span>` : ""}</span>
                      <span class="sr-url">${esc(p.address || "")}</span>
                    </div></div>
                    <div class="sr-snippet">${[
                      p.rating !== undefined ? `★ ${p.rating}${p.reviews !== undefined ? ` (${Number(p.reviews).toLocaleString()})` : ""}` : "",
                      p.phone ? esc(p.phone) : "",
                      p.website ? `<a href="${esc(p.website)}" target="_blank" rel="noreferrer">${esc(p.website)}</a>` : "",
                      p.openState ? esc(p.openState) : typeof p.openNow === "boolean" ? (p.openNow ? "营业中" : "已打烊") : "",
                      p.lat !== undefined ? `${p.lat.toFixed(5)},${p.lng.toFixed(5)}` : "",
                    ].filter(Boolean).join(" · ")}</div>
                  </div>`,
              )
              .join("") || '<p class="muted">没有找到地点</p>'}</div>`;
          } else if (m.mode === "ai") {
            body = `
              <pre class="fetch-md expanded" style="white-space:pre-wrap">${esc(m.answerMarkdown || "")}</pre>
              ${(m.citations || []).length ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:4px">${m.citations.map((ct, i) => `<div><strong>[${i + 1}]</strong> <a href="${esc(ct.url)}" target="_blank" rel="noreferrer">${esc(ct.title || ct.url)}</a> <span class="muted">${esc(ct.domain || "")}</span></div>`).join("")}</div>` : '<p class="muted">未引用来源</p>'}`;
          } else if (m.mode === "email") {
            const r = m.emailResult || {};
            const cls = r.status === "valid" ? "pill-ok" : r.status === "invalid" ? "pill-err" : "pill-warn";
            body = `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
                <span class="pill ${cls}">${esc(r.status || "")}</span>
                ${r.score != null ? `<span class="pill pill-muted">score ${esc(r.score)}</span>` : ""}
                ${r.provider ? `<span class="pill pill-muted">${esc(r.provider)}</span>` : ""}
                ${r.disposable ? '<span class="pill pill-warn">一次性邮箱</span>' : ""}
                ${r.roleAccount ? '<span class="pill pill-muted">角色账号</span>' : ""}
                ${r.catchAll ? '<span class="pill pill-warn">catch-all</span>' : ""}
                ${r.mxFound === false ? '<span class="pill pill-err">无 MX</span>' : ""}
              </div>
              ${r.reason ? `<div class="sr-snippet" style="margin-top:6px">${esc(r.reason)}${r.didYouMean ? ` · 你是不是想输入 ${esc(r.didYouMean)}？` : ""}</div>` : ""}`;
          } else if (m.mode === "browse") {
            const b = m.browse || {};
            const raw = b.content || "";
            body = `
              <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px">
                <span class="pill ${b.statusCode && b.statusCode < 400 ? "pill-ok" : "pill-warn"}">HTTP ${esc(b.statusCode ?? "?")}</span>
                ${b.title ? `<strong>${esc(b.title)}</strong>` : ""}
                ${b.finalUrl ? `<a class="sr-url" href="${esc(b.finalUrl)}" target="_blank" rel="noreferrer">${esc(b.finalUrl)}</a>` : ""}
                ${b.blocked ? `<span class="pill pill-err">被拦截：${esc(b.blockedReason || "")}</span>` : ""}
                ${b.truncated ? `<span class="pill pill-warn">已截断 ${Number(b.contentChars).toLocaleString()}/${Number(b.totalChars).toLocaleString()}</span>` : ""}
                ${b.mode === "session" ? '<span class="pill pill-muted">会话模式</span>' : ""}
                ${b.costUsd != null ? `<span class="pill pill-muted">$${esc(b.costUsd)}</span>` : b.estimatedCostUsd != null ? `<span class="pill pill-muted" title="本地估算（Launch 费率）">≈$${esc(b.estimatedCostUsd)}</span>` : ""}
              </div>
              ${b.screenshotUrl ? `<div style="margin-bottom:8px"><a href="${esc(b.screenshotUrl)}" target="_blank" rel="noreferrer">🖼️ 截图</a><br><img src="${esc(b.screenshotUrl)}" alt="screenshot" style="max-width:100%;max-height:320px;border:1px solid var(--border);border-radius:6px;margin-top:4px"></div>` : ""}
              ${b.pdfUrl ? `<div style="margin-bottom:8px"><a href="${esc(b.pdfUrl)}" target="_blank" rel="noreferrer">📑 PDF</a></div>` : ""}
              ${(b.warnings || []).map((w) => `<div class="sr-snippet" style="color:var(--amber, #f59e0b)">${esc(w)}</div>`).join("")}
              ${raw ? `<div style="display:flex;justify-content:space-between;align-items:center;margin:8px 0">
                <span class="muted" style="font-size:12px">共 ${raw.length.toLocaleString()} 字符 · ${esc(b.linksCount ?? 0)} 个链接</span>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-act="chat-toggle-expand" data-mid="${esc(m.id)}">${m.expanded ? "收起" : "展开全文"}</button>
                  <button class="btn btn-sm" data-act="chat-copy-md" data-mid="${esc(m.id)}">复制内容</button>
                </div>
              </div>
              <pre class="fetch-md ${m.expanded ? "expanded" : ""}">${esc(raw)}</pre>` : ""}`;
          } else if (m.mode === "search" || m.mode === "serp") {
            const items = m.mode === "serp" ? m.organic || [] : m.items || [];
            body = `<div class="search-results">${items
              .map(
                (it, idx) => `
                  <div class="sr-item">
                    <div class="sr-top">
                      <div style="min-width:0;flex:1">
                        <a class="sr-title" href="${esc(it.url)}" target="_blank" rel="noreferrer">${m.mode === "serp" ? `<span class="pill pill-serp" style="margin-right:6px">#${it.position ?? idx + 1}</span>` : `${idx + 1}. `}${esc(it.title)}</a>
                        <span class="sr-url">${esc(it.url)}</span>
                      </div>
                      <button class="btn btn-sm" data-act="chat-fetch-url" data-url="${esc(it.url)}">📄 抓取全文</button>
                    </div>
                    ${it.snippet ? `<div class="sr-snippet">${esc(it.snippet)}</div>` : ""}
                  </div>
                `,
              )
              .join("")}</div>`;
          } else {
            const raw = m.rawMarkdown || m.markdown || "";
            body = `
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                <span class="muted" style="font-size:12px">共 ${raw.length.toLocaleString()} 字符</span>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-act="chat-toggle-expand" data-mid="${esc(m.id)}">${m.expanded ? "收起" : "展开全文"}</button>
                  <button class="btn btn-sm" data-act="chat-copy-md" data-mid="${esc(m.id)}">复制 Markdown</button>
                </div>
              </div>
              <pre class="fetch-md ${m.expanded ? "expanded" : ""}">${esc(raw)}</pre>
            `;
          }
          const countPill =
            m.ok && m.mode === "search"
              ? `<span class="pill pill-muted">${(m.items || []).length} 条结果</span>`
              : m.ok && m.mode === "serp"
                ? `<span class="pill pill-muted">${(m.organic || []).length} 条排名${m.pagesFetched > 1 ? ` · 翻 ${m.pagesFetched} 页` : ""}${m.totalResults ? ` · 总收录约 ${Number(m.totalResults).toLocaleString()}` : ""}</span>`
                : m.ok && m.mode === "maps"
                  ? `<span class="pill pill-muted">${(m.places || []).length} 个地点</span>`
                  : m.ok && m.mode === "ai"
                    ? `<span class="pill pill-muted">${esc(m.platform)}${m.model ? ` · ${esc(m.model)}` : ""} · ${(m.citations || []).length} 个来源</span>`
                    : "";
          return `
            <div class="msg-bot">
              <div class="msg-bot-head">
                <div class="msg-meta-chips">
                  ${m.ok ? `<span class="pill pill-ok">命中 ${esc(m.engine)}</span>` : '<span class="pill pill-err">全部失败</span>'}
                  <span class="pill pill-muted">${fmtMs(m.ms)}</span>
                  ${countPill}
                  ${failChips}
                </div>
                <span class="muted" style="font-size:11.5px">${fmtTime(m.ts)}</span>
              </div>
              ${body}
            </div>
          `;
        })
        .join("")
    : `
      <div class="chat-empty">
        <h3>交互式 Search / Fetch / SERP 调试台</h3>
        <p>支持自动优先级兜底或手动指定任意引擎。搜出来的结果点「抓取全文」可直接一键转 Fetch。</p>
        <div class="quick-chips">
          <button class="quick-chip" data-act="chat-quick" data-mode="search" data-val="Python 3.13 release notes">🔍 Search：Python 3.13</button>
          <button class="quick-chip" data-act="chat-quick" data-mode="serp" data-val="best cloudflare workers alternatives">📈 SERP：Google 排名测试</button>
          <button class="quick-chip" data-act="chat-quick" data-mode="fetch" data-val="https://example.com">📄 Fetch：https://example.com</button>
          <button class="quick-chip" data-act="chat-quick" data-mode="maps" data-val="coffee shops in San Jose, CA">📍 Maps：San Jose 咖啡店</button>
          <button class="quick-chip" data-act="chat-quick" data-mode="email" data-val="support@github.com">✉️ Email：邮箱验证</button>
          <button class="quick-chip" data-act="chat-quick" data-mode="browse" data-val="https://example.com">🌐 Browse：云浏览器取页</button>
        </div>
      </div>
    `;

  const placeholder =
    c.mode === "search"
      ? "输入 AI 搜索问题，例如：Debian 13 release notes..."
      : c.mode === "serp"
        ? "输入 SEO 关键词或 site:domain.com 查 Google 原始排名..."
        : c.mode === "maps"
          ? "输入要找的地点/商家，例如：coffee shops 或 dentist in Austin, TX"
          : c.mode === "ai"
            ? "输入要问 AI 助手的问题（每次约 15-60 秒，消耗 credits）..."
            : c.mode === "email"
              ? "输入邮箱，多个用逗号或空格分隔（最多 25 个）"
              : c.mode === "browse"
                ? "输入网址，用云浏览器渲染（JS 页面），例如：https://example.com（每次计费）"
              : "输入要抓取全文的网址，例如：https://docs.keenable.ai/api-reference/fetch-post";

  return `
    <div class="chat-wrap">
      <div class="chat-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="seg-group">
            <button class="seg-btn ${c.mode === "search" ? "active" : ""}" data-act="chat-mode" data-mode="search">🔍 Search</button>
            <button class="seg-btn ${c.mode === "fetch" ? "active" : ""}" data-act="chat-mode" data-mode="fetch">📄 Fetch</button>
            <button class="seg-btn ${c.mode === "serp" ? "active" : ""}" data-act="chat-mode" data-mode="serp">📈 SERP</button>
            <button class="seg-btn ${c.mode === "maps" ? "active" : ""}" data-act="chat-mode" data-mode="maps">📍 Maps</button>
            <button class="seg-btn ${c.mode === "ai" ? "active" : ""}" data-act="chat-mode" data-mode="ai">🤖 AI</button>
            <button class="seg-btn ${c.mode === "email" ? "active" : ""}" data-act="chat-mode" data-mode="email">✉️ Email</button>
            <button class="seg-btn ${c.mode === "browse" ? "active" : ""}" data-act="chat-mode" data-mode="browse">🌐 Browse</button>
          </div>
          <select id="chat-provider">${engineOpts}</select>
          ${serpControls}
        </div>
        <button class="btn btn-sm btn-ghost" data-act="chat-clear">清空对话</button>
      </div>

      <div class="chat-messages" id="chat-messages">
        ${msgsHtml}
        ${c.loading ? '<div class="msg-bot"><span class="muted">⏳ 正在调度上游引擎请求中...</span></div>' : ""}
      </div>

      <form class="chat-input-bar" id="chat-form">
        <input id="chat-input" type="text" autocomplete="off" placeholder="${placeholder}" ${c.loading ? "disabled" : ""}>
        <button class="btn btn-primary" type="submit" ${c.loading ? "disabled" : ""}>${c.loading ? "执行中..." : "发送 ↵"}</button>
      </form>
    </div>
  `;
}

/* ---------- 页面 5：请求历史 ---------- */

function renderHistory() {
  const f = state.histFilter;
  const q = f.q.trim().toLowerCase();
  const list = state.history.filter((h) => {
    if (f.kind !== "all" && h.kind !== f.kind) return false;
    if (f.engine && h.engine !== f.engine) return false;
    if (q && !(h.input || "").toLowerCase().includes(q) && !(h.engine || "").toLowerCase().includes(q)) return false;
    return true;
  });

  const engineOpts = `<option value="">全部平台</option>` + state.status.map((e) => `<option value="${esc(e.id)}"${f.engine === e.id ? " selected" : ""}>${esc(e.label)}</option>`).join("");

  const itemsHtml = list
    .map((h) => {
      const open = state.historyOpen.has(h.ts);
      const attemptsHtml = (h.attempts || [])
        .map((a) => `<span class="pill ${a.ok ? "pill-ok" : "pill-err"}" title="${esc(a.error || "")}">${esc(a.engine)} (${fmtMs(a.ms)})${a.ok ? " ✓" : " ✗"}</span>`)
        .join(" ");
      let detail = "";
      if (open) {
        const bm = h.result?.browse;
        const browseMeta = bm
          ? `<div style="margin-top:8px">HTTP ${esc(bm.statusCode ?? "?")} · ${esc(bm.title || "")} · <a href="${esc(bm.finalUrl || "")}" target="_blank" rel="noreferrer">${esc(bm.finalUrl || "")}</a> · ${esc(bm.format)}${bm.truncated ? ` · 截断 ${esc(bm.contentChars)}/${esc(bm.totalChars)}` : ""}${bm.blocked ? ` · <span style="color:var(--red)">被拦截 ${esc(bm.blockedReason || "")}</span>` : ""}${bm.screenshotUrl ? ` · <a href="${esc(bm.screenshotUrl)}" target="_blank" rel="noreferrer">截图</a>` : ""}${bm.pdfUrl ? ` · <a href="${esc(bm.pdfUrl)}" target="_blank" rel="noreferrer">PDF</a>` : ""}${bm.costUsd != null ? ` · $${esc(bm.costUsd)}` : bm.estimatedCostUsd != null ? ` · ≈$${esc(bm.estimatedCostUsd)}` : ""}</div>`
          : "";
        const preview = browseMeta + (h.result?.markdown
          ? `<pre class="fetch-md" style="max-height:240px;margin-top:8px">${esc(h.result.markdown.slice(0, 3000))}</pre>`
          : (h.result?.items || h.result?.organic)?.length
            ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">${(h.result.items || h.result.organic).map((it, i) => `<div>${h.kind === "serp" ? `<strong>#${it.position ?? i + 1}</strong> ` : ""}<a href="${esc(it.url)}" target="_blank" rel="noreferrer">${esc(it.title)}</a> <span class="muted">(${esc(it.url)})</span></div>`).join("")}</div>`
            : h.result?.places?.length
              ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">${h.result.places.map((p) => `<div><strong>#${p.position}</strong> ${esc(p.title)} <span class="muted">${esc(p.address || "")}${p.rating !== undefined ? ` · ★${esc(p.rating)}` : ""}</span></div>`).join("")}</div>`
              : h.result?.answer
                ? `<pre class="fetch-md" style="max-height:240px;margin-top:8px;white-space:pre-wrap">${esc(h.result.answer)}</pre>${(h.result.citations || []).map((ct, i) => `<div>[${i + 1}] <a href="${esc(ct.url)}" target="_blank" rel="noreferrer">${esc(ct.title || ct.url)}</a></div>`).join("")}`
                : h.result?.email
                  ? `<div style="margin-top:8px">${esc(h.result.email.email)}: <strong>${esc(h.result.email.status)}</strong>${h.result.email.score != null ? ` · score ${esc(h.result.email.score)}` : ""}${h.result.email.reason ? ` · ${esc(h.result.email.reason)}` : ""}</div>`
                  : "");
        detail = `
          <div class="hist-body">
            <div><strong>执行链路：</strong> ${attemptsHtml || '<span class="muted">无</span>'}</div>
            ${h.error ? `<div style="color:var(--red);margin-top:6px"><strong>错误：</strong>${esc(h.error)}</div>` : ""}
            ${preview}
          </div>
        `;
      }
      return `
        <div class="hist-item">
          <div class="hist-head" data-act="hist-toggle" data-ts="${esc(h.ts)}">
            ${kindPill(h.kind)}
            <span class="hist-input" title="${esc(h.input)}">${esc(h.input)}</span>
            ${h.ok ? `<span class="pill pill-ok">${esc(h.engine)}</span>` : '<span class="pill pill-err">失败</span>'}
            <span class="mono muted">${fmtMs(h.ms)}</span>
            <span class="muted" style="font-size:12px">${fmtTime(h.ts)}</span>
          </div>
          ${detail}
        </div>
      `;
    })
    .join("");

  return `
    <div class="card">
      <div class="filter-bar">
        <div class="seg-group">
          <button class="seg-btn ${f.kind === "all" ? "active" : ""}" data-act="hist-kind" data-kind="all">全部</button>
          <button class="seg-btn ${f.kind === "search" ? "active" : ""}" data-act="hist-kind" data-kind="search">Search</button>
          <button class="seg-btn ${f.kind === "fetch" ? "active" : ""}" data-act="hist-kind" data-kind="fetch">Fetch</button>
          <button class="seg-btn ${f.kind === "serp" ? "active" : ""}" data-act="hist-kind" data-kind="serp">SERP</button>
          <button class="seg-btn ${f.kind === "maps" ? "active" : ""}" data-act="hist-kind" data-kind="maps">Maps</button>
          <button class="seg-btn ${f.kind === "ai" ? "active" : ""}" data-act="hist-kind" data-kind="ai">AI</button>
          <button class="seg-btn ${f.kind === "email" ? "active" : ""}" data-act="hist-kind" data-kind="email">Email</button>
          <button class="seg-btn ${f.kind === "browse" ? "active" : ""}" data-act="hist-kind" data-kind="browse">Browse</button>
        </div>
        <select id="hist-engine">${engineOpts}</select>
        <input id="hist-q" type="text" placeholder="搜索关键词或 URL..." value="${esc(f.q)}" style="flex:1;min-width:180px">
        <button class="btn btn-sm btn-danger" data-act="hist-clear">清空历史</button>
      </div>
      ${list.length ? itemsHtml : '<p class="muted" style="text-align:center;padding:32px 0">没有匹配的调用记录。</p>'}
    </div>
  `;
}

/* ---------- 页面 6：选型调研 ---------- */

async function loadResearchData() {
  try {
    const res = await fetch("/research-data.json", { credentials: "same-origin" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.research.data = await res.json();
    if (state.route === "/research") render();
  } catch (err) {
    toast("error", "加载调研数据失败：" + err.message);
  }
}

function renderResearch() {
  const d = state.research.data;
  const r = state.research;
  const s = d.summary20261214;
  const ex = d.excel20261209;

  const subTabs = [
    ["summary", "🎯 2026-12-14 实测汇总"],
    ["recommended", `🏆 免费推荐榜 (${ex.recommended.length})`],
    ["excluded", `🚫 剔除清单 (${ex.excluded.length})`],
    ["unverified", `❓ 社区未核实 (${ex.unverified.length})`],
    ["sources", `📚 评测说明与来源 (${ex.sources.length})`],
  ]
    .map(([id, label]) => `<button class="tab-btn ${r.tab === id ? "active" : ""}" data-act="research-tab" data-tab="${id}">${label}</button>`)
    .join("");

  let body = "";
  if (r.tab === "summary") {
    const recCards = s.recommendations
      .map(
        (it) => `
          <div class="rec-card">
            <div><span class="pill pill-${esc(it.badge)}">${esc(it.category)}</span></div>
            <div class="rec-plan">${esc(it.plan)}</div>
          </div>
        `,
      )
      .join("");

    const searchRows = s.searchBench.rows
      .map(
        (x) => `<tr><td><strong>${esc(x.platform)}</strong></td><td class="mono">${esc(x.latency)}</td><td><span class="stars">${esc(x.quality)}</span></td><td>${esc(x.freeTier)}</td></tr>`,
      )
      .join("");

    const fetchRows = s.fetchBench.rows
      .map(
        (x) => `<tr><td><strong>${esc(x.platform)}</strong></td><td><strong>${esc(x.quality)}</strong></td><td>${esc(x.freeTier)}</td><td><span class="pill pill-ok">${esc(x.overall)}</span></td></tr>`,
      )
      .join("");

    const serpRows = s.serpBench.rows
      .map(
        (x) => `<tr><td><strong>${esc(x.platform)}</strong></td><td class="mono">${esc(x.latency)}</td><td>${esc(x.fields)}</td><td>${esc(x.freeTier)}</td></tr>`,
      )
      .join("");

    const fmtRows = s.formatCleanliness
      .map(
        (x) => `<tr><td><span class="stars">${esc(x.stars)}</span></td><td><strong>${esc(x.platforms)}</strong></td><td>${esc(x.desc)}</td></tr>`,
      )
      .join("");

    body = `
      <div class="notice-bar">⚠️ ${esc(s.disclaimer)}</div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <div>
            <h2 class="card-title">一、推荐组合（${esc(d.updatedAt)}）</h2>
            <div class="card-sub">按 Search / Fetch / SERP 场景拆分的实测优选方案</div>
          </div>
          <a class="btn btn-sm btn-primary" href="#/routing">去路由编排 →</a>
        </div>
        <div class="rec-grid">${recCards}</div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-search">二、Search</span> 搜索横评</h2>
            <div class="card-sub">测试样本：${esc(s.searchBench.scope)}</div>
          </div>
        </div>
        <div class="table-wrap"><table><thead><tr><th>平台</th><th>延迟</th><th>质量</th><th>免费额度</th></tr></thead><tbody>${searchRows}</tbody></table></div>
        <ul class="note-list">${s.searchBench.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-fetch">三、Fetch</span> 难页抓取横评</h2>
            <div class="card-sub">测试样本：${esc(s.fetchBench.scope)}</div>
          </div>
        </div>
        <div class="table-wrap"><table><thead><tr><th>平台</th><th>质量分</th><th>免费额度</th><th>综合分</th></tr></thead><tbody>${fetchRows}</tbody></table></div>
        <ul class="note-list">${s.fetchBench.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div class="card-head">
          <div>
            <h2 class="card-title"><span class="pill pill-serp">四、SERP</span> 排名接口横评</h2>
            <div class="card-sub">实时体检 vs 慢速深度 SEO 分析</div>
          </div>
        </div>
        <div class="table-wrap"><table><thead><tr><th>平台</th><th>延迟</th><th>返回字段</th><th>免费额度</th></tr></thead><tbody>${serpRows}</tbody></table></div>
        <ul class="note-list">${s.serpBench.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">五、返回格式规整度</h2>
            <div class="card-sub">面向程序解析与 LLM 消费的干净程度</div>
          </div>
        </div>
        <div class="table-wrap"><table><thead><tr><th>星级</th><th>平台</th><th>特点与注意点</th></tr></thead><tbody>${fmtRows}</tbody></table></div>
      </div>
    `;
  } else if (r.tab === "recommended") {
    const q = r.q.trim().toLowerCase();
    const list = ex.recommended.filter((row) => {
      if (r.filter === "no-card" && (row["要绑卡?"] || "").includes("要")) return false;
      if (r.filter === "monthly" && !(row["是否滚动/重置"] || "").includes("月")) return false;
      if (q) {
        const hay = Object.values(row).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const rowsHtml = list
      .map((row) => {
        const key = row["推荐排名"] + ":" + row["平台"];
        const open = r.openRows.has(key);
        const url = row["官网"];
        return `
          <tr class="row-click" data-act="research-toggle-row" data-rkey="${esc(key)}">
            <td><span class="rank-num">${esc(row["推荐排名"])}</span></td>
            <td>
              <strong>${esc(row["平台"])}</strong>
              ${url ? ` <a href="${esc(url)}" target="_blank" rel="noreferrer" onclick="event.stopPropagation()" style="font-size:11.5px">官网↗</a>` : ""}
              <div class="muted" style="font-size:12px;margin-top:2px">${esc(row["适用场景"])}</div>
            </td>
            <td class="mono">${esc(row["中文质量(1-10)"])} / ${esc(row["英文质量(1-10)"])}</td>
            <td>
              <div><strong>${esc(row["约合每月次数"])}</strong></div>
              <div class="muted" style="font-size:11.5px">${esc(row["是否滚动/重置"])}</div>
            </td>
            <td>${esc(row["要绑卡?"])}</td>
            <td>${esc(row["超额后价格"] || "–")}</td>
            <td style="font-size:12.5px;color:var(--text-2);max-width:260px">${esc(row["点评"])}</td>
          </tr>
          ${
            open
              ? `<tr class="detail-row"><td colspan="7">
                   <div class="detail-grid">
                     <div><strong>免费额度原文：</strong>${esc(row["免费额度（官网原话换算）"])}</div>
                     <div><strong>注册门槛：</strong>${esc(row["注册门槛"])}</div>
                     <div><strong>免费档限速：</strong>${esc(row["免费档限速"])}</div>
                     <div><strong>返回内容 / 擅长：</strong>${esc(row["返回内容"])} · ${esc(row["擅长"])}</div>
                     <div><strong>核实情况：</strong>${esc(row["核实情况"])}</div>
                     <div><strong>评分依据｜置信度：</strong>${esc(row["评分依据｜置信度"])}</div>
                   </div>
                 </td></tr>`
              : ""
          }
        `;
      })
      .join("");

    body = `
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">免费联网搜索 API 推荐榜（${esc(d.excelDate)} 官网核实）</h2>
            <div class="card-sub">点击任意一行可展开查看免费额度原文、限速、核实状态与评分依据</div>
          </div>
        </div>
        <div class="filter-bar">
          <div class="seg-group">
            <button class="seg-btn ${r.filter === "all" ? "active" : ""}" data-act="research-filter" data-filter="all">全部 (${ex.recommended.length})</button>
            <button class="seg-btn ${r.filter === "no-card" ? "active" : ""}" data-act="research-filter" data-filter="no-card">不需绑卡</button>
            <button class="seg-btn ${r.filter === "monthly" ? "active" : ""}" data-act="research-filter" data-filter="monthly">按月重置</button>
          </div>
          <input id="research-q" type="text" placeholder="搜索平台、场景、点评..." value="${esc(r.q)}" style="flex:1;min-width:200px">
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>#</th><th>平台与适用场景</th><th>中/英分</th><th>约合月额度</th><th>绑卡</th><th>超额价格</th><th>点评</th></tr></thead>
            <tbody>${rowsHtml || '<tr><td colspan="7" class="muted" style="text-align:center;padding:24px">无匹配平台</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  } else if (r.tab === "excluded") {
    const keys = ex.excluded.length ? Object.keys(ex.excluded[0]) : [];
    const rowsHtml = ex.excluded
      .map(
        (row) => `<tr>${keys
          .map((k) => {
            const v = row[k] || "";
            if (/^https?:\/\//.test(v)) return `<td><a href="${esc(v)}" target="_blank" rel="noreferrer">${esc(v)}</a></td>`;
            return `<td>${k === keys[0] ? `<strong>${esc(v)}</strong>` : esc(v)}</td>`;
          })
          .join("")}</tr>`,
      )
      .join("");
    body = `
      <div class="card">
        <div class="card-head">
          <div><h2 class="card-title">剔除清单（${ex.excluded.length} 家）</h2><div class="card-sub">额度过少、一次性、无免费档、偏贵或即将下线的平台</div></div>
        </div>
        <div class="table-wrap"><table><thead><tr>${keys.map((k) => `<th>${esc(k)}</th>`).join("")}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
      </div>
    `;
  } else if (r.tab === "unverified") {
    const keys = ex.unverified.length ? Object.keys(ex.unverified[0]) : [];
    const rowsHtml = ex.unverified
      .map((row) => `<tr>${keys.map((k, idx) => `<td>${idx === 0 ? `<strong>${esc(row[k])}</strong>` : esc(row[k])}</td>`).join("")}</tr>`)
      .join("");
    body = `
      <div class="card">
        <div class="card-head">
          <div><h2 class="card-title">社区说法未核实（${ex.unverified.length} 家）</h2><div class="card-sub">来自社区帖子提及，官网尚未核实，仅供参考</div></div>
        </div>
        <div class="table-wrap"><table><thead><tr>${keys.map((k) => `<th>${esc(k)}</th>`).join("")}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
      </div>
    `;
  } else {
    const srcRows = ex.sources
      .map((row) => {
        const link = row["链接"] || "";
        return `<tr><td><strong>${esc(row["来源"])}</strong></td><td>${esc(row["语言"])}</td><td>${/^https?:\/\//.test(link) ? `<a href="${esc(link)}" target="_blank" rel="noreferrer">${esc(link)}</a>` : esc(link)}</td></tr>`;
      })
      .join("");
    body = `
      <div class="stack">
        <div class="card">
          <div class="card-head"><div><h2 class="card-title">调研口径与说明（${esc(d.excelDate)}）</h2></div></div>
          <ul class="note-list" style="margin-top:0">${ex.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
        </div>
        <div class="card">
          <div class="card-head"><div><h2 class="card-title">质量分第三方基准来源（${ex.sources.length} 份）</h2></div></div>
          <div class="table-wrap"><table><thead><tr><th>来源</th><th>语言</th><th>链接</th></tr></thead><tbody>${srcRows}</tbody></table></div>
        </div>
      </div>
    `;
  }

  return `<div class="tabs">${subTabs}</div>${body}`;
}

/* ---------- 页面 7：接入与设置 ---------- */

/* ---------- 监控（简化版：KPI + 趋势 + 引擎健康 + 最近错误） ---------- */

const MON_RANGES = [["24h", "24 小时"], ["7d", "7 天"], ["30d", "30 天"]];
const KIND_LABEL = { search: "Search 搜索", fetch: "Fetch 抓取", serp: "SERP 排名", maps: "Maps 地图", ai: "AI 答案", email: "邮箱验证", browse: "Browse 浏览器" };

async function loadMonitor(silent = true) {
  const m = state.monitor;
  if (m.loading) return;
  m.loading = true;
  try {
    m.data = await api(`/api/monitor?range=${m.range}&tz=${new Date().getTimezoneOffset()}`);
    m.error = "";
  } catch (err) {
    if (err.message !== "unauthorized") m.error = err.message;
  } finally {
    m.loading = false;
    if (state.route === "/monitor") render();
    if (!silent && !m.error) toast("ok", "监控数据已刷新");
  }
}

function monHealth(c) {
  if (!c || !c.n) return { dot: "dot-off", label: "无流量", pill: "pill-muted" };
  if (c.successRate >= 95) return { dot: "dot-ok", label: "正常", pill: "pill-ok" };
  if (c.successRate >= 80) return { dot: "dot-warn", label: "波动", pill: "pill-warn" };
  return { dot: "dot-err", label: "异常", pill: "pill-err" };
}

function monSlotLabel(iso, step) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  if (step >= 24) return `${d.getMonth() + 1}/${d.getDate()}`;
  if (step > 1) return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:00`;
  return `${p(d.getHours())}:00`;
}

function monChart(series, step) {
  if (!series.length) return "";
  const W = 720, H = 180, padT = 10, padB = 4;
  const maxN = Math.max(1, ...series.map((s) => s.n));
  const maxMs = Math.max(1, ...series.map((s) => s.avgMs));
  const bw = W / series.length;
  const gap = Math.min(4, bw * 0.25);
  const y = (v) => H - padB - (v / maxN) * (H - padT - padB);
  let bars = "";
  const pts = [];
  series.forEach((s, i) => {
    const x = i * bw + gap / 2, w = Math.max(1, bw - gap);
    const yOk = y(s.ok), yAll = y(s.n);
    const tip = `${monSlotLabel(s.t, step)}  请求 ${s.n} · 成功 ${s.ok} · 失败 ${s.err} · 平均 ${fmtMs(s.avgMs)}`;
    bars += `<g><title>${esc(tip)}</title>`;
    bars += `<rect x="${x}" y="${padT}" width="${w}" height="${H - padT - padB}" fill="transparent"/>`;
    if (s.ok) bars += `<rect x="${x}" y="${yOk}" width="${w}" height="${H - padB - yOk}" rx="2" fill="var(--green)" opacity=".85"/>`;
    if (s.err) bars += `<rect x="${x}" y="${yAll}" width="${w}" height="${yOk - yAll}" rx="2" fill="var(--red)" opacity=".9"/>`;
    bars += `</g>`;
    if (s.n) pts.push(`${(x + w / 2).toFixed(1)},${(H - padB - (s.avgMs / maxMs) * (H - padT - padB) * 0.9).toFixed(1)}`);
  });
  const line = "";
  const idx = [0, Math.floor((series.length - 1) / 2), series.length - 1];
  const ticks = [...new Set(idx)].map((i) => `<span>${esc(monSlotLabel(series[i].t, step))}</span>`).join("");
  return `
    <div class="mon-chart">
      <div class="mon-ymax">${maxN}</div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" width="100%" height="${H}">${bars}${line}</svg>
      <div class="mon-ticks">${ticks}</div>
    </div>`;
}

function renderMonitor() {
  const m = state.monitor;
  const tabs = MON_RANGES.map(([id, label]) =>
    `<button class="tab-btn ${m.range === id ? "active" : ""}" data-act="mon-range" data-range="${id}">${label}</button>`).join("");
  const head = `
    <div class="mon-toolbar">
      <div class="mon-tabs">${tabs}</div>
      <div class="muted" style="font-size:12px">${m.data ? `每 30 秒自动刷新 · 更新于 ${fmtTime(m.data.generatedAt)}` : ""}</div>
    </div>`;
  if (!m.data) {
    return head + `<div class="card"><p class="muted" style="text-align:center;padding:30px 0">${m.error ? "⚠️ 加载失败：" + esc(m.error) : "⏳ 正在加载监控数据..."}</p></div>`;
  }
  const d = m.data, s = d.summary;
  const health = monHealth(s);
  const kpi = (label, val, meta, cls = "") => `<div class="card"><div class="kpi-label">${label}</div><div class="kpi-val ${cls}">${val}</div><div class="kpi-meta">${meta}</div></div>`;
  const rateCls = !s.n ? "" : s.successRate >= 95 ? "mon-good" : s.successRate >= 80 ? "mon-warn" : "mon-bad";

  const kinds = ["search", "fetch", "serp", "maps", "ai", "email", "browse"].map((k) => {
    const c = d.kinds[k] || { n: 0, ok: 0, err: 0, avgMs: 0, successRate: 0 };
    const h = monHealth(c);
    return `<div class="mon-kind"><div class="mon-kind-top"><span class="pill pill-${k}">${KIND_LABEL[k]}</span><span class="pill ${h.pill}">${h.label}</span></div>
      <div class="mon-kind-n">${c.n}<small> 次</small></div>
      <div class="muted" style="font-size:12px">成功率 ${c.n ? c.successRate + "%" : "—"} · 平均 ${c.n ? fmtMs(c.avgMs) : "—"}</div></div>`;
  }).join("");

  const engineRows = d.engines.length ? d.engines.map((e) => {
    const h = monHealth(e);
    const meta = engineById(e.id);
    return `<tr>
      <td><div style="display:flex;align-items:center;gap:8px">${meta ? logoHtml(meta) : ""}<strong>${esc(meta?.name || e.id)}</strong></div></td>
      <td class="mono">${e.n}</td>
      <td><div class="mon-rate"><div class="mon-rate-bar"><i style="width:${e.successRate}%;background:${e.successRate >= 95 ? "var(--green)" : e.successRate >= 80 ? "var(--amber)" : "var(--red)"}"></i></div><span class="mono">${e.successRate}%</span></div></td>
      <td class="mono">${fmtMs(e.avgMs)}</td>
      <td><span class="status-dot ${h.dot}"></span>${h.label}${e.err ? ` <span class="muted">· 失败 ${e.err}</span>` : ""}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="5" class="muted" style="text-align:center;padding:22px">这段时间还没有请求</td></tr>`;

  const errors = (state.history || []).filter((h) => !h.ok).slice(0, 8);
  const errRows = errors.length ? errors.map((h) => `
    <div class="mon-err">
      <span class="pill pill-${esc(h.kind)}">${esc(h.kind)}</span>
      <span class="mono muted">${fmtTime(h.ts)}</span>
      <span class="mon-err-input" title="${esc(h.input)}">${esc(h.input)}</span>
      <span class="mon-err-msg" title="${esc(h.error || "")}">${esc(h.error || "失败")}</span>
    </div>`).join("") : `<p class="muted" style="text-align:center;padding:16px 0">🎉 最近没有失败请求</p>`;

  return `
    ${head}
    <div class="kpi-grid">
      ${kpi("请求总数", s.n.toLocaleString(), `成功 ${s.ok} · 失败 ${s.err}`)}
      ${kpi("成功率", s.n ? s.successRate + "%" : "—", `<span class="status-dot ${health.dot}"></span>${health.label} · 自动降级 ${s.failover} 次`, rateCls)}
      ${kpi("平均耗时", s.n ? fmtMs(s.avgMs) : "—", `P50 ≈ ${s.n ? fmtMs(s.p50) : "—"} · P95 ≈ ${s.n ? fmtMs(s.p95) : "—"}`)}
      ${kpi("近 1 小时", s.lastHour, s.lastHourErr ? `<span style="color:var(--red)">失败 ${s.lastHourErr}</span>` : "没有失败")}
    </div>
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><div><h2 class="card-title">请求趋势</h2><div class="card-sub">柱子：<b style="color:var(--green)">成功</b> / <b style="color:var(--red)">失败</b>，鼠标悬停看每段的请求数和平均耗时</div></div></div>
      ${monChart(d.series, d.stepHours)}
    </div>
    <div class="three-col" style="margin-bottom:16px">${kinds}</div>
    <div class="two-col">
      <div class="card">
        <div class="card-head"><div><h2 class="card-title">引擎健康</h2><div class="card-sub">含自动降级时的每次尝试；≥95% 正常，≥80% 波动，其余异常</div></div></div>
        <div class="table-wrap"><table><thead><tr><th>引擎</th><th>调用</th><th>成功率</th><th>平均耗时</th><th>状态</th></tr></thead><tbody>${engineRows}</tbody></table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2 class="card-title">最近失败</h2><div class="card-sub">所有引擎都失败才算一次失败请求</div></div><a class="btn btn-sm btn-ghost" href="#/history">全部历史 →</a></div>
        ${errRows}
      </div>
    </div>`;
}

/* ---------- 接入与设置：MCP / Skill 两种接入 + REST ---------- */

const GH_REPO = "sasharun/search2api";

function guideCommands(token) {
  const origin = location.origin;
  const T = token || "<你的TOKEN>";
  const raw = `https://raw.githubusercontent.com/${GH_REPO}/main/install.sh`;
  return {
    skillOne: `curl -fsSL ${raw} | bash -s -- --url ${origin} --token ${T}`,
    allOne: `curl -fsSL ${raw} | bash -s -- --url ${origin} --token ${T} --mcp`,
    npxSkill: `npx skills add ${GH_REPO} -g
mkdir -p ~/.config && printf 'SEARCH2API_URL=${origin}\\nSEARCH2API_TOKEN=${T}\\n' > ~/.config/search2api.env && chmod 600 ~/.config/search2api.env`,
    claudeMcp: `claude mcp add --transport http --scope user search2api ${origin}/mcp --header "Authorization: Bearer ${T}"`,
    codexMcp: `export SEARCH2API_TOKEN=${T}   # 建议写进 ~/.bashrc / ~/.zshrc
codex mcp add search2api --url ${origin}/mcp --bearer-token-env-var SEARCH2API_TOKEN`,
    opencodeMcp: `opencode mcp add search2api --global --url ${origin}/mcp --header "Authorization=Bearer ${T}"`,
    jsonMcp: JSON.stringify({ mcpServers: { search2api: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${T}` } } } }, null, 2),
    curlSearch: `curl -s ${origin}/api/v1/search \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"query":"Python 3.13 release notes"}'`,
    curlFetch: `curl -s ${origin}/api/v1/fetch \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"url":"https://example.com"}'`,
    curlSerp: `curl -s ${origin}/api/v1/serp \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"query":"cloudflare workers pricing","gl":"us","hl":"en","num":10}'`,
    curlMaps: `curl -s ${origin}/api/v1/maps \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"query":"coffee","ll":"@37.3382,-121.8863,13z","num":10}'`,
    curlAi: `curl -s --max-time 130 ${origin}/api/v1/ai \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"query":"best crm for startups","platform":"chatgpt"}'`,
    curlEmail: `curl -s ${origin}/api/v1/email/verify \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"email":"someone@example.com"}'`,
    curlBrowse: `curl -s ${origin}/api/v1/browse \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${T}" \\
  -d '{"url":"https://example.com","format":"markdown","maxChars":20000}'`,
  };
}

function codeBox(id, text) {
  return `<div class="code-box"><button class="btn btn-sm code-copy" data-act="copy-cmd" data-cmd="${id}">复制</button><pre data-cmd-out="${id}">${esc(text)}</pre></div>`;
}

function refreshGuideCommands() {
  const cmds = guideCommands(state.guideToken);
  document.querySelectorAll("[data-cmd-out]").forEach((el) => { el.textContent = cmds[el.dataset.cmdOut] || ""; });
}

function renderGuide() {
  const origin = location.origin;
  const s = state.config.settings;
  const c = guideCommands(state.guideToken);
  const tab = state.guideTab || "skill";
  const tabBtn = (id, label) => `<button class="tab-btn ${tab === id ? "active" : ""}" data-act="guide-tab" data-tab="${id}">${label}</button>`;

  const skillPane = `
    <p class="guide-lead">Skill 方式：AI 在终端里跑一个零依赖的 Python 小脚本，按需调用，<b>不占 MCP 工具上下文</b>。Claude Code、Codex、OpenCode 都能用。</p>
    <strong>① 一句话安装（推荐）</strong>
    <div class="card-sub" style="margin:4px 0 6px">装到 <span class="mono">~/.agents/skills/search2api</span>（Codex / OpenCode 读取），并链接到 <span class="mono">~/.claude/skills/</span>（Claude Code 读取）；URL 和 Token 写进 <span class="mono">~/.config/search2api.env</span>（权限 600）。</div>
    ${codeBox("skillOne", c.skillOne)}
    <strong>② 或用 npx skills 安装</strong>
    ${codeBox("npxSkill", c.npxSkill)}
    <div class="card-sub">装好后重开会话，直接说“帮我搜一下……”“读一下这个网页……”，AI 会自己调用 search2api skill。</div>`;

  const mcpPane = `
    <p class="guide-lead">MCP 方式：注册远程 MCP 端点 <span class="mono">${esc(origin)}/mcp</span>（Streamable HTTP + Bearer Token），AI 直接拿到 search / fetch 等工具。</p>
    <strong>Claude Code</strong>
    ${codeBox("claudeMcp", c.claudeMcp)}
    <strong>Codex CLI</strong>
    ${codeBox("codexMcp", c.codexMcp)}
    <strong>OpenCode</strong>
    ${codeBox("opencodeMcp", c.opencodeMcp)}
    <strong>Cursor / 其他支持 mcpServers JSON 的客户端</strong>
    ${codeBox("jsonMcp", c.jsonMcp)}
    <strong>懒人：Skill + 三家 MCP 一起装</strong>
    <div class="card-sub" style="margin:4px 0 6px">脚本会检测本机已装的 claude / codex / opencode，分别注册 MCP，同时装好 Skill。</div>
    ${codeBox("allOne", c.allOne)}`;

  const restPane = `
    <p class="guide-lead">任何语言、脚本、业务项目都可以直接打 REST 接口，provider 不填即自动链路。</p>
    <strong>搜索 POST /api/v1/search</strong>${codeBox("curlSearch", c.curlSearch)}
    <strong>抓取原文 POST /api/v1/fetch</strong>${codeBox("curlFetch", c.curlFetch)}
    <strong>Google SERP POST /api/v1/serp</strong>${codeBox("curlSerp", c.curlSerp)}
    <strong>Google Maps POST /api/v1/maps</strong>${codeBox("curlMaps", c.curlMaps)}
    <strong>AI 答案 POST /api/v1/ai（platform: chatgpt / copilot / gemini，约 15-60 秒）</strong>${codeBox("curlAi", c.curlAi)}
    <strong>邮箱验证 POST /api/v1/email/verify（批量用 {"emails":[...]}，最多 25 个）</strong>${codeBox("curlEmail", c.curlEmail)}
    <strong>云浏览器取页 POST /api/v1/browse（format: markdown / html / cleaned_html / readability / links / screenshot / pdf；Steel 按次计费）</strong>${codeBox("curlBrowse", c.curlBrowse)}`;

  return `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">把 search2api 接进你的 AI 工具</h2>
            <div class="card-sub">两种方式任选：Skill（轻量、省上下文）或 MCP（原生工具）。复制命令前可以先填 Token。</div>
          </div>
        </div>
        <div class="guide-token">
          <input type="password" id="guide-token" data-act="guide-token" placeholder="粘贴访问 Token，自动填进下面的命令（只在本页使用，不保存、不上传）" value="${esc(state.guideToken || "")}" autocomplete="off">
        </div>
        <div class="mon-tabs" style="margin:12px 0 14px">${tabBtn("skill", "Skill 一键安装")}${tabBtn("mcp", "MCP 接入")}${tabBtn("rest", "REST API")}</div>
        <div class="guide-pane">${tab === "skill" ? skillPane : tab === "mcp" ? mcpPane : restPane}</div>
        <div class="card-sub" style="margin-top:10px">⚠️ 命令里带 Token，别贴到公开的地方；不小心泄露就去服务器的环境文件里换一个新 Token。</div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">服务运行信息</h2>
            <div class="card-sub">配置文件保存在服务器本机，权限 0600，绝不向前端返回明文 Key</div>
          </div>
        </div>
        <div class="route-list">
          <div class="route-row"><strong>监听端口</strong><span class="mono" style="margin-left:auto">${s.port}</span></div>
          <div class="route-row"><strong>Token 鉴权</strong><span class="pill ${s.tokenSet ? "pill-ok" : "pill-warn"}" style="margin-left:auto">${s.tokenSet ? "已开启" : "本地预览模式（免登录）"}</span></div>
          <div class="route-row"><strong>MCP 端点</strong><span class="mono" style="margin-left:auto">${esc(origin)}/mcp</span></div>
          <div class="route-row"><strong>Skill 源码</strong><a class="mono" style="margin-left:auto" href="https://github.com/${GH_REPO}/tree/main/skills/search2api" target="_blank" rel="noopener">github.com/${GH_REPO}/skills/search2api</a></div>
          <div class="route-row"><strong>配置文件路径</strong><span class="mono" style="margin-left:auto">${esc(state.meta?.configPath || "")}</span></div>
        </div>
      </div>
    </div>
  `;
}

/* ---------- 弹窗：添加 Key / 编辑 Key / 默认代理 ---------- */

function openModal(html) {
  $("#modal-body").innerHTML = html;
  $("#modal").hidden = false;
}

function closeModal() {
  $("#modal").hidden = true;
  $("#modal-body").innerHTML = "";
}

function openAddKeyModal(engineId) {
  const e = engineById(engineId);
  openModal(`
    <h3>添加 ${esc(e.label)} API Key</h3>
    <form id="modal-add-key" data-engine="${esc(engineId)}">
      <div class="form-group">
        <label>API Key（支持批量导入：每行一把或英文逗号分隔）</label>
        <textarea name="keys" rows="4" required placeholder="粘贴 1 把或多把 Key，自动去重..."></textarea>
      </div>
      <div class="form-group">
        <label>备注标签（可选）</label>
        <input type="text" name="label" placeholder="如：主号 / 备用池">
      </div>
      <div class="form-group">
        <label>独立出口代理（可选，留空直连）</label>
        <input type="text" name="proxyUrl" placeholder="http://user:pass@host:port">
        <div class="form-hint">仅当该账号需要独立 IP 隔离时填写；留空默认直连。</div>
      </div>
      <details class="advanced">
        <summary>高级选项（一般无需填写）</summary>
        <div class="form-group" style="margin-top:10px;margin-bottom:0">
          <label>自定义端点 Base URL（仅对接第三方代理池时填写，如 https://tavily.gavinapp.cloud）</label>
          <input type="text" name="baseUrl" placeholder="留空走官方地址">
        </div>
      </details>
      <div class="modal-actions">
        <button type="button" class="btn" data-act="close-modal">取消</button>
        <button type="submit" class="btn btn-primary">保存并导入</button>
      </div>
    </form>
  `);
}

function openEditKeyModal(engineId, keyId) {
  const e = engineById(engineId);
  const k = (e?.keys || []).find((x) => x.id === keyId);
  if (!k) return;
  openModal(`
    <h3>编辑 Key · ${esc(e.label)} (${esc(k.keyMasked)})</h3>
    <form id="modal-edit-key" data-engine="${esc(engineId)}" data-keyid="${esc(keyId)}">
      <div class="form-group">
        <label>备注标签</label>
        <input type="text" name="label" value="${esc(k.label)}">
      </div>
      <div class="form-group">
        <label>独立出口代理（留空表示直连，填新地址覆盖）</label>
        <input type="text" name="proxyUrl" placeholder="${k.proxyUrlMasked ? "当前：" + esc(k.proxyUrlMasked) + "（留空保持不变，填 clear 清除）" : "http://user:pass@host:port"}">
        <div class="form-hint">若想清除已配代理，输入 <code>clear</code> 后保存。</div>
      </div>
      ${engineId === "steel" ? `<div class="form-group">
        <label>浏览器代理（Steel 会话用的自有代理，免费；设置后此 Key 的 Browse 走会话模式）</label>
        <input type="text" name="browserProxyUrl" placeholder="${k.browserProxyUrlMasked ? "当前：" + esc(k.browserProxyUrlMasked) + "（留空保持不变，填 clear 清除）" : "http://user:pass@host:port 或 socks5://..."}">
      </div>` : ""}
      ${engineId === "searlo" ? `<div class="form-group">
        <label>AI 答案每日上限（UTC 日；留空 = 默认 20，0 = 不限，充值账户可设 0）</label>
        <input type="number" min="0" step="1" name="aiDailyLimit" value="${k.aiDailyLimit === null ? 0 : k.aiDailyLimit ?? ""}" placeholder="20">
      </div>` : ""}
      <details class="advanced" ${k.baseUrl ? "open" : ""}>
        <summary>高级选项：自定义端点</summary>
        <div class="form-group" style="margin-top:10px;margin-bottom:0">
          <label>Base URL（留空走官方地址）</label>
          <input type="text" name="baseUrl" value="${esc(k.baseUrl || "")}" placeholder="如 https://tavily.gavinapp.cloud">
        </div>
      </details>
      <div class="modal-actions">
        <button type="button" class="btn" data-act="close-modal">取消</button>
        <button type="submit" class="btn btn-primary">保存修改</button>
      </div>
    </form>
  `);
}

function openEngineProxyModal(engineId) {
  const e = engineById(engineId);
  openModal(`
    <h3>设置 ${esc(e.label)} 默认出口代理</h3>
    <form id="modal-engine-proxy" data-engine="${esc(engineId)}">
      <div class="form-group">
        <label>默认代理地址（对免 Key 入口和未单独设代理的 Key 生效）</label>
        <input type="text" name="proxyUrl" placeholder="${e.extrasPreview?.proxyUrl ? "当前：" + esc(e.extrasPreview.proxyUrl) : "http://user:pass@host:port"}">
        <div class="form-hint">留空直接保存即可清除默认代理、恢复直连。</div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-act="close-modal">取消</button>
        <button type="submit" class="btn btn-primary">保存</button>
      </div>
    </form>
  `);
}

/* ---------- 交互事件 ---------- */

async function runChatRequest(mode, provider, input) {
  const text = input.trim();
  if (!text || state.chat.loading) return;
  const now = new Date().toISOString();
  const gl = state.chat.gl || "us";
  const hl = state.chat.hl || "en";
  const num = state.chat.num || 10;
  const platform = state.chat.platform || "chatgpt";
  const location = (state.chat.location || "").trim();
  state.chat.messages.push({ id: "u_" + Date.now(), role: "user", mode, provider, gl, hl, num, platform, location, format: state.chat.format || "markdown", input: text, ts: now });
  state.chat.loading = true;
  render();
  try {
    const ep = { search: "/api/v1/search", fetch: "/api/v1/fetch", serp: "/api/v1/serp", maps: "/api/v1/maps", ai: "/api/v1/ai", email: "/api/v1/email/verify", browse: "/api/v1/browse" }[mode];
    const emails = mode === "email" ? text.split(/[\s,;]+/).filter(Boolean) : [];
    const payload =
      mode === "search"
        ? { query: text, provider }
        : mode === "fetch"
          ? { url: text, provider }
          : mode === "maps"
            ? { query: text, provider, ...(location.startsWith("@") ? { ll: location } : location ? { location } : {}) }
            : mode === "ai"
              ? { query: text, platform, provider }
              : mode === "email"
                ? emails.length > 1 ? { emails, provider } : { email: emails[0] || text, provider }
                : mode === "browse"
                  ? { url: text, format: state.chat.format || "markdown", provider }
                  : { query: text, gl, hl, num, provider };
    const res = await fetch(ep, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    state.chat.messages.push({
      id: "b_" + Date.now(),
      role: "bot",
      mode,
      provider,
      input: text,
      ts: new Date().toISOString(),
      ok: Boolean(data.ok),
      engine: data.engine || null,
      ms: data.ms || 0,
      items: data.items || [],
      organic: data.organic || [],
      pagesFetched: data.pagesFetched || 1,
      totalResults: data.totalResults ?? null,
      markdown: data.markdown || "",
      rawMarkdown: data.rawMarkdown || data.markdown || "",
      attempts: data.attempts || [],
      error: data.error || "",
      expanded: false,
      places: data.places || [],
      platform: data.platform || platform,
      model: data.model || "",
      answerMarkdown: data.answerMarkdown || data.answer || "",
      citations: data.citations || [],
      emailResult: mode === "email" && !data.results ? data : null,
      browse: mode === "browse" && data.ok ? data : null,
    });
    if (mode === "email" && Array.isArray(data.results)) {
      // 批量：每个邮箱一条结果，便于逐个查看
      state.chat.messages.pop();
      for (const r of data.results) {
        state.chat.messages.push({
          id: "b_" + Date.now() + Math.random(),
          role: "bot",
          mode,
          provider,
          input: r.email,
          ts: new Date().toISOString(),
          ok: Boolean(r.ok),
          engine: r.engine || null,
          ms: data.ms || 0,
          attempts: r.attempts || [],
          error: r.error || "",
          emailResult: r.ok ? r : null,
        });
      }
    }
  } catch (err) {
    state.chat.messages.push({
      id: "b_" + Date.now(),
      role: "bot",
      mode,
      provider,
      input: text,
      ts: new Date().toISOString(),
      ok: false,
      ms: 0,
      error: err.message,
      attempts: [],
    });
  } finally {
    state.chat.loading = false;
    await refreshAll(true);
  }
}


/* ---------- 页面：代理池 ---------- */

function fmtBytesPx(n) {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1e9) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

function pct(v) {
  return v == null ? "—" : `${Math.round(v * 1000) / 10}%`;
}

async function loadProxy() {
  const px = state.proxy;
  px.loading = true;
  try {
    const [pools, leases, stats, settings] = await Promise.all([
      api("/api/proxy/pools"),
      api("/api/v1/proxy/leases?limit=50"),
      api(`/api/v1/proxy/stats?by=${encodeURIComponent(px.by)}`),
      api("/api/proxy/settings"),
    ]);
    px.pools = pools.pools || [];
    px.leases = leases.leases || [];
    px.stats = stats;
    px.settings = settings.settings;
    px.relay = settings.relay;
    px.loaded = true;
  } catch (err) {
    if (err.message !== "unauthorized") toast("error", "代理池加载失败：" + err.message);
  } finally {
    px.loading = false;
    if (state.route === "/proxy") $("#view").innerHTML = renderProxy();
  }
}

function renderProxy() {
  const px = state.proxy;
  if (!px.loaded) return '<div class="card"><p class="muted" style="text-align:center;padding:30px 0">⏳ 正在加载代理池...</p></div>';
  const relay = px.relay || {};
  const host = px.settings?.publicHost || location.hostname;
  const poolRows = px.pools.map((p) => {
    const q = p.quota;
    const quota = q
      ? `<span class="pill ${q.exhausted ? "pill-err" : q.warn ? "pill-warn" : "pill-ok"}">${q.remainingGB} / ${q.baselineRemainingGB} GB${q.estimate ? " 估" : ""}</span>`
      : '<span class="muted">未设</span>';
    const t = px.test[p.id];
    const testOut = t ? `<div class="muted" style="font-size:12px;margin-top:4px">${t.loading ? "测试中..." : esc(t.text)}</div>` : "";
    return `<tr>
      <td style="white-space:nowrap"><b>${p.priority ?? ""}</b> <button class="btn btn-sm" data-act="px-up" data-id="${esc(p.id)}" title="上移">↑</button><button class="btn btn-sm" data-act="px-down" data-id="${esc(p.id)}" title="下移">↓</button></td>
      <td><label class="switch"><input type="checkbox" data-act="px-toggle" data-id="${esc(p.id)}" ${p.enabled ? "checked" : ""}><span class="slider"></span></label></td>
      <td><b>${esc(p.label || p.id)}</b><div class="muted" style="font-size:12px">${esc(p.vendorLabel)} · ${esc(p.type)} · ${esc(p.protocol)}://${esc(p.host)}:${p.port} · ${esc(p.baseUser || "")}</div>${testOut}</td>
      <td>${p.caps.sticky ? `粘性 ≤${p.caps.maxStickyMinutes}m` : ""}${p.caps.sticky && p.caps.rotating ? " / " : ""}${p.caps.rotating ? "轮换" : ""}</td>
      <td>${quota}</td>
      <td>${fmtBytesPx(p.traffic.up + p.traffic.down)} <span class="muted">+检 ${fmtBytesPx(p.traffic.checkBytes)}</span><div class="muted" style="font-size:12px">${p.traffic.conns} 连接 · ${p.traffic.connErrors} 错</div></td>
      <td style="white-space:nowrap">
        <button class="btn btn-sm" data-act="px-test" data-id="${esc(p.id)}">测</button>
        <button class="btn btn-sm" data-act="px-quota" data-id="${esc(p.id)}">余量</button>
        <button class="btn btn-sm" data-act="px-label" data-id="${esc(p.id)}">备注</button>
        <button class="btn btn-sm" data-act="px-del" data-id="${esc(p.id)}">删</button>
      </td></tr>`;
  }).join("");
  const st = px.stats || { groups: [] };
  const statRows = st.groups.map((g) => `<tr>
      <td>${esc(g.label || g.key)}</td><td>${g.leases} <span class="muted">(${g.active} 活跃 / ${g.dead} 失效)</span></td>
      <td>${pct(g.checkPassRate)} <span class="muted">${g.checkPass}/${g.checks}</span></td>
      <td>${g.uniqueIps} <span class="muted">重复 ${pct(g.duplicateIpRate)}</span></td>
      <td>${g.reports ? `${pct(g.reportFailRate)} <span class="muted">(${g.reports})</span>` : "—"}</td>
      <td>${fmtBytesPx(g.bytesUp)} ↑ / ${fmtBytesPx(g.bytesDown)} ↓</td>
      <td>${g.avgCheckLatencyMs != null ? g.avgCheckLatencyMs + " ms" : "—"}</td>
      <td class="muted" style="font-size:12px">${esc(Object.entries(g.failReasons || {}).map(([k, v]) => `${k} ×${v}`).join("; ") || "—")}</td></tr>`).join("");
  const byTabs = [["pool", "按池"], ["vendor", "按供应商"], ["country", "按国家"]]
    .map(([id, label]) => `<button class="tab-btn ${px.by === id ? "active" : ""}" data-act="px-by" data-by="${id}">${label}</button>`).join("");
  const leaseRows = px.leases.slice(0, 50).map((l) => `<tr>
      <td><code>${esc(l.id)}</code></td><td><span class="pill ${l.status === "active" ? "pill-ok" : l.status === "dead" ? "pill-err" : "pill-muted"}">${esc(l.status)}</span></td>
      <td>${esc(l.vendor)}</td><td>${esc((l.country || "any").toUpperCase())}${l.sticky ? " · 粘性" : " · 轮换"}</td>
      <td>${esc(l.exitIp || "—")} <span class="muted" style="font-size:12px">${esc(l.city || "")} ${esc(l.isp || "")}</span></td>
      <td>${fmtBytesPx(l.bytesUp + l.bytesDown)} <span class="muted">${l.conns} 连接</span></td>
      <td>${l.report ? (l.report.ok ? "✓" : `✗ ${esc(l.report.reason || "")}`) : "—"}</td>
      <td class="muted" style="font-size:12px">${esc(fmtTime(l.createdAt))}</td></tr>`).join("");
  return `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><div><h2 class="card-title">中继网关</h2>
        <p class="muted" style="margin:4px 0 0">${relay.listening ? `✅ 正在监听 ${esc(relay.host)}:${relay.port}（同一端口支持 HTTP 代理与 SOCKS5）` : `⚠️ 未运行${relay.error ? "：" + esc(relay.error) : "（添加代理池后重启服务即启动）"}`} · 对外地址 <code>${esc(host)}:${px.settings?.relayPort ?? ""}</code></p></div>
        <button class="btn btn-sm" data-act="px-refresh">⟳ 刷新</button></div>
      <p class="muted" style="font-size:13px">Agent 领取：<code>POST /api/v1/proxy/lease</code>（不带 body = 美国、粘性 30 分钟；其他国家 <code>{"country":"de"}</code>）→ 返回 <code>proxyUrl</code>，出口 IP 已自检；不好用就 <code>POST /api/v1/proxy/lease/:id/report {"ok":false}</code> 再领一个。池子严格按下表「顺序」从上往下试，当前池自检/国家不符/没流量/出错才换下一个。</p>
    </div>
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><div><h2 class="card-title">代理池 <span class="pill pill-muted">${px.pools.length}</span></h2></div></div>
      ${px.pools.length ? `<div class="table-wrap"><table><thead><tr><th>顺序</th><th>启用</th><th>池</th><th>能力</th><th>剩余流量</th><th>已用流量</th><th>操作</th></tr></thead><tbody>${poolRows}</tbody></table></div>` : '<p class="muted">还没有代理池，在下面粘贴添加。</p>'}
      <div style="margin-top:14px">
        <textarea id="px-lines" rows="4" style="width:100%;font-family:monospace" placeholder="每行一个：host:port:user:pass（按主机自动识别供应商：rainproxy / nyxon / serpproxies / loopway，其他按 generic）"></textarea>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center">
          <input id="px-label" placeholder="备注（可选）" style="max-width:180px">
          <input id="px-template" placeholder="用户名模板（generic 可选），如 {base}-country-{cc}[-session-{sid}-ttl-{ttlSec}]" style="flex:1;min-width:260px">
          <button class="btn btn-primary btn-sm" data-act="px-add">添加</button>
        </div>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <div class="card-head"><div><h2 class="card-title">干净度与流量统计</h2></div><div class="mon-tabs">${byTabs}</div></div>
      ${st.groups.length ? `<div class="table-wrap"><table><thead><tr><th>分组</th><th>租约</th><th>自检通过率</th><th>独立 IP</th><th>上报失败率</th><th>中继流量</th><th>自检延迟</th><th>失败原因</th></tr></thead><tbody>${statRows}</tbody></table></div>` : '<p class="muted">暂无数据</p>'}
      <p class="muted" style="font-size:12px;margin-top:8px">坏 IP 名单：${st.badIps ?? 0} 个（上报失败后默认屏蔽 24 小时）</p>
    </div>
    <div class="card">
      <div class="card-head"><div><h2 class="card-title">最近租约</h2></div></div>
      ${leaseRows ? `<div class="table-wrap"><table><thead><tr><th>ID</th><th>状态</th><th>供应商</th><th>国家</th><th>出口 IP</th><th>流量</th><th>上报</th><th>时间</th></tr></thead><tbody>${leaseRows}</tbody></table></div>` : '<p class="muted">暂无租约</p>'}
    </div>`;
}

async function proxyAction(act, el) {
  const px = state.proxy;
  const id = el.dataset.id;
  if (act === "px-refresh") return loadProxy();
  if (act === "px-by") { px.by = el.dataset.by; return loadProxy(); }
  if (act === "px-add") {
    const lines = $("#px-lines").value;
    if (!lines.trim()) return toast("error", "请先粘贴代理行");
    const body = { lines };
    if ($("#px-label").value.trim()) body.label = $("#px-label").value.trim();
    if ($("#px-template").value.trim()) body.userTemplate = $("#px-template").value.trim();
    const r = await api("/api/proxy/pools", { method: "POST", body });
    toast(r.errors?.length ? "error" : "ok", `已添加 ${r.added.length} 个${r.duplicates.length ? `，重复 ${r.duplicates.length}` : ""}${r.errors.length ? `，错误：${r.errors.join("; ")}` : ""}`);
    return loadProxy();
  }
  if (act === "px-up" || act === "px-down") {
    const ids = px.pools.map((p) => p.id);
    const i = ids.indexOf(id);
    const j = act === "px-up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api("/api/proxy/pools/order", { method: "PUT", body: { ids } });
    return loadProxy();
  }
  if (act === "px-del") {
    if (!confirm("确认删除这个代理池吗？")) return;
    await api(`/api/proxy/pools/${encodeURIComponent(id)}`, { method: "DELETE" });
    return loadProxy();
  }
  if (act === "px-label") {
    const label = prompt("备注名称（留空清除）", px.pools.find((p) => p.id === id)?.label || "");
    if (label === null) return;
    await api(`/api/proxy/pools/${encodeURIComponent(id)}`, { method: "PATCH", body: { label } });
    return loadProxy();
  }
  if (act === "px-quota") {
    const cur = px.pools.find((p) => p.id === id)?.quota;
    const v = prompt("当前剩余流量（GB，按供应商后台读数；留空清除）", cur ? String(cur.remainingGB) : "");
    if (v === null) return;
    const body = v.trim() === "" ? { clear: true } : { baselineRemainingGB: Number(v), estimate: confirm("这是估计值吗？（确定=估计，取消=精确读数）") };
    await api(`/api/proxy/pools/${encodeURIComponent(id)}/quota`, { method: "PUT", body });
    return loadProxy();
  }
  if (act === "px-test") {
    const country = prompt("测试国家（两位代码，留空=不限）", "us");
    if (country === null) return;
    px.test[id] = { loading: true };
    $("#view").innerHTML = renderProxy();
    try {
      const r = await api(`/api/proxy/pools/${encodeURIComponent(id)}/test`, { method: "POST", body: country.trim() ? { country: country.trim() } : {} });
      px.test[id] = { text: r.ok ? `✓ ${r.exitIp} ${String(r.country || "").toUpperCase()} ${r.city || ""} · ${r.isp || ""} · ${r.checks.latencyMs} ms · ${fmtBytesPx(r.bytes)}${r.checks.hosting ? " · 机房IP" : ""}` : `✗ ${r.reason}` };
    } catch (err) {
      px.test[id] = { text: "✗ " + err.message };
    }
    return loadProxy();
  }
}

document.addEventListener("click", async (ev) => {
  const actEl = ev.target.closest("[data-act]");
  if (!actEl) {
    if (ev.target === $("#modal")) closeModal();
    return;
  }
  const act = actEl.dataset.act;

  if (act === "close-modal") { closeModal(); return; }
  if (act.startsWith("px-") && act !== "px-toggle") {
    try { await proxyAction(act, actEl); } catch (err) { if (err.message !== "unauthorized") toast("error", err.message); }
    return;
  }

  if (act === "goto-keys") {
    state.activeKeyPlatform = actEl.dataset.id;
    location.hash = "#/keys";
    return;
  }

  if (act === "select-platform") {
    state.activeKeyPlatform = actEl.dataset.id;
    render();
    return;
  }

  if (act === "route-move") {
    const kind = actEl.dataset.kind;
    const id = actEl.dataset.id;
    const dir = Number(actEl.dataset.dir);
    const list = rowsFor(kind).map((e) => e.id);
    const i = list.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    const body = { [`${kind}Order`]: list };
    const label = KIND_NAME[kind] || kind;
    try {
      await api("/api/routing", { method: "PUT", body });
      await refreshAll(true);
      toast("ok", `${label} 顺序已更新`);
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }

  if (act === "route-test") {
    const kind = actEl.dataset.kind;
    const id = actEl.dataset.id;
    if ((kind === "ai" || kind === "email" || kind === "browse") && !confirm(kind === "ai" ? "AI 答案实测会消耗 credits（Searlo Gemini 4 / ChatGPT 8），约 15-60 秒，继续？" : kind === "browse" ? "Browse 实测会调用 Steel /scrape（约 $0.005 + 几秒浏览器时长），继续？" : "邮箱验证实测会消耗 credits（Searlo 5，unknown 免费），继续？")) return;
    const k = `${kind}:${id}`;
    state.testOutputs[k] = { loading: true };
    render();
    try {
      const r = await api("/api/test", { method: "POST", body: { id, kind } });
      state.testOutputs[k] = {
        loading: false,
        ok: r.ok,
        ms: r.ms,
        summary:
          kind === "fetch"
            ? `抓取 ${r.chars} 字符`
            : kind === "serp"
              ? `返回 ${r.count} 条排名`
              : kind === "maps"
                ? `返回 ${r.count} 个地点`
                : kind === "ai"
                  ? `回答 ${r.chars} 字符 · ${r.count} 个来源`
                  : kind === "email"
                    ? "验证完成"
                    : kind === "browse"
                      ? `取到 ${r.chars} 字符 · ${r.count ?? 0} 个链接`
                      : `返回 ${r.count} 条结果`,
        preview: r.preview,
        error: r.error,
      };
      await refreshAll(true);
    } catch (err) {
      state.testOutputs[k] = { loading: false, ok: false, ms: 0, error: err.message };
      render();
    }
    return;
  }

  if (act === "save-routing-settings") {
    const routingMode = $("#rt-mode").value;
    const defaultNumResults = Number($("#rt-num").value);
    const searchTimeoutSec = Number($("#rt-to-search").value);
    const fetchTimeoutSec = Number($("#rt-to-fetch").value);
    const serpTimeoutSec = Number($("#rt-to-serp").value);
    const mapsTimeoutSec = Number($("#rt-to-maps").value);
    const aiTimeoutSec = Number($("#rt-to-ai").value);
    const emailTimeoutSec = Number($("#rt-to-email").value);
    const browseTimeoutSec = Number($("#rt-to-browse").value);
    try {
      await api("/api/settings", {
        method: "PUT",
        body: { routingMode, defaultNumResults, searchTimeoutSec, fetchTimeoutSec, serpTimeoutSec, mapsTimeoutSec, aiTimeoutSec, emailTimeoutSec, browseTimeoutSec },
      });
      await refreshAll(true);
      toast("ok", "调度策略与超时已保存");
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }

  if (act === "open-add-key") { openAddKeyModal(actEl.dataset.engine); return; }
  if (act === "key-edit") { openEditKeyModal(actEl.dataset.engine, actEl.dataset.keyid); return; }
  if (act === "engine-proxy") { openEngineProxyModal(actEl.dataset.engine); return; }

  if (act === "key-delete") {
    if (!confirm("确认删除这把 API Key 吗？")) return;
    try {
      await api(`/api/keys/${encodeURIComponent(actEl.dataset.engine)}/${encodeURIComponent(actEl.dataset.keyid)}`, { method: "DELETE" });
      await refreshAll(true);
      toast("ok", "已删除 Key");
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }

  if (act === "key-unfreeze") {
    try {
      await api(`/api/keys/${encodeURIComponent(actEl.dataset.engine)}/${encodeURIComponent(actEl.dataset.keyid)}`, {
        method: "PATCH",
        body: { clearCooldown: true },
      });
      await refreshAll(true);
      toast("ok", "已解除冷却");
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }

  if (act === "key-test") {
    const eng = actEl.dataset.engine;
    const keyId = actEl.dataset.keyid;
    state.keyTestOutputs[keyId] = { loading: true };
    render();
    try {
      const kind = eng === "tavily" ? "fetch" : ["serper", "serpapi", "apify"].includes(eng) ? "serp" : "search";
      const r = await api(`/api/keys/${encodeURIComponent(eng)}/${encodeURIComponent(keyId)}/test`, {
        method: "POST",
        body: { kind },
      });
      state.keyTestOutputs[keyId] = {
        loading: false,
        ok: r.ok,
        text: r.ok ? `✓ 测试通过 (${fmtMs(r.ms)})` : `✗ 失败：${r.error}`,
      };
      await refreshAll(true);
    } catch (err) {
      state.keyTestOutputs[keyId] = { loading: false, ok: false, text: `✗ ${err.message}` };
      render();
    }
    return;
  }

  if (act === "key-balance") {
    const eng = actEl.dataset.engine;
    const keyId = actEl.dataset.keyid;
    state.balanceLoading.add(keyId);
    render();
    try {
      await api(`/api/keys/${encodeURIComponent(eng)}/balance`, { method: "POST", body: { keyId } });
      await refreshAll(true);
      toast("ok", "余额已更新");
    } catch (err) {
      toast("error", err.message);
    } finally {
      state.balanceLoading.delete(keyId);
      render();
    }
    return;
  }

  if (act === "engine-balance") {
    const eng = actEl.dataset.engine;
    const cur = engineById(eng);
    (cur?.keys || []).forEach((k) => state.balanceLoading.add(k.id));
    render();
    try {
      await api(`/api/keys/${encodeURIComponent(eng)}/balance`, { method: "POST", body: {} });
      await refreshAll(true);
      toast("ok", `${cur?.label || eng} 余额已更新`);
    } catch (err) {
      toast("error", err.message);
    } finally {
      (cur?.keys || []).forEach((k) => state.balanceLoading.delete(k.id));
      render();
    }
    return;
  }

  // Chat actions
  if (act === "chat-mode") {
    state.chat.mode = actEl.dataset.mode;
    state.chat.provider = "auto";
    render();
    return;
  }
  if (act === "chat-clear") {
    state.chat.messages = [];
    render();
    return;
  }
  if (act === "chat-quick") {
    state.chat.mode = actEl.dataset.mode;
    state.chat.provider = "auto";
    await runChatRequest(actEl.dataset.mode, "auto", actEl.dataset.val);
    return;
  }
  if (act === "chat-fetch-url") {
    await runChatRequest("fetch", "auto", actEl.dataset.url);
    return;
  }
  if (act === "chat-toggle-expand") {
    const msg = state.chat.messages.find((m) => m.id === actEl.dataset.mid);
    if (msg) { msg.expanded = !msg.expanded; render(); }
    return;
  }
  if (act === "chat-copy-md") {
    const msg = state.chat.messages.find((m) => m.id === actEl.dataset.mid);
    if (msg) {
      await navigator.clipboard.writeText(msg.browse?.content || msg.rawMarkdown || msg.markdown || "");
      toast("ok", "Markdown 已复制");
    }
    return;
  }

  // History actions
  if (act === "hist-kind") { state.histFilter.kind = actEl.dataset.kind; render(); return; }
  if (act === "hist-toggle") {
    const ts = actEl.dataset.ts;
    if (state.historyOpen.has(ts)) state.historyOpen.delete(ts);
    else state.historyOpen.add(ts);
    render();
    return;
  }
  if (act === "hist-clear") {
    if (!confirm("确认清空全部历史记录吗？")) return;
    await api("/api/history", { method: "DELETE" });
    state.history = [];
    render();
    toast("ok", "历史已清空");
    return;
  }

  if (act === "research-tab") { state.research.tab = actEl.dataset.tab; render(); return; }
  if (act === "research-filter") { state.research.filter = actEl.dataset.filter; render(); return; }
  if (act === "research-toggle-row") {
    const k = actEl.dataset.rkey;
    if (state.research.openRows.has(k)) state.research.openRows.delete(k);
    else state.research.openRows.add(k);
    render();
    return;
  }

  if (act === "mon-range") {
    state.monitor.range = actEl.dataset.range;
    state.monitor.data = null; state.monitor.error = "";
    render();
    return;
  }
  if (act === "guide-tab") { state.guideTab = actEl.dataset.tab; render(); return; }
  if (act === "copy-cmd") {
    await navigator.clipboard.writeText(guideCommands(state.guideToken)[actEl.dataset.cmd] || "");
    toast("ok", state.guideToken ? "已复制（含 Token）" : "已复制，记得把 <你的TOKEN> 换成真实 Token");
    return;
  }
  if (act === "copy-text") {
    await navigator.clipboard.writeText(actEl.dataset.text || "");
    toast("ok", "已复制到剪贴板");
  }
});

document.addEventListener("change", async (ev) => {
  const el = ev.target;
  if (el.dataset && el.dataset.act === "px-toggle") {
    try {
      await api(`/api/proxy/pools/${encodeURIComponent(el.dataset.id)}`, { method: "PATCH", body: { enabled: el.checked } });
      toast("ok", el.checked ? "已启用" : "已停用");
    } catch (err) { toast("error", err.message); }
    loadProxy();
    return;
  }
  if (el.id === "chat-provider") {
    state.chat.provider = el.value;
    return;
  }
  if (el.id === "chat-gl") {
    state.chat.gl = el.value;
    return;
  }
  if (el.id === "chat-hl") {
    state.chat.hl = el.value;
    return;
  }
  if (el.id === "chat-num") {
    state.chat.num = Number(el.value) || 10;
    return;
  }
  if (el.id === "hist-engine") {
    state.histFilter.engine = el.value;
    render();
    return;
  }
  if (el.dataset.act === "route-toggle") {
    const kind = el.dataset.kind;
    const id = el.dataset.id;
    const enabled = el.checked;
    try {
      await api("/api/routing", { method: "PUT", body: { toggle: { id, kind, enabled } } });
      await refreshAll(true);
      const label = KIND_NAME[kind] || kind;
      toast("ok", `${id} 的 ${label} 已${enabled ? "开启" : "关闭"}`);
    } catch (err) {
      el.checked = !enabled;
      toast("error", err.message);
    }
    return;
  }
  if (el.dataset.act === "ai-platform-toggle") {
    const platform = el.dataset.platform;
    const enabled = el.checked;
    try {
      await api("/api/routing", { method: "PUT", body: { aiPlatform: { platform, enabled } } });
      await refreshAll(true);
      toast("ok", `AI 平台 ${platform} 已${enabled ? "开启" : "关闭"}`);
    } catch (err) {
      el.checked = !enabled;
      toast("error", err.message);
    }
    return;
  }
  if (el.id === "chat-platform") {
    state.chat.platform = el.value;
    return;
  }
  if (el.id === "chat-format") {
    state.chat.format = el.value;
    return;
  }
  if (el.id === "chat-location") {
    state.chat.location = el.value;
    return;
  }
  if (el.dataset.act === "tavily-depth") {
    try {
      await api("/api/routing", { method: "PUT", body: { extra: { id: "tavily", key: "extractDepth", value: el.value } } });
      await refreshAll(true);
      toast("ok", `Tavily Extract 已切为 ${el.value}`);
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }
  if (el.dataset.act === "key-toggle") {
    const eng = el.dataset.engine;
    const keyId = el.dataset.keyid;
    const enabled = el.checked;
    try {
      await api(`/api/keys/${encodeURIComponent(eng)}/${encodeURIComponent(keyId)}`, {
        method: "PATCH",
        body: { enabled },
      });
      await refreshAll(true);
      toast("ok", enabled ? "Key 已启用" : "Key 已停用");
    } catch (err) {
      el.checked = !enabled;
      toast("error", err.message);
    }
  }
});

document.addEventListener("input", (ev) => {
  if (ev.target.id === "chat-location") {
    state.chat.location = ev.target.value;
    return;
  }
  if (ev.target.id === "hist-q") {
    state.histFilter.q = ev.target.value;
    render();
  } else if (ev.target.id === "research-q") {
    state.research.q = ev.target.value;
    render();
  }
});

document.addEventListener("submit", async (ev) => {
  const form = ev.target;
  if (form.id === "chat-form") {
    ev.preventDefault();
    const input = $("#chat-input");
    const val = input.value;
    input.value = "";
    await runChatRequest(state.chat.mode, state.chat.provider, val);
    return;
  }
  if (form.id === "modal-add-key") {
    ev.preventDefault();
    const fd = new FormData(form);
    try {
      const r = await api(`/api/keys/${encodeURIComponent(form.dataset.engine)}`, {
        method: "POST",
        body: {
          keys: String(fd.get("keys") || ""),
          label: String(fd.get("label") || ""),
          proxyUrl: String(fd.get("proxyUrl") || ""),
          baseUrl: String(fd.get("baseUrl") || ""),
        },
      });
      closeModal();
      await refreshAll(true);
      toast("ok", `成功导入 ${r.added} 把 Key` + (r.skipped ? `（跳过重复 ${r.skipped} 把）` : ""));
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }
  if (form.id === "modal-edit-key") {
    ev.preventDefault();
    const fd = new FormData(form);
    const body = {
      label: String(fd.get("label") || ""),
      baseUrl: String(fd.get("baseUrl") || ""),
    };
    const proxy = String(fd.get("proxyUrl") || "").trim();
    if (proxy.toLowerCase() === "clear") body.proxyUrl = "";
    else if (proxy) body.proxyUrl = proxy;
    if (fd.has("browserProxyUrl")) {
      const bp = String(fd.get("browserProxyUrl") || "").trim();
      if (bp.toLowerCase() === "clear") body.browserProxyUrl = "";
      else if (bp) body.browserProxyUrl = bp;
    }
    if (fd.has("aiDailyLimit")) {
      const raw = String(fd.get("aiDailyLimit") || "").trim();
      body.aiDailyLimit = raw === "" ? "default" : Number(raw);
    }
    try {
      await api(`/api/keys/${encodeURIComponent(form.dataset.engine)}/${encodeURIComponent(form.dataset.keyid)}`, {
        method: "PATCH",
        body,
      });
      closeModal();
      await refreshAll(true);
      toast("ok", "Key 配置已更新");
    } catch (err) {
      toast("error", err.message);
    }
    return;
  }
  if (form.id === "modal-engine-proxy") {
    ev.preventDefault();
    const fd = new FormData(form);
    const proxy = String(fd.get("proxyUrl") || "").trim();
    try {
      await api("/api/routing", {
        method: "PUT",
        body: { extra: { id: form.dataset.engine, key: "proxyUrl", value: proxy || null } },
      });
      closeModal();
      await refreshAll(true);
      toast("ok", proxy ? "默认出口代理已保存" : "已清除默认代理（恢复直连）");
    } catch (err) {
      toast("error", err.message);
    }
  }
});

/* ---------- 顶栏按钮与启动 ---------- */

$("#theme-btn").addEventListener("click", () => {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});

$("#btn-refresh-all").addEventListener("click", () => refreshAll(false));

$("#btn-refresh-balance").addEventListener("click", async () => {
  const btn = $("#btn-refresh-balance");
  btn.disabled = true;
  btn.textContent = "↻ 查询中...";
  try {
    await api("/api/balance/refresh", { method: "POST", body: {} });
    await refreshAll(true);
    toast("ok", "余额快照已刷新");
  } catch (err) {
    toast("error", err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "↻ 刷新余额";
  }
});

window.addEventListener("hashchange", () => setRoute(parseHash()));

document.addEventListener("input", (ev) => {
  if (ev.target && ev.target.id === "guide-token") {
    state.guideToken = ev.target.value.trim();
    refreshGuideCommands();
  }
});

setInterval(async () => {
  if (state.route !== "/monitor" || document.hidden || state.unauthorized) return;
  try { state.history = (await api("/api/history?limit=200")).entries || []; } catch { /* ignore */ }
  loadMonitor(true);
}, 30000);

initTheme();
state.route = parseHash();
document.querySelectorAll(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.route === state.route));
const initMeta = PAGE_META[state.route] || PAGE_META["/"];
$("#page-title").textContent = initMeta.title;
$("#page-desc").textContent = initMeta.desc;
refreshAll(true);
