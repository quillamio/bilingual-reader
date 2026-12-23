/** Local, versioned paragraph checkpoints; pending work is reconstructed from the current document. */
export type CheckpointEntry = { source: string; scope: string; attempts: number; state: "done" | "failed"; text?: string; tag?: string };
type CheckpointUpdate = { source: string; result?: { text: string; tag: string } };
export interface CheckpointBackend { read(key: string): string | undefined; write(key: string, value: string): void; }
const MAX_CHARS = 2_000_000;
export function checkpointIdentity(libraryID: number, itemKey: string, itemID: number): string {
  return `${libraryID || 0}:${itemKey || itemID}`;
}
export class TranslationCheckpoint {
  private readonly key: string;
  private readonly identity: string;
  private readonly scope: string;
  private readonly backend: CheckpointBackend;
  private raw?: string;
  private entries: CheckpointEntry[] = [];
  private positions = new Map<string, number>();
  constructor(backend: CheckpointBackend, identity: string, scope: string) {
    this.backend = backend; this.identity = identity; this.scope = scope;
    this.key = "document." + encodeURIComponent(identity);
  }
  private read(): CheckpointEntry[] {
    const raw = this.backend.read(this.key);
    if (raw === this.raw) return this.entries;
    let entries: CheckpointEntry[] = [];
    try {
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.version === 1 && parsed.identity === this.identity && Array.isArray(parsed.entries)) {
        entries = parsed.entries.filter((e: any) => e && typeof e.source === "string" && typeof e.scope === "string" &&
          Number.isInteger(e.attempts) && e.attempts >= 0 && (e.state === "failed" ||
            (e.state === "done" && typeof e.text === "string" && typeof e.tag === "string")));
      }
    } catch (_) { /* A corrupt record is replaced on the next write. */ }
    this.remember(raw, entries);
    return entries;
  }
  private remember(raw: string | undefined, entries: CheckpointEntry[]): void {
    this.raw = raw;
    this.entries = entries;
    this.positions.clear();
    for (const [index, entry] of entries.entries()) {
      if (entry.scope === this.scope && !this.positions.has(entry.source)) this.positions.set(entry.source, index);
    }
  }
  get(source: string, valid: (text: string) => boolean): CheckpointEntry | undefined {
    const entries = this.read();
    const entry = entries[this.positions.get(source) ?? -1];
    if (entry?.state === "done" && !valid(entry.text || "")) return undefined;
    return entry;
  }
  record(source: string, result?: { text: string; tag: string }): void {
    this.recordMany([{ source, result }]);
  }
  recordMany(updates: readonly CheckpointUpdate[]): void {
    const entries = this.read().slice();
    const positions = new Map(this.positions);
    let changed = false;
    for (const { source, result } of updates) {
      const index = positions.get(source);
      const old = index === undefined ? undefined : entries[index];
      // Concurrent runs must not replace a completed paragraph with a late failure.
      if (!result && old?.state === "done") continue;
      if (result && old?.state === "done" && old.text === result.text && old.tag === result.tag) continue;
      const entry: CheckpointEntry = { source, scope: this.scope, attempts: (old?.attempts || 0) + 1,
        state: result ? "done" : "failed", ...(result || {}) };
      if (index === undefined) {
        positions.set(source, entries.length);
        entries.push(entry);
      } else entries[index] = entry;
      changed = true;
    }
    if (!changed) return;
    const payload = JSON.stringify({ version: 1, identity: this.identity, entries });
    if (payload.length > MAX_CHARS) throw new Error("当前附件断点记录超过容量限制。");
    this.backend.write(this.key, payload);
    this.remember(payload, entries);
  }
}
export interface ParagraphPassOptions<T, R> {
  items: T[];
  translate: (item: T, retry: boolean) => Promise<R>;
  success: (item: T, result: R) => void;
  failure: (item: T, error: unknown, willRetry: boolean) => void;
  cancelled: () => boolean;
  isCancellation: (error: unknown) => boolean;
  maxConsecutiveFailures: number;
  countsAsConsecutiveFailure?: (error: unknown) => boolean;
  shouldRetry?: (error: unknown) => boolean;
  concurrency?: number;
  prioritize?: (queued: T[]) => T;
  retryWithoutSuccess?: boolean;
  progress?: (done: number, total: number, failed: number, paused: boolean) => void;
}
/** Failed items are retried once only if other items succeeded and the failure budget was not exhausted. */
export async function runParagraphPass<T, R>(options: ParagraphPassOptions<T, R>): Promise<{ done: number; failed: number; pending: number; paused: boolean }> {
  let done = 0, streak = 0, paused = false;
  const failed = new Set<T>();
  const retryable = new Set<T>();
  const check = () => { if (options.cancelled()) throw new Error("翻译任务已取消。"); };
  const report = () => options.progress?.(done, options.items.length, failed.size, paused);
  async function pass(items: T[], retry: boolean): Promise<void> {
    const queued = items.slice();
    async function worker(): Promise<void> {
      while (!paused && !options.cancelled()) {
        if (!queued.length) return;
        const item = !retry && options.prioritize ? options.prioritize(queued) : queued.shift()!;
        let result: R;
        try { result = await options.translate(item, retry); }
        catch (error) {
          if (options.cancelled() || options.isCancellation(error)) throw error;
          failed.add(item);
          const willRetry = !retry && options.shouldRetry?.(error) !== false;
          if (willRetry) retryable.add(item);
          options.failure(item, error, willRetry);
          if (options.countsAsConsecutiveFailure?.(error) === false) streak = 0;
          else if (++streak >= Math.max(1, options.maxConsecutiveFailures)) paused = true;
          report(); continue;
        }
        check();
        options.success(item, result);
        done++; failed.delete(item); streak = 0;
        report();
      }
    }
    const count = Math.min(items.length, Math.max(1, options.concurrency || 1));
    const results = await Promise.allSettled(Array.from({ length: count }, () => worker()));
    const error = results.find(r => r.status === "rejected");
    if (error?.status === "rejected") throw error.reason;
    check();
  }
  check(); report();
  await pass(options.items, false);
  if (!paused && (done > 0 || options.retryWithoutSuccess) && retryable.size) await pass([...retryable], true);
  report();
  return { done, failed: failed.size, pending: options.items.length - done - failed.size, paused };
}
