/**
 * Per-day JSONL history archive (game-agnostic).
 *
 * Layout under `<root>`:
 *
 *   index.json                     summary of every known day
 *   day-0001/
 *     day.json                     day manifest/summary (same shape as index entry)
 *     trace.jsonl                  self-contained replay stream: first line
 *                      `{"type":"meta",...}` then interleaved `sample` / `event` lines
 *   day-0002/ ...
 *
 * The archive only appends records; games / recorders decide what records to
 * write and when a day rolls over. Writes are synchronous and line-oriented so
 * a live server can append from tick hooks without touching the event loop.
 * History is an observability aid: damaged indexes are rebuilt from day
 * directories instead of failing startup, and write errors are reported through
 * `onError` rather than thrown.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const HISTORY_FORMAT_VERSION = 1;

export interface HistoryDayEntry {
  day: number;
  /** Directory name relative to the archive root, e.g. `day-0001`. */
  dir: string;
  startTick: number;
  endTick: number | null;
  startMinuteOfDay: number | null;
  endMinuteOfDay: number | null;
  weekday: number | null;
  closed: boolean;
  samples: number;
  events: number;
  openedAt: number;
  closedAt: number | null;
  summary: Record<string, unknown> | null;
}

export interface HistoryIndexFile {
  type: "history-index";
  version: number;
  worldId: string;
  gameId: string;
  updatedAt: number;
  days: HistoryDayEntry[];
}

export interface DailyArchiveOptions {
  /** Directory for this world's history (already includes the worldId). */
  root: string;
  worldId: string;
  gameId: string;
  /** Wall clock used for openedAt/closedAt/updatedAt (default Date.now). */
  now?: () => number;
  /** Keep at most this many day directories (oldest closed days pruned). 0 = unlimited. */
  retentionDays?: number;
  onError?: (context: string, error: unknown) => void;
}

export interface BeginDayInput {
  day: number;
  startTick: number;
  startMinuteOfDay?: number | null;
  weekday?: number | null;
  /** Meta line content (must serialize to a plain object; `type:"meta"` added if missing). */
  meta: Record<string, unknown>;
}

export interface CloseDayOptions {
  endTick?: number | null;
  endMinuteOfDay?: number | null;
  summary?: Record<string, unknown> | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dayDirName(day: number): string {
  return `day-${String(day).padStart(4, "0")}`;
}

function isDayEntry(value: unknown): value is HistoryDayEntry {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.day === "number" &&
    Number.isInteger(value.day) &&
    value.day >= 1 &&
    typeof value.dir === "string" &&
    value.dir.length > 0 &&
    typeof value.startTick === "number" &&
    Number.isFinite(value.startTick) &&
    typeof value.closed === "boolean" &&
    typeof value.samples === "number" &&
    typeof value.events === "number"
  );
}

function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/**
 * Synchronous per-day JSONL archive writer. One instance owns one world's
 * history directory and at most one open day at a time.
 */
export class DailyHistoryArchive {
  readonly root: string;
  readonly worldId: string;
  readonly gameId: string;

  private readonly now: () => number;
  private readonly retentionDays: number;
  private readonly onError: ((context: string, error: unknown) => void) | undefined;
  private readonly entries = new Map<number, HistoryDayEntry>();
  private currentDayValue: number | null = null;
  private fd: number | null = null;
  private dirty = false;

  constructor(options: DailyArchiveOptions) {
    if (!isPlainObject(options)) {
      throw new Error("DailyHistoryArchive: options must be an object");
    }
    if (typeof options.root !== "string" || options.root.trim().length === 0) {
      throw new Error("DailyHistoryArchive: root must be a non-empty path");
    }
    if (typeof options.worldId !== "string" || options.worldId.length === 0) {
      throw new Error("DailyHistoryArchive: worldId must be a non-empty string");
    }
    if (typeof options.gameId !== "string" || options.gameId.length === 0) {
      throw new Error("DailyHistoryArchive: gameId must be a non-empty string");
    }
    const retention = options.retentionDays ?? 0;
    if (!Number.isInteger(retention) || retention < 0) {
      throw new Error(
        `DailyHistoryArchive: retentionDays must be a non-negative integer, got ${String(retention)}`,
      );
    }
    if (options.onError !== undefined && typeof options.onError !== "function") {
      throw new Error("DailyHistoryArchive: onError must be a function");
    }
    this.root = options.root;
    this.worldId = options.worldId;
    this.gameId = options.gameId;
    this.now = options.now ?? Date.now;
    this.retentionDays = retention;
    this.onError = options.onError;

    mkdirSync(this.root, { recursive: true });
    this.loadIndex();
  }

