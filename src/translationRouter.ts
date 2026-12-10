import { CancellationToken } from "./cancellationToken.ts";
import { recordDiagnostic } from "./taskDiagnostics.ts";
/** Shared, provider-scoped rate limits. Never bypass a provider's Retry-After. */
export interface RouterCancellation {
  cancelled: boolean;
  onCancel(listener: () => void): () => void;
}
export class TranslationCancelledError extends Error {
  constructor() { super("翻译任务已取消。"); this.name = "TranslationCancelledError"; }
}
export class TranslationHTTPError extends Error {
  public status: number;
  public retryAfterMs: number;
  constructor(status: number, retryAfterMs = 0) {
    super(`翻译服务请求失败（HTTP ${status}）。`);
    this.name = "TranslationHTTPError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}
export class TranslationServiceNotice extends Error {
  constructor() { super("翻译服务要求更新客户端。"); }
}
// Router messages contain only configured provider identifiers and fixed failure labels.
export class TranslationRouteError extends Error {
  readonly rejectedTranslationOnly: boolean;
  readonly failures: readonly string[];
  readonly retryAt: number;
  readonly rejectedTranslation: boolean;
  readonly transportFailure: boolean;

  constructor(failures: readonly string[], retryAt: number, rejectedTranslation: boolean, transportFailure: boolean) {
    const retry = Number.isFinite(retryAt)
      ? `；最早冷却结束约 ${Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))} 秒后` : "";
    super("翻译引擎均未成功：" + failures.join("；") + retry + "。");
    this.failures = failures;
    this.retryAt = retryAt;
    this.rejectedTranslation = rejectedTranslation;
    this.transportFailure = transportFailure;
    this.rejectedTranslationOnly = rejectedTranslation && !transportFailure && !Number.isFinite(retryAt);
  }
}
class RejectedTranslation extends Error {}
export function parseRetryAfter(value: unknown, now = Date.now()): number {
  if (typeof value !== "string" || !value.trim()) return 0;
  const text = value.trim();
  const ms = /^\d+(?:\.\d+)?$/u.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}
/** Sanitize errors before exposing them: URLs may include PDF text or secrets. */
export function translationHTTPError(error: unknown): TranslationHTTPError | undefined {
  if (error instanceof TranslationHTTPError) return error;
  const e = error as any;
  const xhr = e?.xmlhttp || e?.xhr || e?.response;
  const status = Number(e?.status || xhr?.status || String(e?.message || e || "").match(/(?:HTTP\s*|status(?: code)?\s*[:=]?\s*)([45]\d\d)/iu)?.[1] || 0);
  if (status < 400 || status > 599 || !Number.isInteger(status)) return undefined;
  let retry: unknown;
  try { retry = typeof xhr?.getResponseHeader === "function" ? xhr.getResponseHeader("Retry-After") : e?.getResponseHeader?.("Retry-After"); } catch (_) { /* Header may be inaccessible. */ }
  return new TranslationHTTPError(status, parseRetryAfter(retry));
}
export const FREE_FALLBACK_IDS = ["google", "googleapi", "bing", "tencenttransmart", "youdao", "huoshanweb", "mymemory", "cnki", "iciba"] as const;
export const DEFAULT_FALLBACK_ORDER = "bing,google,tencenttransmart,youdao,huoshanweb,mymemory";
export function normalizeFallbackOrder(value: string): string[] {
  const allowed = new Set<string>(FREE_FALLBACK_IDS);
  return [...new Set(value.split(/[,，\s]+/u).filter(id => allowed.has(id)))];
}
export function providerGroup(id: string): string {
  return id === "google" || id === "googleapi" ? "google" : id;
}
export interface RouteEngine { id: string; group: string; gapMs: number; timeoutMs?: number; }
export interface TranslationRequestControl {
  deadline: number;
  cancellation: RouterCancellation;
}
export type RoutePhase = "queued" | "request" | "switch" | "cooldown";
export interface RouteOptions<T> {
  engines: RouteEngine[];
  timeoutMs: number;
  cancellation?: RouterCancellation;
  deadline?: number;
  request: (engine: string, control: TranslationRequestControl) => Promise<T>;
  validate: (value: T) => boolean;
  onSwitch?: (engine: string) => void;
  onProgress?: (phase: RoutePhase, engine: string) => void;
}
type Lane = {
  busy: boolean;
  orphaned: boolean;
  queue: object[];
  waiters: Set<() => void>;
  nextAt: number;
  blockedUntil: number;
  failures: number;
  latency?: number;
  quality?: number;
};
class RouteTimeout extends Error {}
export class TranslationTimeoutError extends Error {
  constructor() { super("段落翻译超时。"); }
}
export function remainingTranslationTime(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new TranslationTimeoutError();
  return remaining;
}
class LaneUnavailable extends Error {
  public until: number;
  constructor(until: number) { super("服务限流或熔断，暂不可用。"); this.until = until; }
}
function check(token?: RouterCancellation): void { if (token?.cancelled) throw new TranslationCancelledError(); }
async function bounded<T>(run: Promise<T>, ms: number, token?: RouterCancellation): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RouteTimeout("翻译请求超时。")), Math.max(1, ms));
      unsubscribe = token?.onCancel(() => reject(new TranslationCancelledError()));
    });
    const result = await Promise.race([run, stop]);
    check(token);
    return result;
  } finally { unsubscribe?.(); if (timer !== undefined) clearTimeout(timer); }
}
async function sleep(ms: number, token?: RouterCancellation): Promise<void> {
  check(token);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, Math.max(0, ms));
      unsubscribe = token?.onCancel(() => reject(new TranslationCancelledError()));
    });
    check(token);
  } finally { unsubscribe?.(); if (timer !== undefined) clearTimeout(timer); }
}
function wakeLane(lane: Pick<Lane, "waiters">): void {
  for (const wake of lane.waiters) wake();
  lane.waiters.clear();
}
async function waitForLane(lane: Pick<Lane, "waiters">, ms: number, token?: RouterCancellation): Promise<void> {
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      wake = resolve;
      lane.waiters.add(resolve);
      timer = setTimeout(resolve, ms);
      unsubscribe = token?.onCancel(() => reject(new TranslationCancelledError()));
    });
  } finally {
    if (wake) lane.waiters.delete(wake);
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe?.();
  }
}
export class TranslationRouter {
  private lanes = new Map<string, Lane>();
  private baseBackoff: number;
  private rateCooldown: number;
  private breakerCooldown: number;
  private active = 0;
  private readonly limit: () => number;
  private capacity = { waiters: new Set<() => void>() };
  constructor(baseBackoff = 1000, rateCooldown = 60000, breakerCooldown = 30000,
    limit = () => Infinity) {
    this.limit = limit;
    this.baseBackoff = baseBackoff; this.rateCooldown = rateCooldown; this.breakerCooldown = breakerCooldown;
  }
  private lane(group: string): Lane {
    let lane = this.lanes.get(group);
    if (!lane) { lane = { busy: false, orphaned: false, queue: [], waiters: new Set(), nextAt: 0, blockedUntil: 0, failures: 0 }; this.lanes.set(group, lane); }
    return lane;
  }
  isReady(group: string): boolean {
    const lane = this.lanes.get(group);
    const now = Date.now();
    return !lane || (!lane.busy && !lane.orphaned && !lane.queue.length &&
      lane.nextAt <= now && lane.blockedUntil <= now);
  }
  private async acquire(lane: Lane, gap: number, timeout: number, token?: RouterCancellation): Promise<void> {
    const ticket = {};
    lane.queue.push(ticket);
    const end = Date.now() + timeout;
    try {
      for (;;) {
        check(token);
        const now = Date.now();
        if (lane.blockedUntil > now) throw new LaneUnavailable(lane.blockedUntil);
        if (lane.orphaned) throw new LaneUnavailable(Infinity);
        if (now >= end) throw new RouteTimeout("翻译队列等待超时。");
        if (!lane.busy && lane.queue[0] === ticket && now >= lane.nextAt) {
          lane.busy = true; lane.nextAt = now + gap; return;
        }
        // Only the first ticket needs a spacing timer. Other requests wake when
        // the active request settles or the first ticket leaves the queue.
        const firstAndIdle = !lane.busy && lane.queue[0] === ticket;
        const next = firstAndIdle ? Math.min(end, lane.nextAt) : end;
        await waitForLane(lane, next - now, token);
      }
    } finally {
      const index = lane.queue.indexOf(ticket);
      if (index >= 0) lane.queue.splice(index, 1);
      if (index === 0 && !lane.busy) wakeLane(lane);
    }
  }
  private rank(engine: RouteEngine, now: number): number {
    const lane = this.lane(engine.group);
    if (lane.orphaned || lane.blockedUntil > now) return Infinity;
    const latency = lane.latency ?? 300;
    return (latency + engine.gapMs) * (1 + lane.queue.length + Number(lane.busy))
      / Math.max(0.2, lane.quality ?? 1) + Math.max(0, lane.nextAt - now);
  }
  private async acquireCapacity(deadline: number, cancellation?: RouterCancellation): Promise<void> {
    while (this.active >= this.limit()) {
      check(cancellation);
      await waitForLane(this.capacity, remainingTranslationTime(deadline), cancellation);
    }
    check(cancellation);
    this.active++;
  }
  prioritize(engines: RouteEngine[]): RouteEngine[] {
    const now = Date.now();
    return engines.slice().sort((a, b) => this.rank(a, now) - this.rank(b, now));
  }
  async translate<T>(options: RouteOptions<T>): Promise<T> {
    const { cancellation, deadline = Infinity } = options;
    const seen = new Set<string>();
    const failures: string[] = [];
    let earliest = Infinity;
    let rejectedTranslation = false;
    let transportFailure = false;
    const progress = (phase: RoutePhase, id: string) => {
      try { options.onProgress?.(phase, id); } catch (_) { /* Progress is best effort. */ }
    };
    for (const engine of options.engines) {
      if (seen.has(engine.group)) continue;
      if (seen.size) progress("switch", engine.id);
      seen.add(engine.group);
      const lane = this.lane(engine.group);
      const timeoutMs = Math.min(options.timeoutMs, engine.timeoutMs ?? options.timeoutMs);
      for (let attempt = 0; attempt < 2; attempt++) {
        check(cancellation);
        const queuedAt = Date.now();
        const attemptDeadline = Math.min(deadline, queuedAt + timeoutMs);
        remainingTranslationTime(attemptDeadline);
        const requestToken = new CancellationToken();
        let acquired = false;
        let hasCapacity = false;
        let rawSettled = false;
        let startedAt: number | undefined;
        let tracked: Promise<T> | undefined;
        let unsubscribe: (() => void) | undefined;
        const release = () => {
          lane.orphaned = false;
          lane.busy = false;
          wakeLane(lane);
          if (hasCapacity) {
            this.active--;
            wakeLane(this.capacity);
          }
        };
        const observe = (ok: boolean) => {
          if (startedAt === undefined) return;
          const elapsed = Date.now() - startedAt;
          lane.latency = lane.latency === undefined ? elapsed : lane.latency * 0.8 + elapsed * 0.2;
          lane.quality = lane.quality === undefined ? Number(ok) : lane.quality * 0.8 + Number(ok) * 0.2;
        };
        try {
          progress("queued", engine.id);
          await this.acquire(lane, engine.gapMs, remainingTranslationTime(attemptDeadline), cancellation);
          acquired = true;
          await this.acquireCapacity(attemptDeadline, cancellation);
          hasCapacity = true;
          const remaining = remainingTranslationTime(attemptDeadline);
          unsubscribe = cancellation?.onCancel(() => requestToken.cancel());
          progress("request", engine.id);
          try { options.onSwitch?.(engine.id); } catch (_) { /* Progress is best effort. */ }
          const raw = Promise.resolve().then(() => {
            check(requestToken);
            remainingTranslationTime(attemptDeadline);
            startedAt = Date.now();
            lane.nextAt = Math.max(lane.nextAt, startedAt + engine.gapMs);
            recordDiagnostic(engine.id, "queue", "success", undefined, undefined, startedAt - queuedAt);
            recordDiagnostic(engine.id, "request", "start");
            return options.request(engine.id, { deadline: attemptDeadline, cancellation: requestToken });
          });
          tracked = raw.then(value => { rawSettled = true; return value; }, error => { rawSettled = true; throw error; });
          const value = await bounded(tracked, remaining, cancellation);
          remainingTranslationTime(attemptDeadline);
          if (!options.validate(value)) throw new RejectedTranslation();
          observe(true);
          recordDiagnostic(engine.id, "request", "success", undefined, undefined, Date.now() - (startedAt ?? queuedAt));
          lane.failures = 0;
          lane.blockedUntil = 0;
          release();
          return value;
        } catch (error) {
          if (acquired && (!tracked || rawSettled)) {
            release();
          } else if (acquired && tracked) {
            // Do not give an uncooperative adapter another request until its real work ends.
            lane.orphaned = true;
            wakeLane(lane);
            requestToken.cancel();
            void tracked.then(release, lateError => {
              const http = translationHTTPError(lateError);
              if (http?.status === 429) lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + Math.max(this.rateCooldown, http.retryAfterMs));
              release();
            });
          }
          if (cancellation?.cancelled || error instanceof TranslationCancelledError) {
            const http = translationHTTPError(error);
            if (http?.status === 429) lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + Math.max(this.rateCooldown, http.retryAfterMs));
            recordDiagnostic(engine.id, "request", "cancelled");
            throw new TranslationCancelledError();
          }
          if (error instanceof LaneUnavailable) {
            progress("cooldown", engine.id);
            recordDiagnostic(engine.id, "request", "cooldown");
            earliest = Math.min(earliest, error.until);
            failures.push(`${engine.id}:${Number.isFinite(error.until) ? "冷却中" : "冷却中，等待上一次请求结束"}`);
            break;
          }
          const timedOut = error instanceof RouteTimeout || error instanceof TranslationTimeoutError;
          if (startedAt === undefined) {
            recordDiagnostic(engine.id, "queue", timedOut ? "timeout" : "failure", undefined, undefined, Date.now() - queuedAt);
            remainingTranslationTime(deadline);
            failures.push(`${engine.id}:等候超时`);
            break;
          }
          observe(false);
          if (error instanceof RejectedTranslation) {
            rejectedTranslation = true;
            lane.failures = 0;
            recordDiagnostic(engine.id, "request", "rejected", undefined, undefined, Date.now() - startedAt);
            failures.push(`${engine.id}:译文未通过校验`);
            break;
          }
          if (error instanceof TranslationServiceNotice) {
            lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + 5 * 60 * 1000);
            earliest = Math.min(earliest, lane.blockedUntil);
            recordDiagnostic(engine.id, "request", "cooldown");
            failures.push(`${engine.id}:服务要求更新客户端`);
            break;
          }
          transportFailure = true;
          const http = translationHTTPError(error);
          const status = http?.status;
          recordDiagnostic(engine.id, "request", timedOut ? "timeout" : "failure", status, undefined, Date.now() - startedAt);
          lane.failures++;
          const backoff = Math.min(15 * 60 * 1000, this.baseBackoff * 2 ** Math.min(lane.failures - 1, 10));
          if (status === 429) {
            lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + Math.max(this.rateCooldown, backoff, http?.retryAfterMs || 0));
            progress("cooldown", engine.id);
          } else if (timedOut || lane.failures >= 2 || status === 401 || status === 403) {
            lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + Math.max(this.breakerCooldown, backoff, http?.retryAfterMs || 0));
          } else if (http?.retryAfterMs) {
            lane.blockedUntil = Math.max(lane.blockedUntil, Date.now() + http.retryAfterMs);
          }
          if (lane.blockedUntil > Date.now()) earliest = Math.min(earliest, lane.blockedUntil);
          remainingTranslationTime(deadline);
          failures.push(`${engine.id}:${status ? `HTTP ${status}` : timedOut ? "超时" : "无有效译文或服务异常"}`);
          if (attempt === 0 && rawSettled && status && status >= 500 && lane.blockedUntil <= Date.now()
            && backoff < remainingTranslationTime(deadline)) {
            lane.nextAt = Math.max(lane.nextAt, Date.now() + backoff);
            await sleep(backoff, cancellation);
            continue;
          }
          break;
        } finally {
          unsubscribe?.();
        }
      }
    }
    throw new TranslationRouteError(failures, earliest, rejectedTranslation, transportFailure);
  }
}
