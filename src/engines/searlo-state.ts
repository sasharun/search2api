import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, withFileLock } from "../persistence.js";

/**
 * Small persisted state for Searlo keys (keyed by a hash of the key, never the key itself):
 * - the local AI answer counter per UTC day (Searlo has no endpoint for it; accounts that never
 *   bought credits get 20 AI answers per UTC day across all engines),
 * - a cool-down until the daily reset after an upstream daily-cap 429,
 * - the latest balance read from X-Credits-Remaining / X-Credits-Deducted response headers
 *   (more current than /credit/balance, which lags).
 * Without initSearloState() (tests, library use) the state lives in memory only.
 */

export const DEFAULT_AI_DAILY_LIMIT = 20;

export interface SearloKeyState {
  day?: string;
  aiUsed?: number;
  aiCoolUntil?: number;
  balance?: { remaining: number; deducted?: number; at: number };
}

interface StateFile {
  version: 1;
  keys: Record<string, SearloKeyState>;
}

let stateFile: string | undefined;
let memory: StateFile = { version: 1, keys: {} };

export function initSearloState(file: string | undefined): void {
  stateFile = file;
  memory = { version: 1, keys: {} };
}

export function searloStateFile(): string | undefined {
  return stateFile;
}

export function searloKeyHash(key: string): string {
  return createHash("sha256").update(`searlo:${key}`).digest("hex").slice(0, 16);
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function readFile(): StateFile {
  if (!stateFile) return memory;
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (raw && typeof raw === "object" && raw.keys && typeof raw.keys === "object") return { version: 1, keys: raw.keys };
  } catch {
    /* missing or unreadable: start empty */
  }
  return { version: 1, keys: {} };
}

/** Day-rolled copy of one key's state (counter resets at 00:00 UTC). */
function rolled(s: SearloKeyState | undefined, now: number): SearloKeyState {
  const out: SearloKeyState = { ...(s ?? {}) };
  if (out.day !== utcDay(now)) {
    out.day = utcDay(now);
    out.aiUsed = 0;
  }
  if (out.aiCoolUntil && out.aiCoolUntil <= now) delete out.aiCoolUntil;
  return out;
}

export function getSearloKeyState(key: string, now = Date.now()): SearloKeyState {
  return rolled(readFile().keys[searloKeyHash(key)], now);
}

/** Read-modify-write one key's state under the file lock (shared by all search2api processes). */
export function updateSearloKeyState<T>(key: string, fn: (s: SearloKeyState) => T, now = Date.now()): T {
  const apply = (): T => {
    const st = readFile();
    const h = searloKeyHash(key);
    const s = rolled(st.keys[h], now);
    const result = fn(s);
    st.keys[h] = s;
    if (stateFile) atomicWriteFile(stateFile, JSON.stringify(st, null, 2) + "\n");
    else memory = st;
    return result;
  };
  if (!stateFile) return apply();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  try {
    return withFileLock(stateFile, apply, 3000);
  } catch (err) {
    // Never fail a paid request because the state file is locked/unwritable.
    console.error(`[search2api] searlo state not saved: ${(err as Error).message}`);
    return fn(rolled(readFile().keys[searloKeyHash(key)], now));
  }
}

/** Effective daily AI limit of a key: undefined -> default 20; 0 / null -> unlimited (null). */
export function aiLimitOf(entry: { aiDailyLimit?: number | null }): number | null {
  const v = entry.aiDailyLimit;
  if (v === null || v === 0) return null;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
  return DEFAULT_AI_DAILY_LIMIT;
}

/** Record a fresher balance from response headers. */
export function recordHeaderBalance(key: string, headers: Headers | undefined, now = Date.now()): { remaining?: number; deducted?: number } {
  if (!headers || typeof headers.get !== "function") return {};
  const num = (v: string | null): number | undefined => {
    if (v === null || v.trim() === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const remaining = num(headers.get("x-credits-remaining"));
  const deducted = num(headers.get("x-credits-deducted"));
  if (remaining !== undefined) {
    updateSearloKeyState(key, (s) => {
      s.balance = { remaining, ...(deducted !== undefined ? { deducted } : {}), at: now };
    }, now);
  }
  return { remaining, deducted };
}