  get currentDay(): number | null {
    return this.currentDayValue;
  }

  /** Current day entries in ascending day order (copies). */
  listDays(): HistoryDayEntry[] {
    return [...this.entries.values()]
      .sort((a, b) => a.day - b.day)
      .map((entry) => ({ ...entry, summary: entry.summary ? { ...entry.summary } : null }));
  }

  getDay(day: number): HistoryDayEntry | null {
    const entry = this.entries.get(day);
    return entry === undefined ? null : { ...entry, summary: entry.summary ? { ...entry.summary } : null };
  }

  /** Latest day present on disk (or currently open), or null. */
  latestDay(): number | null {
    let latest: number | null = this.currentDayValue;
    for (const day of this.entries.keys()) {
      if (latest === null || day > latest) latest = day;
    }
    return latest;
  }

  /**
   * Open (or resume) a day directory. If another day is still open it is
   * closed first. Writes the `meta` line to a new/empty `trace.jsonl`.
   */
  beginDay(input: BeginDayInput): HistoryDayEntry {
    if (!isPlainObject(input) || !Number.isInteger(input.day) || input.day < 1) {
      throw new Error("DailyHistoryArchive.beginDay: day must be a positive integer");
    }
    if (!Number.isFinite(input.startTick)) {
      throw new Error("DailyHistoryArchive.beginDay: startTick must be a finite number");
    }
    if (!isPlainObject(input.meta)) {
      throw new Error("DailyHistoryArchive.beginDay: meta must be an object");
    }
    if (this.currentDayValue === input.day) {
      const existing = this.entries.get(input.day);
      if (existing !== undefined) return { ...existing };
    }
    if (this.currentDayValue !== null) {
      this.closeDay(this.currentDayValue, { endTick: input.startTick });
    }

    const dir = dayDirName(input.day);
    const dayDir = join(this.root, dir);
    mkdirSync(dayDir, { recursive: true });
    const tracePath = join(dayDir, "trace.jsonl");
    const traceSize = existsSync(tracePath) ? statSync(tracePath).size : 0;
    const isNewFile = traceSize === 0;

    let entry = this.entries.get(input.day);
    if (entry === undefined) {
      entry = {
        day: input.day,
        dir,
        startTick: input.startTick,
        endTick: null,
        startMinuteOfDay: input.startMinuteOfDay ?? null,
        endMinuteOfDay: null,
        weekday: input.weekday ?? null,
        closed: false,
        samples: 0,
        events: 0,
        openedAt: this.now(),
        closedAt: null,
        summary: null,
      };
      this.entries.set(input.day, entry);
    } else {
      entry.closed = false;
      entry.closedAt = null;
      if (isNewFile) {
        entry.startTick = input.startTick;
        entry.startMinuteOfDay = input.startMinuteOfDay ?? null;
        entry.weekday = input.weekday ?? null;
      }
    }

    if (isNewFile) {
      // Count lines already present? File is new/empty so counts reset.
      entry.samples = 0;
      entry.events = 0;
      entry.endTick = null;
      entry.endMinuteOfDay = null;
    } else {
      // Resuming an existing day stream: rebuild counts from the file so the
      // index stays accurate across restarts.
      const existing = this.scanTraceFile(tracePath);
      entry.samples = existing.samples;
      entry.events = existing.events;
      if (existing.lastTick !== null) entry.endTick = existing.lastTick;
      if (existing.lastMinuteOfDay !== null) entry.endMinuteOfDay = existing.lastMinuteOfDay;
    }

    if (isNewFile) {
      const metaLine = { ...input.meta };
      if (metaLine.type === undefined) metaLine.type = "meta";
      appendFileSync(tracePath, `${JSON.stringify(metaLine)}\n`, "utf8");
    } else {
      // Verify the first non-empty line is a meta record; if the file is a
      // truncated/corrupt partial line, do not append to garbage.
      const first = this.firstLine(tracePath);
      if (first === null) {
        const metaLine = { ...input.meta };
        if (metaLine.type === undefined) metaLine.type = "meta";
        appendFileSync(tracePath, `${JSON.stringify(metaLine)}\n`, "utf8");
        entry.samples = 0;
        entry.events = 0;
      }
    }

    this.fd = openSync(tracePath, "a");
    this.currentDayValue = input.day;
    this.dirty = true;
    this.flushMeta();
    this.prune();
    return { ...entry, summary: entry.summary ? { ...entry.summary } : null };
  }

