import type { AiCitation, AiInput, AiOutcome, EngineContext } from "../types.js";
import { NeedsKeyError, resolveActiveEntries, runWithKeyEntries } from "./base.js";
import { maxConcurrentOf, runSteelSession, STEEL_SIGNUP, steelSessionCost, withSteelSlot } from "./steel-session.js";

/**
 * ChatGPT answers from logged-out chatgpt.com, driven in a Steel session over CDP (no proxy).
 * Recipe from the user's own runs (2026-12-18): median ~26 s and ~¥0.006 per answer, no daily cap,
 * so it is the main fallback when Searlo's 20-a-day AI quota is used up.
 */
export const CHATGPT_RECIPE = {
  url: "https://chatgpt.com/",
  inputSelector: '#prompt-textarea, [contenteditable="true"], textarea',
  /** Logged-out answers have no data-message-author-role; the copy-button testid is unreliable. */
  answerSelector: "[data-assistant-markdown-root]",
  welcomeText: "Where should we begin?",
  /** Typing right after load loses the first characters. */
  settleMs: 800,
  pollMs: 1000,
  /** Done when the answer is longer than minChars and unchanged for stableReads polls in a row. */
  minChars: 200,
  stableReads: 3,
  /** A sent prompt still showing the welcome screen after this long gets sent once more. */
  resendAfterMs: 3000,
  timeoutMs: 120_000,
  /** Google sign-in (One Tap) script: only slows the page and opens popups. */
  blockUrls: ["accounts.google.com/gsi", "accounts.google.com/o/oauth2"],
} as const;

/** Snapshot read every poll: answer count, last answer length, welcome screen still showing. */
const SNAPSHOT_JS = `(() => {
  const roots = document.querySelectorAll(${JSON.stringify(CHATGPT_RECIPE.answerSelector)});
  const el = roots[roots.length - 1];
  const len = el ? (el.innerText || '').trim().length : 0;
  const welcome = (document.body && document.body.innerText || '').includes(${JSON.stringify(CHATGPT_RECIPE.welcomeText)});
  return { count: roots.length, len, welcome };
})()`;

/** Final read of the last answer: text, markdown-ish text, headings, links (hrefs kept as-is, utm included). */
const EXTRACT_JS = `(() => {
  const roots = document.querySelectorAll(${JSON.stringify(CHATGPT_RECIPE.answerSelector)});
  const el = roots[roots.length - 1];
  if (!el) return null;
  const out = [];
  const inline = (n) => {
    if (n.nodeType === 3) return n.textContent.replace(/\\s+/g, ' ');
    if (n.nodeType !== 1) return '';
    const t = n.tagName;
    if (t === 'SCRIPT' || t === 'STYLE' || t === 'BUTTON' || t === 'SVG') return '';
    const inner = Array.from(n.childNodes).map(inline).join('');
    if (t === 'A' && n.href) return inner.trim() ? '[' + inner.trim() + '](' + n.href + ')' : '';
    if ((t === 'STRONG' || t === 'B') && inner.trim()) return '**' + inner.trim() + '**';
    if ((t === 'EM' || t === 'I') && inner.trim()) return '*' + inner.trim() + '*';
    if (t === 'CODE') return '\`' + inner + '\`';
    if (t === 'BR') return '\\n';
    return inner;
  };
  const block = (n, depth) => {
    if (n.nodeType === 3) { if (n.textContent.trim()) out.push(n.textContent.trim()); return; }
    if (n.nodeType !== 1) return;
    const t = n.tagName;
    if (t === 'SCRIPT' || t === 'STYLE' || t === 'BUTTON') return;
    if (/^H[1-6]$/.test(t)) { const x = inline(n).trim(); if (x) out.push('#'.repeat(+t[1]) + ' ' + x); return; }
    if (t === 'P' || t === 'BLOCKQUOTE') { const x = inline(n).trim(); if (x) out.push((t === 'BLOCKQUOTE' ? '> ' : '') + x); return; }
    if (t === 'PRE') { out.push('\`\`\`\\n' + n.innerText.trim() + '\\n\`\`\`'); return; }
    if (t === 'HR') { out.push('---'); return; }
    if (t === 'UL' || t === 'OL') {
      let i = 0;
      for (const li of n.children) {
        if (li.tagName !== 'LI') continue;
        i++;
        const own = Array.from(li.childNodes).filter((k) => !(k.nodeType === 1 && (k.tagName === 'UL' || k.tagName === 'OL'))).map(inline).join('').trim();
        if (own) out.push('  '.repeat(depth) + (t === 'OL' ? i + '. ' : '- ') + own);
        for (const sub of li.children) if (sub.tagName === 'UL' || sub.tagName === 'OL') block(sub, depth + 1);
      }
      return;
    }
    if (t === 'TABLE') {
      const rows = Array.from(n.querySelectorAll('tr')).map((tr) => '| ' + Array.from(tr.children).map((c) => inline(c).trim().replace(/\\|/g, '/')).join(' | ') + ' |');
      if (rows.length) { const cols = (rows[0].match(/\\|/g) || []).length - 1; rows.splice(1, 0, '|' + ' --- |'.repeat(Math.max(1, cols))); out.push(rows.join('\\n')); }
      return;
    }
    const kids = Array.from(n.childNodes);
    const hasBlock = kids.some((k) => k.nodeType === 1 && /^(DIV|P|H[1-6]|UL|OL|TABLE|PRE|BLOCKQUOTE|SECTION|HR)$/.test(k.tagName));
    if (!hasBlock) { const x = inline(n).trim(); if (x) out.push(x); return; }
    for (const k of kids) block(k, depth);
  };
  block(el, 0);
  const headings = Array.from(el.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) => (h.innerText || '').trim()).filter(Boolean);
  const links = Array.from(el.querySelectorAll('a[href]')).map((a) => ({ url: a.href, text: (a.innerText || '').trim(), title: a.getAttribute('title') || a.getAttribute('aria-label') || '' })).filter((l) => /^https?:/.test(l.url));
  return { text: (el.innerText || '').trim(), markdown: out.join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim(), headings, links };
})()`;

