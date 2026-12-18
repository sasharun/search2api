import type { BrowseFormat, BrowseInput, BrowseLink, BrowseOutcome, EngineAdapter, EngineContext, KeyBalance, KeyEntry } from "../types.js";
import { HttpError, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, type ResolvedKeySlot } from "./base.js";
import { steelChatgptAnswer } from "./steel-chatgpt.js";
import {
  browserProxyFor,
  estimateBrowserCost,
  maxConcurrentOf,
  runSteelSession,
  STEEL_RATES,
  STEEL_SIGNUP,
  steelRequest,
  steelSessionCost,
  withSteelSlot,
} from "./steel-session.js";

export const DEFAULT_BROWSE_MAX_CHARS = 100_000;
const MAX_LINKS = 500;

// ---------- content helpers ----------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*|#39);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k in ENTITIES) return ENTITIES[k];
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)));
    return m;
  });
}

/** Plain text from HTML (for readability output): block tags become line breaks. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre|ul|ol|table)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Steel's readability field: documented as an object, but on 2026-12-18 it came back as a
 * string spread into {"0":"<","1":"b",...}. Accept that, a plain string, or a Readability object.
 */
export function readabilityToText(v: unknown): { text: string; title?: string; byline?: string; excerpt?: string } {
  if (typeof v === "string") return { text: htmlToText(v) };
  if (!v || typeof v !== "object") return { text: "" };
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
    const joined = keys
      .map(Number)
      .sort((a, b) => a - b)
      .map((i) => String(o[String(i)] ?? ""))
      .join("");
    return { text: htmlToText(joined) };
  }
  const text = typeof o.textContent === "string" ? o.textContent.trim() : typeof o.content === "string" ? htmlToText(o.content) : "";
  return {
    text,
    ...(typeof o.title === "string" && o.title ? { title: o.title } : {}),
    ...(typeof o.byline === "string" && o.byline ? { byline: o.byline } : {}),
    ...(typeof o.excerpt === "string" && o.excerpt ? { excerpt: o.excerpt } : {}),
  };
}

