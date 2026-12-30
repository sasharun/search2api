#!/usr/bin/env node
/**
 * Writes a ready-to-run copy of the build to build/, in the given language:
 *
 *   node scripts/localize.mjs [zh|en|…] [--strict] [--missing]
 *
 * The UI and the messages are written in Chinese, directly in the code, and stay that way. For any
 * other language every Chinese text in dist/ and static/ is replaced by its entry in
 * locales/<language>.json. A text without an entry stays Chinese and is reported; --strict makes that
 * an error, --missing prints the texts as JSON.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "acorn";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { strict: { type: "boolean" }, missing: { type: "boolean" } },
});
const locale = positionals[0] ?? "zh";
const root = fileURLToPath(new URL("../", import.meta.url));
const out = path.join(root, "build");
const localeFile = path.join(root, "locales", `${locale}.json`);
if (locale !== "zh" && !existsSync(localeFile)) throw new Error(`No translation for "${locale}" (${localeFile})`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const item of ["dist", "static", "docs/assets/brand", "package.json"]) cpSync(path.join(root, item), path.join(out, item), { recursive: true });
if (locale === "zh") process.exit();

const messages = JSON.parse(readFileSync(localeFile, "utf8"));
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const missing = new Set();
const used = new Set();

/**
 * Text runs between markup, quotes and line breaks. Chinese needs no spaces around values and its
 * wide punctuation includes them; other languages need both. `joinStart` / `joinEnd` tell that a
 * template value touches this chunk.
 */
const translate = (text, joinStart = false, joinEnd = false) =>
  text.replace(/(?:(?!\\n)[^<>"\n])+/g, (run, offset) => {
    if (!CJK.test(run)) return run;
    let [, lead, key, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(run);
    if (!Object.hasOwn(messages, key)) {
      missing.add(key);
      return run;
    }
    used.add(key);
    const message = messages[key];
    if (!message) return joinStart && joinEnd && run === text ? " " : "";
    if (key.startsWith("（") || (joinStart && offset === 0 && /^(?!s\b|m\b)[\w(·—]/.test(message))) lead ||= " ";
    if (/[：，；]$/.test(key) || (joinEnd && offset + run.length === text.length && /[\w:,;·]$/.test(message))) trail ||= " ";
    return lead + message + trail;
  });

/** String literals, template chunks and regular expressions; comments stay as they are. */
function* literals(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) yield* literals(child);
    return;
  }
  if (node.type === "Literal" && (typeof node.value === "string" || node.regex)) {
    yield node;
    return;
  }
  if (node.type === "TemplateLiteral") {
    for (const [i, chunk] of node.quasis.entries()) yield { ...chunk, joinStart: i > 0, joinEnd: !chunk.tail };
    yield* literals(node.expressions);
    return;
  }
  for (const [key, child] of Object.entries(node)) if (key !== "type") yield* literals(child);
}

function translateScript(source, sourceType) {
  const edits = [];
  for (const node of literals(parse(source, { ecmaVersion: "latest", sourceType }))) {
    const raw = source.slice(node.start, node.end);
    if (!CJK.test(raw)) continue;
    const text =
      node.type === "TemplateElement"
        ? translate(raw, node.joinStart, node.joinEnd)
        : raw[0] + translate(raw.slice(1, -1)) + raw.at(-1);
    edits.push([node.start, node.end, text]);
  }
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) source = source.slice(0, start) + text + source.slice(end);
  parse(source, { ecmaVersion: "latest", sourceType });
  return source;
}

const edit = (file, fn) => writeFileSync(path.join(out, file), fn(readFileSync(path.join(out, file), "utf8")));
for (const entry of readdirSync(path.join(out, "dist"), { recursive: true }))
  if (entry.endsWith(".js")) edit(path.join("dist", entry), (s) => translateScript(s, "module"));
// Dates follow the language of the browser instead of zh-CN.
edit("static/app.js", (s) => translateScript(s, "script").replaceAll('"zh-CN"', "undefined"));
edit("static/research-data.json", (s) => JSON.stringify(JSON.parse(translate(s))));
edit("static/index.html", (s) => translate(s).replace('lang="zh-CN"', `lang="${locale}"`));
edit("dist/web/security.js", (s) => s.replace('lang="zh"', `lang="${locale}"`));

if (options.missing) console.log(JSON.stringify([...missing], null, 1));
const unused = Object.keys(messages).filter((key) => !used.has(key));
if (unused.length) console.error(`${unused.length} unused translations: ${unused.slice(0, 5).join(" | ")}`);
console.error(`${used.size} texts translated to "${locale}", ${missing.size} missing`);
if (missing.size && options.strict) process.exitCode = 1;