export interface ChatgptPageResult {
  text: string;
  markdown: string;
  headings: string[];
  links: { url: string; text?: string; title?: string }[];
  complete: boolean;
  resent: boolean;
  answerMs: number;
}

/** Drive one prompt on an open page. Exported for tests (fake page). */
export async function askChatgptOnPage(page: any, query: string, signal?: AbortSignal, recipe = CHATGPT_RECIPE): Promise<ChatgptPageResult> {
  const started = Date.now();
  await page.goto(recipe.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  const input = page.locator(recipe.inputSelector).first();
  await input.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForTimeout(recipe.settleMs);
  const send = async (typeText: boolean) => {
    await input.click({ timeout: 10_000 });
    // One insertText call (no per-key typing): fast and keeps the whole prompt.
    if (typeText) await page.keyboard.insertText(query);
    await page.keyboard.press("Enter");
  };
  await send(true);
  const sentAt = Date.now();
  let resent = false;
  let last = -1;
  let stable = 0;
  let complete = false;
  const deadline = started + recipe.timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await page.waitForTimeout(recipe.pollMs);
    const snap = (await page.evaluate(SNAPSHOT_JS)) as { count: number; len: number; welcome: boolean };
    if (!resent && snap.count === 0 && snap.welcome && Date.now() - sentAt >= recipe.resendAfterMs) {
      // Prompt swallowed (still on the welcome screen): send once more, retyping only if the box is empty.
      const leftover = String((await input.innerText().catch(() => "")) || (await input.inputValue().catch(() => "")) || "").trim();
      await send(!leftover);
      resent = true;
      continue;
    }
    if (snap.len > recipe.minChars && snap.len === last) {
      stable++;
      if (stable >= recipe.stableReads) {
        complete = true;
        break;
      }
    } else stable = 0;
    last = snap.len;
  }
  const got = (await page.evaluate(EXTRACT_JS)) as Omit<ChatgptPageResult, "complete" | "resent" | "answerMs"> | null;
  if (!got || !got.text) throw new Error(`steel chatgpt: ${Math.round(recipe.timeoutMs / 1000)}s 内没拿到回答${resent ? "（已重发一次）" : ""}`);
  return { ...got, complete, resent, answerMs: Date.now() - sentAt };
}

export function citationsFrom(links: ChatgptPageResult["links"]): AiCitation[] {
  const seen = new Set<string>();
  const out: AiCitation[] = [];
  for (const l of links) {
    if (!l.url || seen.has(l.url)) continue;
    let host = "";
    try {
      host = new URL(l.url).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    if (host === "chatgpt.com" || host.endsWith(".openai.com") || host === "openai.com") continue;
    seen.add(l.url);
    const title = (l.title || l.text || "").trim();
    out.push({ url: l.url, ...(title ? { title } : {}), domain: host, index: out.length + 1 });
  }
  return out;
}

export async function steelChatgptAnswer(input: AiInput, ctx: EngineContext): Promise<AiOutcome> {
  if (input.platform !== "chatgpt") throw new Error(`steel: 只支持 chatgpt，收到 ${input.platform}`);
  if (!resolveActiveEntries("steel", ctx).length) throw new NeedsKeyError("steel", STEEL_SIGNUP);
  const limit = maxConcurrentOf(ctx);
  return runWithKeyEntries("steel", ctx, { retryStatuses: [401, 402, 403, 429] }, (slot) =>
    withSteelSlot(slot.tag ?? "steel", limit, ctx.signal, async () => {
      const res = await runSteelSession(
        slot,
        // No proxy for ChatGPT (works logged-out from Steel's own IPs); session capped at 3 min of billing.
        { timeoutMs: 180_000, blockHeavy: true, blockUrlSubstrings: [...CHATGPT_RECIPE.blockUrls] },
        ctx.signal,
        (page) => askChatgptOnPage(page, input.query, ctx.signal),
      );
      const r = res.value;
      const cost = await steelSessionCost(slot, res.sessionId);
      const citations = citationsFrom(r.links);
      return {
        answer: r.text,
        answerMarkdown: r.markdown || r.text,
        citations,
        platform: "chatgpt",
        complete: r.complete,
        ...(r.complete ? {} : { truncated: true, truncatedReason: `回答在 ${Math.round(CHATGPT_RECIPE.timeoutMs / 1000)}s 内仍在变化，可能没写完` }),
        sources: [...new Set(citations.map((c) => c.domain!).filter(Boolean))],
        ...(r.headings.length ? { headings: r.headings } : {}),
        fetchedAt: new Date().toISOString(),
        ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
      };
    }),
  );
}