const BLOCK_SIGNS: [RegExp, string][] = [
  [/geo\.captcha-delivery\.com|captcha-delivery\.com\/interstitial/i, "DataDome captcha"],
  [/challenges\.cloudflare\.com|cf-chl-|<title>\s*just a moment\.\.\.\s*<\/title>|Just a moment\.\.\.\s*$/im, "Cloudflare challenge"],
  [/px-captcha|perimeterx/i, "PerimeterX captcha"],
  [/www\.google\.com\/recaptcha|hcaptcha\.com\/captcha/i, "reCAPTCHA / hCaptcha"],
  [/Access Denied[\s\S]{0,200}Reference #\d/i, "Akamai access denied"],
];

/** Bot wall / captcha interstitial in the returned page, if any. */
export function detectBlock(content: string, statusCode?: number | null): string | undefined {
  const head = content.slice(0, 20_000);
  for (const [re, label] of BLOCK_SIGNS) if (re.test(head)) return label;
  if ((statusCode === 403 || statusCode === 429) && head.length < 3000) return `HTTP ${statusCode}`;
  return undefined;
}

export function truncate(text: string, maxChars: number | undefined): { content: string; truncated: boolean; totalChars: number } {
  const limit = maxChars === undefined ? DEFAULT_BROWSE_MAX_CHARS : maxChars;
  if (!limit || text.length <= limit) return { content: text, truncated: false, totalChars: text.length };
  return { content: text.slice(0, limit), truncated: true, totalChars: text.length };
}

function cleanLinks(raw: unknown): BrowseLink[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BrowseLink[] = [];
  for (const l of raw) {
    const url = typeof l?.url === "string" ? l.url.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const text = typeof l?.text === "string" ? l.text.replace(/\s+/g, " ").trim() : "";
    out.push(text ? { url, text } : { url });
  }
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function scrapeFormatFor(format: BrowseFormat): string[] {
  if (format === "links") return ["markdown"]; // links come with every scrape; markdown is the lightest useful body
  return [format];
}

/** Turn a /v1/scrape response into a BrowseOutcome. */
export function normalizeScrape(data: any, input: BrowseInput, ms: number): BrowseOutcome {
  const format = (input.format ?? "markdown") as BrowseFormat;
  const meta = data?.metadata ?? {};
  const contentObj = data?.content ?? {};
  const statusCode = typeof meta.statusCode === "number" ? meta.statusCode : null;
  let body = "";
  let readability: ReturnType<typeof readabilityToText> | undefined;
  if (format === "readability") {
    readability = readabilityToText(contentObj.readability);
    body = readability.text;
  } else if (format !== "links") {
    body = typeof contentObj[format] === "string" ? contentObj[format] : "";
  }
  const allLinks = cleanLinks(data?.links);
  const linksOut = format === "links" || input.includeLinks ? allLinks.slice(0, MAX_LINKS) : undefined;
  if (format === "links") body = allLinks.map((l) => (l.text ? `- [${l.text}](${l.url})` : `- ${l.url}`)).join("\n");
  const rawForBlock = typeof contentObj.html === "string" ? contentObj.html : typeof contentObj.markdown === "string" ? contentObj.markdown : body;
  const blockedReason = detectBlock(rawForBlock, statusCode);
  const t = truncate(body, input.maxChars);
  const warnings: string[] = [];
  if (blockedReason) warnings.push(`页面是反爬拦截页（${blockedReason}），内容不是目标页面；Steel 仍按次计费。可加 delay、换自己的 proxyUrl 再试。`);
  if (!body.trim() && format !== "links") warnings.push("页面内容为空");
  if (allLinks.length > MAX_LINKS && linksOut) warnings.push(`链接共 ${allLinks.length} 条，只返回前 ${MAX_LINKS} 条`);
  const shot = str(data?.screenshot?.url);
  const pdf = str(data?.pdf?.url);
  return {
    url: input.url,
    finalUrl: str(meta.urlSource) ?? str(meta.canonical) ?? input.url,
    statusCode,
    ...(str(meta.title) ?? readability?.title ? { title: str(meta.title) ?? readability?.title } : {}),
    ...(str(meta.description) ?? readability?.excerpt ? { description: str(meta.description) ?? readability?.excerpt } : {}),
    ...(str(meta.language) ? { language: str(meta.language) } : {}),
    format,
    content: t.content,
    contentChars: t.content.length,
    totalChars: t.totalChars,
    truncated: t.truncated,
    ...(linksOut ? { links: linksOut } : {}),
    linksCount: allLinks.length,
    ...(shot ? { screenshotUrl: shot } : {}),
    ...(pdf ? { pdfUrl: pdf } : {}),
    ...(blockedReason ? { blocked: true, blockedReason } : {}),
    ...(warnings.length ? { warnings } : {}),
    mode: "quick",
    estimatedCostUsd: Math.round((STEEL_RATES.scrapeCall + estimateBrowserCost(ms)) * 1e6) / 1e6,
  };
}

// ---------- session mode (own proxyUrl) ----------

/** Runs in the page: DOM -> compact markdown, links, readable text. Kept dependency-free. */
const EXTRACT_IN_PAGE = `(() => {
  const skip = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','IFRAME','CANVAS','HEAD']);
  const out = [];
  const inline = (n) => {
    if (n.nodeType === 3) return n.textContent.replace(/\\s+/g, ' ');
    if (n.nodeType !== 1 || skip.has(n.tagName)) return '';
    const t = n.tagName;
    const inner = Array.from(n.childNodes).map(inline).join('');
    if (t === 'A' && n.href && inner.trim()) return '[' + inner.trim() + '](' + n.href + ')';
    if ((t === 'STRONG' || t === 'B') && inner.trim()) return '**' + inner.trim() + '**';
    if ((t === 'EM' || t === 'I') && inner.trim()) return '*' + inner.trim() + '*';
    if (t === 'CODE') return '\`' + inner + '\`';
    if (t === 'BR') return '\\n';
    return inner;
  };
  const block = (n, depth) => {
    if (n.nodeType !== 1 || skip.has(n.tagName)) { if (n.nodeType === 3 && n.textContent.trim()) out.push(n.textContent.trim()); return; }
    const t = n.tagName;
    const s = getComputedStyle(n);
    if (s && (s.display === 'none' || s.visibility === 'hidden')) return;
    if (/^H[1-6]$/.test(t)) { const x = inline(n).trim(); if (x) out.push('#'.repeat(+t[1]) + ' ' + x); return; }
    if (t === 'P' || t === 'BLOCKQUOTE') { const x = inline(n).trim(); if (x) out.push((t === 'BLOCKQUOTE' ? '> ' : '') + x); return; }
    if (t === 'PRE') { out.push('\`\`\`\\n' + n.innerText + '\\n\`\`\`'); return; }
    if (t === 'UL' || t === 'OL') { let i = 0; for (const li of n.children) { if (li.tagName !== 'LI') continue; i++; const x = inline(li).trim(); if (x) out.push('  '.repeat(depth) + (t === 'OL' ? i + '. ' : '- ') + x); } return; }
    if (t === 'TR') { const cells = Array.from(n.children).map((c) => inline(c).trim().replace(/\\|/g, '/')); if (cells.some(Boolean)) out.push('| ' + cells.join(' | ') + ' |'); return; }
    const kids = Array.from(n.childNodes);
    const hasBlock = kids.some((k) => k.nodeType === 1 && /^(DIV|P|H[1-6]|UL|OL|TABLE|TBODY|THEAD|TR|SECTION|ARTICLE|MAIN|HEADER|FOOTER|NAV|ASIDE|PRE|BLOCKQUOTE|FORM|FIGURE)$/.test(k.tagName));
    if (!hasBlock) { const x = inline(n).trim(); if (x) out.push(x); return; }
    for (const k of kids) block(k, depth + (t === 'LI' ? 1 : 0));
  };
  if (document.body) block(document.body, 0);
  const markdown = out.join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  const links = Array.from(document.querySelectorAll('a[href]')).map((a) => ({ url: a.href, text: (a.innerText || '').trim() })).filter((l) => /^https?:/.test(l.url));
  const main = document.querySelector('article, main, [role=main]') || document.body;
  const meta = (n) => (document.querySelector('meta[name="' + n + '"], meta[property="' + n + '"]') || {}).content || '';
  return { markdown, links, text: main ? main.innerText : '', title: document.title, description: meta('description') || meta('og:description'), language: document.documentElement.lang || '' };
})()`;

async function browseSession(input: BrowseInput, slot: ResolvedKeySlot, proxyUrl: string, signal: AbortSignal | undefined): Promise<BrowseOutcome> {
  const format = (input.format ?? "markdown") as BrowseFormat;
  const navTimeout = Math.min(120, input.timeout ?? 60) * 1000;
  const at = Date.now();
  const wantShot = input.screenshot === true || format === "screenshot";
  const res = await runSteelSession(
    slot,
    { proxyUrl, region: input.region, timeoutMs: navTimeout + 60_000, blockHeavy: !wantShot },
    signal,
    async (page) => {
      const resp = await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: navTimeout });
      await page.waitForLoadState("load", { timeout: Math.min(15_000, navTimeout) }).catch(() => {});
      if (input.delay) await page.waitForTimeout(input.delay);
      const extracted = await page.evaluate(EXTRACT_IN_PAGE);
      const html: string = format === "html" || format === "cleaned_html" ? await page.content() : "";
      const shot: Buffer | undefined = wantShot ? await page.screenshot({ fullPage: input.fullPage === true, type: "png" }) : undefined;
      return { status: resp?.status?.() ?? null, finalUrl: page.url() as string, extracted, html, shot };
    },
  );
  const { status, finalUrl, extracted, html, shot } = res.value;
  const allLinks = cleanLinks(extracted?.links);
  let body = "";
  if (format === "markdown") body = String(extracted?.markdown ?? "");
  else if (format === "readability") body = String(extracted?.text ?? "").trim();
  else if (format === "html") body = html;
  else if (format === "cleaned_html") body = html.replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  else if (format === "links") body = allLinks.map((l) => (l.text ? `- [${l.text}](${l.url})` : `- ${l.url}`)).join("\n");
  const blockedReason = detectBlock(html || String(extracted?.markdown ?? ""), status);
  const t = truncate(body, input.maxChars);
  const warnings: string[] = [];
  if (blockedReason) warnings.push(`页面是反爬拦截页（${blockedReason}），内容不是目标页面。`);
  let screenshotBase64: string | undefined;
  if (shot) {
    if (input.base64 === true) screenshotBase64 = Buffer.from(shot).toString("base64");
    else warnings.push("会话模式（proxyUrl）没有托管截图 URL；要拿截图请加 base64=true（PNG base64）。");
  }
  if (input.pdf) warnings.push("会话模式（proxyUrl）不生成 PDF。");
  const cost = await steelSessionCost(slot, res.sessionId);
  const linksOut = format === "links" || input.includeLinks ? allLinks.slice(0, MAX_LINKS) : undefined;
  return {
    url: input.url,
    finalUrl,
    statusCode: status,
    ...(str(extracted?.title) ? { title: str(extracted?.title) } : {}),
    ...(str(extracted?.description) ? { description: str(extracted?.description) } : {}),
    ...(str(extracted?.language) ? { language: str(extracted?.language) } : {}),
    format,
    content: format === "screenshot" ? "" : t.content,
    contentChars: format === "screenshot" ? 0 : t.content.length,
    totalChars: format === "screenshot" ? 0 : t.totalChars,
    truncated: format === "screenshot" ? false : t.truncated,
    ...(linksOut ? { links: linksOut } : {}),
    linksCount: allLinks.length,
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
    ...(blockedReason ? { blocked: true, blockedReason } : {}),
    ...(warnings.length ? { warnings } : {}),
    mode: "session",
    ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
    estimatedCostUsd: estimateBrowserCost(Date.now() - at),
  };
}