  private firstLine(path: string): string | null {
    try {
      const text = readFileSync(path, "utf8");
      const idx = text.indexOf("\n");
      const line = (idx === -1 ? text : text.slice(0, idx)).trim();
      return line.length > 0 ? line : null;
    } catch {
      return null;
    }
  }

  private scanTraceFile(path: string): {
    samples: number;
    events: number;
    lastTick: number | null;
    lastMinuteOfDay: number | null;
  } {
    const result = {
      samples: 0,
      events: 0,
      lastTick: null as number | null,
      lastMinuteOfDay: null as number | null,
    };
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return result;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      if (parsed.type === "sample") result.samples += 1;
      else if (parsed.type === "event") result.events += 1;
      else continue;
      if (typeof parsed.tick === "number" && Number.isFinite(parsed.tick)) {
        result.lastTick = parsed.tick;
      }
      if (typeof parsed.minuteOfDay === "number" && Number.isFinite(parsed.minuteOfDay)) {
        result.lastMinuteOfDay = parsed.minuteOfDay;
      }
    }
    return result;
  }

  /**
   * Append one record to the current day's `trace.jsonl`. Returns false (and
   * reports via onError) when no day is open or the write fails.
   */
  append(record: Record<string, unknown>): boolean {
    if (this.currentDayValue === null || this.fd === null) {
      this.report("append", new Error("no day is currently open"));
      return false;
    }
    const entry = this.entries.get(this.currentDayValue);
    if (entry === undefined) {
      this.report("append", new Error("current day entry is missing"));
      return false;
    }
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch (error) {
      this.report("append", error);
      return false;
    }
    try {
      const buffer = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        const written = writeSync(this.fd, buffer, offset, buffer.length - offset);
        if (written <= 0) throw new Error("short write");
        offset += written;
      }
    } catch (error) {
      this.report("append", error);
      return false;
    }
    if (record.type === "sample") entry.samples += 1;
    else if (record.type === "event") entry.events += 1;
    if (typeof record.tick === "number" && Number.isFinite(record.tick)) {
      entry.endTick = record.tick;
    }
    if (typeof record.minuteOfDay === "number" && Number.isFinite(record.minuteOfDay)) {
      entry.endMinuteOfDay = record.minuteOfDay;
    }
    this.dirty = true;
    return true;
  }

  /** Write pending day.json + index.json changes (no-op when clean). */
  flushMeta(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const updatedAt = this.now();
    try {
      if (this.currentDayValue !== null) {
        const entry = this.entries.get(this.currentDayValue);
        if (entry !== undefined) {
          writeFileAtomic(join(this.root, entry.dir, "day.json"), `${JSON.stringify(entry)}\n`);
        }
      }
      const index: HistoryIndexFile = {
        type: "history-index",
        version: HISTORY_FORMAT_VERSION,
        worldId: this.worldId,
        gameId: this.gameId,
        updatedAt,
        days: this.listDays(),
      };
      writeFileAtomic(join(this.root, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
    } catch (error) {
      this.report("flushMeta", error);
    }
  }

  /** Finalize a day (closed=true), flush metadata and optionally prune old days. */
  closeDay(day: number, options: CloseDayOptions = {}): HistoryDayEntry | null {
    const entry = this.entries.get(day);
    if (entry === undefined) return null;
    if (options.endTick !== undefined && options.endTick !== null) {
      entry.endTick = options.endTick;
    }
    if (options.endMinuteOfDay !== undefined && options.endMinuteOfDay !== null) {
      entry.endMinuteOfDay = options.endMinuteOfDay;
    }
    if (options.summary !== undefined) entry.summary = options.summary;
    entry.closed = true;
    entry.closedAt = this.now();
    if (this.currentDayValue === day) {
      this.closeFd();
      this.currentDayValue = null;
    }
    this.dirty = true;
    this.flushMeta();
    try {
      writeFileAtomic(join(this.root, entry.dir, "day.json"), `${JSON.stringify(entry)}\n`);
    } catch (error) {
      this.report("closeDay", error);
    }
    this.prune();
    return { ...entry };
  }

  /** Close the file handle without closing the day; flushes metadata. */
  close(): void {
    this.closeFd();
    this.flushMeta();
  }

  private closeFd(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch (error) {
      this.report("close", error);
    }
    this.fd = null;
  }

  private prune(): void {
    if (this.retentionDays <= 0) return;
    const sorted = [...this.entries.values()].sort((a, b) => a.day - b.day);
    if (sorted.length <= this.retentionDays) return;
    const excess = sorted.length - this.retentionDays;
    const removable = sorted.filter(
      (entry) => entry.closed && entry.day !== this.currentDayValue,
    );
    let removed = 0;
    for (const entry of removable) {
      if (removed >= excess) break;
      this.entries.delete(entry.day);
      try {
        rmSync(join(this.root, entry.dir), { recursive: true, force: true });
      } catch (error) {
        this.report("prune", error);
      }
      removed += 1;
    }
    if (removed > 0) {
      this.dirty = true;
      this.flushMeta();
    }
  }

  private loadIndex(): void {
    const indexPath = join(this.root, "index.json");
    let loaded = false;
    if (existsSync(indexPath)) {
      try {
        const parsed = readJson(indexPath);
        if (
          isPlainObject(parsed) &&
          Array.isArray(parsed.days) &&
          parsed.days.every(isDayEntry)
        ) {
          for (const raw of parsed.days as HistoryDayEntry[]) {
            if (raw.dir !== dayDirName(raw.day)) continue;
            if (!existsSync(join(this.root, raw.dir))) continue;
            this.entries.set(raw.day, {
              ...raw,
              summary: isPlainObject(raw.summary) ? { ...raw.summary } : null,
            });
          }
          loaded = true;
        } else {
          this.report("loadIndex", new Error("index.json has an invalid shape; rebuilding"));
        }
      } catch (error) {
        this.report("loadIndex", error);
      }
    }

    // Merge any day directories not present in the index (e.g. crash between
    // day.json write and index flush, or a corrupt/missing index).
    let scanned = 0;
    try {
      for (const name of readdirSync(this.root)) {
        const match = /^day-(\d+)$/.exec(name);
        if (match === null) continue;
        const day = Number(match[1]);
        if (!Number.isInteger(day) || day < 1) continue;
        if (isDayEntry(this.entries.get(day))) continue;
        const dayJsonPath = join(this.root, name, "day.json");
        let entry: HistoryDayEntry | null = null;
        if (existsSync(dayJsonPath)) {
          try {
            const parsed = readJson(dayJsonPath);
            if (isDayEntry(parsed) && parsed.day === day && parsed.dir === name) {
              entry = { ...parsed, summary: isPlainObject(parsed.summary) ? { ...parsed.summary } : null };
            }
          } catch (error) {
            this.report("loadDay", error);
          }
        }
        if (entry === null) {
          const tracePath = join(this.root, name, "trace.jsonl");
          if (!existsSync(tracePath)) continue;
          const scannedTrace = this.scanTraceFile(tracePath);
          entry = {
            day,
            dir: name,
            startTick: 0,
            endTick: scannedTrace.lastTick,
            startMinuteOfDay: null,
            endMinuteOfDay: scannedTrace.lastMinuteOfDay,
            weekday: null,
            closed: true,
            samples: scannedTrace.samples,
            events: scannedTrace.events,
            openedAt: 0,
            closedAt: null,
            summary: null,
          };
        }
        this.entries.set(day, entry);
        scanned += 1;
      }
    } catch (error) {
      this.report("scan", error);
    }
    if (!loaded || scanned > 0) {
      this.dirty = true;
      this.flushMeta();
    }
  }

  private report(context: string, error: unknown): void {
    if (this.onError !== undefined) {
      try {
        this.onError(context, error);
      } catch {
        // never let logging failures escape
      }
    }
  }
}
