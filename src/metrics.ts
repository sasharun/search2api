import fs from "node:fs";
import { atomicWriteFile } from "./persistence.js";
import type { HistoryRecord } from "./types.js";

/**
 * Lightweight request metrics for the monitor page.
 *
 * Every finished search / fetch / serp call is folded into an hourly bucket
 * (UTC hour key "YYYY-MM-DDTHH"). Buckets keep counts, latency sums, a coarse
 * latency histogram (for P50/P95) and per-kind / per-engine cells. 31 days
 * are retained, so the file stays small (a few hundred KB at most).
 * Writes are debounced; the in-memory copy is the source of truth while the
 * process runs.
 */

const BINS = [100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000, 8000, 10000, 15000, 20000, 30000, 60000, 120000];
const RETAIN_HOURS = 31 * 24;
const HOUR = 3_600_000;

interface Cell { n: number; ok: number; err: number; ms: number }
interface Bucket extends Cell {
  failover: number;
  max: number;
  hist: number[];
  kinds: Record<string, Cell>;
  engines: Record<string, Cell>;
}
type MetricsFile = Record<string, Bucket>;

export type MonitorRange = "24h" | "7d" | "30d";
const RANGE: Record<MonitorRange, { hours: number; step: number }> = {
  "24h": { hours: 24, step: 1 },
  "7d": { hours: 7 * 24, step: 6 },
  "30d": { hours: 30 * 24, step: 24 },
};

export interface CellOut { n: number; ok: number; err: number; avgMs: number; successRate: number }
export interface MonitorSummary {
  range: MonitorRange;
  stepHours: number;
  generatedAt: string;
  summary: CellOut & { failover: number; p50: number; p95: number; lastHour: number; lastHourErr: number };
  series: Array<{ t: string; n: number; ok: number; err: number; avgMs: number }>;
  kinds: Record<string, CellOut>;
  engines: Array<CellOut & { id: string }>;
}

const emptyCell = (): Cell => ({ n: 0, ok: 0, err: 0, ms: 0 });
const emptyBucket = (): Bucket => ({ ...emptyCell(), failover: 0, max: 0, hist: BINS.map(() => 0), kinds: {}, engines: {} });
const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);
const keyMs = (key: string) => Date.parse(`${key}:00:00.000Z`);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

function addCell(c: Cell, ok: boolean, ms: number): void {
  c.n += 1;
  if (ok) c.ok += 1; else c.err += 1;
  c.ms += ms;
}
function mergeCell(into: Cell, c: Cell): void {
  into.n += c.n; into.ok += c.ok; into.err += c.err; into.ms += c.ms;
}
function out(c: Cell): CellOut {
  return { n: c.n, ok: c.ok, err: c.err, avgMs: c.n ? Math.round(c.ms / c.n) : 0, successRate: c.n ? Math.round((c.ok / c.n) * 1000) / 10 : 0 };
}
function cleanCell(raw: unknown): Cell {
  const r = (raw ?? {}) as Record<string, unknown>;
  return { n: num(r.n), ok: num(r.ok), err: num(r.err), ms: num(r.ms) };
}

export class MetricsStore {
  private data: MetricsFile = {};
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(private readonly file: string, backfillFrom?: string) {
    const existed = this.load();
    if (!existed && backfillFrom) this.backfill(backfillFrom);
    process.once("exit", () => this.flush());
  }