// ---------- adapter ----------

async function browseQuick(input: BrowseInput, slot: ResolvedKeySlot, signal: AbortSignal | undefined): Promise<BrowseOutcome> {
  const format = (input.format ?? "markdown") as BrowseFormat;
  const timeoutMs = Math.min(300, input.timeout ?? 85) * 1000;
  const common = {
    url: input.url,
    ...(input.delay ? { delay: input.delay } : {}),
    // Steel proxy needs a verified ($10) account; never sent unless the caller asks.
    ...(input.useProxy === true ? { useProxy: true } : {}),
    ...(input.region ? { region: input.region } : {}),
  };
  if (format === "screenshot" || format === "pdf") {
    const { data, ms } = await steelRequest<any>(
      slot,
      "POST",
      format === "screenshot" ? "/v1/screenshot" : "/v1/pdf",
      { ...common, ...(format === "screenshot" && input.fullPage ? { fullPage: true } : {}) },
      { signal, timeoutMs },
    );
    const url = str(data?.url);
    if (!url) throw new Error(`steel: /v1/${format} 未返回 url`);
    return {
      url: input.url,
      finalUrl: input.url,
      format,
      content: "",
      contentChars: 0,
      totalChars: 0,
      truncated: false,
      ...(format === "screenshot" ? { screenshotUrl: url } : { pdfUrl: url }),
      mode: "quick",
      estimatedCostUsd: estimateBrowserCost(ms),
    };
  }
  const { data, ms } = await steelRequest<any>(
    slot,
    "POST",
    "/v1/scrape",
    {
      ...common,
      format: scrapeFormatFor(format),
      ...(input.screenshot ? { screenshot: true } : {}),
      ...(input.pdf ? { pdf: true } : {}),
    },
    { signal, timeoutMs },
  );
  return normalizeScrape(data, input, ms);
}

async function browse(input: BrowseInput, ctx: EngineContext): Promise<BrowseOutcome> {
  if (!resolveActiveEntries("steel", ctx).length) throw new NeedsKeyError("steel", STEEL_SIGNUP);
  const limit = maxConcurrentOf(ctx);
  return runWithKeyEntries("steel", ctx, { retryStatuses: [401, 402, 403, 429] }, (slot) =>
    withSteelSlot(slot.tag ?? "steel", limit, ctx.signal, () => {
      const proxyUrl = input.useProxy ? undefined : input.proxyUrl || browserProxyFor(slot, ctx);
      return proxyUrl ? browseSession(input, slot, proxyUrl, ctx.signal) : browseQuick(input, slot, ctx.signal);
    }),
  );
}

/** Steel has no balance/usage API (credits are only on app.steel.dev Wallet): validate the key for free. */
async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    await steelRequest(
      { label: entry.label ?? "", key: entry.key, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl, baseUrl: entry.baseUrl || ctx.extra?.baseUrl, tag: null },
      "GET",
      "/v1/sessions?limit=1",
      undefined,
      { signal: ctx.signal, timeoutMs: 8_000 },
    );
    return { unit: "status", label: "有效（余额 n/a：Steel 无余额 API，见 app.steel.dev Wallet）", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const STEEL: EngineAdapter = {
  meta: {
    id: "steel",
    label: "Steel",
    homepage: "https://steel.dev",
    signupUrl: STEEL_SIGNUP,
    keyless: "no",
    capabilities: ["browse", "ai"],
    monthlyFree: 0,
    quotaEndpoint: false,
    extraFields: [
      { key: "proxyUrl", label: "默认出口代理 (可选，调 Steel API 用)" },
      { key: "browserProxyUrl", label: "默认浏览器代理 (可选，自有代理，免费；设置后 browse 走会话模式)" },
      { key: "maxConcurrent", label: "每 Key 并发上限 (可选，默认 8；免费版 10 个会话)" },
    ],
    notes:
      "AI 答案 chatgpt：在 Steel 会话里驱动未登录的 chatgpt.com（不走代理，中位约 26 秒、约 ¥0.006/次，无每日上限，作为 Searlo 每日 20 次用完后的兜底）。云浏览器取页（JS 渲染）：/v1/scrape 出 markdown/html/readability/links + 元数据，/v1/screenshot、/v1/pdf 返回托管文件 URL。免费 Launch 一次性 $30：浏览器 $0.10/小时（按秒），/scrape 另收 $5/千次；并发 10（本服务限 8）；每 IP 每分钟 20 次 quick action。useProxy / 验证码 / Stealth 需一次性充值 $10，否则 deposit_required；自带 proxyUrl 免费（走完整会话）。无余额 API。",
    defaultEnabled: true,
    aiPlatforms: ["chatgpt"],
  },
  browse,
  aiAnswer: steelChatgptAnswer,
  checkKeyBalance,
};