  private load(): boolean {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k) || !v || typeof v !== "object") continue;
        const b = v as Record<string, unknown>;
        const bucket: Bucket = { ...cleanCell(b), failover: num(b.failover), max: num(b.max), hist: BINS.map((_, i) => num((b.hist as unknown[] | undefined)?.[i])), kinds: {}, engines: {} };
        for (const [name, c] of Object.entries((b.kinds ?? {}) as Record<string, unknown>)) bucket.kinds[name] = cleanCell(c);
        for (const [name, c] of Object.entries((b.engines ?? {}) as Record<string, unknown>)) bucket.engines[name] = cleanCell(c);
        this.data[k] = bucket;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** First start after upgrading: seed the buckets from the request history ring buffer. */
  private backfill(historyFile: string): void {
    try {
      const entries = JSON.parse(fs.readFileSync(historyFile, "utf8"));
      if (!Array.isArray(entries)) return;
      for (const e of entries.slice().reverse()) {
        const at = Date.parse(e?.ts);
        if (e && typeof e.kind === "string" && Number.isFinite(at)) this.add(e as HistoryRecord, at);
      }
      if (entries.length) this.schedule();
    } catch {
      /* no history yet */
    }
  }

  private add(e: HistoryRecord, at: number): void {
    const key = hourKey(at);
    const b = (this.data[key] ??= emptyBucket());
    const ms = num(e.ms);
    addCell(b, !!e.ok, ms);
    b.max = Math.max(b.max, ms);
    const bin = BINS.findIndex((edge) => ms <= edge);
    b.hist[bin === -1 ? BINS.length - 1 : bin] += 1;
    addCell((b.kinds[e.kind] ??= emptyCell()), !!e.ok, ms);
    const attempts = Array.isArray(e.attempts) ? e.attempts : [];
    if (attempts.length > 1) b.failover += 1; // at least one engine failed and the router moved on
    if (attempts.length) {
      for (const a of attempts) if (a && typeof a.engine === "string") addCell((b.engines[a.engine] ??= emptyCell()), !!a.ok, num(a.ms));
    } else if (e.engine) {
      addCell((b.engines[e.engine] ??= emptyCell()), !!e.ok, ms);
    }
  }

  record(e: HistoryRecord, at = Date.now()): void {
    try {
      this.add(e, at);
      this.schedule();
    } catch {
      process.stderr.write("search2api: metrics record failed\n");
    }
  }

  private schedule(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 3000);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.dirty) return;
    const cutoff = hourKey(Date.now() - RETAIN_HOURS * HOUR);
    for (const k of Object.keys(this.data)) if (k < cutoff) delete this.data[k];
    try {
      atomicWriteFile(this.file, JSON.stringify(this.data));
      this.dirty = false;
    } catch {
      process.stderr.write("search2api: metrics persistence failed\n");
    }
  }

  /**
   * @param tzOffsetMin browser Date#getTimezoneOffset(), so 6h / 1d slots line up with local midnight.
   */
  summary(range: MonitorRange = "24h", tzOffsetMin = 0, now = Date.now()): MonitorSummary {
    const { hours, step } = RANGE[range] ?? RANGE["24h"];
    const stepMs = step * HOUR;
    const shift = -tzOffsetMin * 60_000; // local = utc + shift
    const curHour = keyMs(hourKey(now));
    const lastSlot = Math.floor((curHour + shift) / stepMs) * stepMs - shift;
    const slots = Math.ceil(hours / step);
    const firstSlot = lastSlot - (slots - 1) * stepMs;

    const total = emptyCell();
    const kinds: Record<string, Cell> = {};
    const engines: Record<string, Cell> = {};
    const hist = BINS.map(() => 0);
    let failover = 0, max = 0;
    const series = Array.from({ length: slots }, (_, i) => ({ t: new Date(firstSlot + i * stepMs).toISOString(), cell: emptyCell() }));

    for (const [k, b] of Object.entries(this.data)) {
      const t = keyMs(k);
      if (t < firstSlot || t > curHour) continue;
      mergeCell(total, b);
      failover += b.failover;
      max = Math.max(max, b.max);
      b.hist.forEach((v, i) => (hist[i] += v));
      for (const [n, c] of Object.entries(b.kinds)) mergeCell((kinds[n] ??= emptyCell()), c);
      for (const [n, c] of Object.entries(b.engines)) mergeCell((engines[n] ??= emptyCell()), c);
      const idx = Math.floor((t - firstSlot) / stepMs);
      if (series[idx]) mergeCell(series[idx].cell, b);
    }

    const pct = (p: number): number => {
      const count = hist.reduce((a, b) => a + b, 0);
      if (!count) return 0;
      let seen = 0;
      for (let i = 0; i < hist.length; i++) {
        seen += hist[i];
        if (seen >= count * p) return Math.min(BINS[i], max || BINS[i]);
      }
      return max;
    };
    const last = this.data[hourKey(now)] ?? emptyBucket();
    const prev = this.data[hourKey(now - HOUR)] ?? emptyBucket();
    // "last hour" = current partial hour + the previous hour weighted by the part not yet elapsed
    const frac = 1 - (now - curHour) / HOUR;
    const lastHour = Math.round(last.n + prev.n * frac);
    const lastHourErr = Math.round(last.err + prev.err * frac);

    return {
      range,
      stepHours: step,
      generatedAt: new Date(now).toISOString(),
      summary: { ...out(total), failover, p50: pct(0.5), p95: pct(0.95), lastHour, lastHourErr },
      series: series.map((s) => ({ t: s.t, n: s.cell.n, ok: s.cell.ok, err: s.cell.err, avgMs: s.cell.n ? Math.round(s.cell.ms / s.cell.n) : 0 })),
      kinds: Object.fromEntries(Object.entries(kinds).map(([k, c]) => [k, out(c)])),
      engines: Object.entries(engines).map(([id, c]) => ({ id, ...out(c) })).sort((a, b) => b.n - a.n),
    };
  }
}
