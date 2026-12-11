import assert from "node:assert/strict";
import test from "node:test";
import { TranslationRouter, TranslationHTTPError, TranslationServiceNotice, TranslationCancelledError, TranslationTimeoutError, parseRetryAfter, translationHTTPError, normalizeFallbackOrder, providerGroup } from "../src/translationRouter.ts";
const engines = (...ids) => ids.map(id => ({ id, group: providerGroup(id), gapMs: 0 }));
const run = (router, ids, request, extra = {}) => router.translate({ engines: engines(...ids), timeoutMs: 150, request, validate: value => Boolean(value), ...extra });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function token() {
  const callbacks = new Set();
  return { cancelled: false, onCancel(fn) { callbacks.add(fn); return () => callbacks.delete(fn); }, cancel() { this.cancelled = true; for (const fn of callbacks) fn(); } };
}
test("Retry-After seconds, HTTP date and malformed values", () => {
  assert.equal(parseRetryAfter("45"), 45000);
  assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:01:00 GMT", 1000), 59000);
  assert.equal(parseRetryAfter("bad"), 0);
});
test("Zotero HTTP wrapper preserves status and Retry-After without exposing URL", () => {
  const e = translationHTTPError({ message: "secret URL", xmlhttp: { status: 429, getResponseHeader: () => "120" } });
  assert.equal(e.status, 429); assert.equal(e.retryAfterMs, 120000); assert.doesNotMatch(e.message, /secret/);
  assert.equal(translationHTTPError(new Error("HTTP 503")).status, 503);
  assert.equal(translationHTTPError({status: 429, response: {error: "rate limit"}, getResponseHeader: () => "90"}).retryAfterMs, 90000);
});
test("free fallback allowlist deduplicates and excludes billed/local services", () => {
  assert.deepEqual(normalizeFallbackOrder("bing,google, bing，openai ollama azure deeplx youdao"), ["bing", "google", "youdao"]);
});
test("429 skips both Google endpoints and honors cooldown across jobs", async () => {
  const router = new TranslationRouter(5, 50, 20), calls = [];
  const request = async id => { calls.push(id); if (id === "google") throw new TranslationHTTPError(429, 200); return "译文"; };
  assert.equal(await run(router, ["google", "googleapi", "bing"], request), "译文");
  await run(router, ["googleapi", "bing"], request);
  assert.deepEqual(calls, ["google", "bing", "bing"]);
});
test("fallback respects configured order and invalid output triggers switch", async () => {
  const calls = []; const router = new TranslationRouter(5, 50, 20);
  await run(router, ["bing", "youdao", "google"], async id => { calls.push(id); return id === "youdao" ? "译文" : ""; });
  assert.deepEqual(calls, ["bing", "youdao"]);
});
test("transient 503 gets bounded retry with delay", async () => {
  const times = []; const router = new TranslationRouter(20, 50, 30);
  await run(router, ["bing"], async () => { times.push(Date.now()); if (times.length === 1) throw new TranslationHTTPError(503); return "译文"; });
  assert.equal(times.length, 2); assert.ok(times[1] - times[0] >= 18);
});
test("503 Retry-After prevents immediate retry", async () => {
  let calls = 0; const router = new TranslationRouter(5, 50, 20);
  await assert.rejects(run(router, ["bing"], async () => { calls++; throw new TranslationHTTPError(503, 500); }), /HTTP 503/);
  await assert.rejects(run(router, ["bing"], async () => { calls++; return "译文"; }), /冷却/);
  assert.equal(calls, 1);
});
test("circuit opens after two failures and recovers after cooldown", async () => {
  const router = new TranslationRouter(5, 50, 25); let calls = 0;
  const fail = async () => { calls++; throw new Error("bad"); };
  await assert.rejects(run(router, ["bing"], fail)); await assert.rejects(run(router, ["bing"], fail));
  await assert.rejects(run(router, ["bing"], fail), /冷却/); assert.equal(calls, 2);
  await sleep(35); assert.equal(await run(router, ["bing"], async () => "译文"), "译文");
});
test("same provider serializes requests and respects spacing", async () => {
  const router = new TranslationRouter(); let inFlight = 0, peak = 0; const times = [];
  const request = async () => { times.push(Date.now()); peak = Math.max(peak, ++inFlight); await sleep(10); inFlight--; return "译文"; };
  await Promise.all([1,2,3].map(() => run(router, ["google"], request, { timeoutMs: 500, engines: [{id:"google",group:"google",gapMs:25}] })));
  assert.equal(peak, 1); assert.ok(times[1]-times[0]>=23 && times[2]-times[1]>=23);
});
test("queued requests wake after a 429 and skip both Google aliases", async () => {
  const router = new TranslationRouter(5, 50, 20);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const calls = [];
  const first = run(router, ["google"], async () => {
    started.resolve();
    await gate.promise;
    throw new TranslationHTTPError(429, 1000);
  });
  await started.promise;
  const fallback = run(router, ["googleapi", "bing"], async id => {
    calls.push(id);
    return "译文";
  });
  gate.resolve();
  await assert.rejects(first, /HTTP 429/);
  assert.equal(await fallback, "译文");
  assert.deepEqual(calls, ["bing"]);
});
test("different providers can operate concurrently", async () => {
  const router = new TranslationRouter(); let n = 0, peak = 0;
  const request = async () => { peak = Math.max(peak, ++n); await sleep(20); n--; return "译文"; };
  await Promise.all([run(router,["bing"],request),run(router,["youdao"],request)]); assert.equal(peak,2);
});
test("timeout switches provider without releasing still-running request", async () => {
  const router = new TranslationRouter(5, 30, 20); let finish; let calls = 0;
  const hung = new Promise(resolve => { finish = resolve; });
  assert.equal(await run(router,["bing","youdao"], async id => { if(id === "bing") { calls++; return hung; } return "译文"; }, {timeoutMs: 15}), "译文");
  await sleep(25); await assert.rejects(run(router,["bing"],async () => { calls++; return "译文"; },{timeoutMs:15})); assert.equal(calls,1);
  finish("late"); await sleep(25); assert.equal(await run(router,["bing"],async () => "译文"),"译文");
});
test("a hung provider uses its shorter deadline and cannot hold later requests", async () => {
  const router = new TranslationRouter(5, 30, 10);
  let resolveLate;
  const hung = new Promise(resolve => { resolveLate = resolve; });
  const calls = [];
  const options = { engines: [{ id: "google", group: "google", gapMs: 0, timeoutMs: 15 },
    { id: "bing", group: "bing", gapMs: 0 }], timeoutMs: 150 };
  const request = async id => { calls.push(id); return id === "google" ? hung : "译文"; };
  try {
    assert.equal(await run(router, [], request, options), "译文");
    await sleep(20);
    await assert.rejects(router.translate({
      ...options, engines: options.engines.slice(0, 1), request, validate: Boolean,
    }), /冷却中/);
    assert.equal(await run(router, [], request, options), "译文");
    assert.deepEqual(calls, ["google", "bing", "bing"]);
  } finally {
    resolveLate("late");
  }
});
test("cancellation forbids fallback and late 429 still cools the provider", async () => {
  const router = new TranslationRouter(5, 30, 20), cancellation = token(); let rejectLate; const calls = [];
  const pending = new Promise((_,reject) => { rejectLate=reject; });
  const result = run(router,["google","bing"],async id => { calls.push(id); return pending; },{cancellation});
  await sleep(5); cancellation.cancel(); await assert.rejects(result,TranslationCancelledError); rejectLate(new TranslationHTTPError(429,100)); await sleep(5);
  await assert.rejects(run(router,["googleapi"],async id => {calls.push(id); return "译文";}),/冷却/); assert.deepEqual(calls,["google"]);
});
test("all failed produces sanitized diagnostics, no forced fallback", async () => {
  const router = new TranslationRouter(); await assert.rejects(run(router,["bing"],async () => {throw new Error("secret key PDF content");}),e => /bing/.test(e.message) && !/secret/.test(e.message));
});

test("translation quality rejections never cool down a reachable provider", async () => {
  const router = new TranslationRouter(5, 100, 50);
  for (let index = 0; index < 3; index++) {
    await assert.rejects(run(router, ["google"], async () => ""),
      error => error.rejectedTranslationOnly && /未通过校验/.test(error.message));
  }
  assert.equal(await run(router, ["google"], async () => "译文"), "译文");
});

test("a cooled service is skipped, while a later service can rescue a rejected translation", async () => {
  const router = new TranslationRouter(5, 50, 20);
  await assert.rejects(run(router, ["youdao"], async () => { throw new TranslationHTTPError(429, 1000); }));
  assert.equal(router.isReady("youdao"), false);
  assert.equal(router.isReady("google"), true);
  const calls = [];
  const translate = async id => {
    calls.push(id);
    return id === "deeplx" ? "校验通过的译文" : "";
  };
  assert.equal(await run(router, ["youdao", "google", "bing", "deeplx"], translate), "校验通过的译文");
  assert.deepEqual(calls, ["google", "bing", "deeplx"]);
  await assert.rejects(run(router, ["youdao", "google", "bing"], async () => ""), error =>
    error.rejectedTranslation && !error.transportFailure &&
    (error.message.match(/最早冷却结束/gu) || []).length === 1);
});

test("a provider version notice cools that provider immediately and uses the next one", async () => {
  const router = new TranslationRouter();
  const calls = [];
  const request = async id => {
    calls.push(id);
    if (id === "deeplx") throw new TranslationServiceNotice();
    return "有效译文";
  };
  assert.equal(await run(router, ["deeplx", "bing"], request), "有效译文");
  assert.equal(await run(router, ["deeplx", "bing"], request), "有效译文");
  assert.deepEqual(calls, ["deeplx", "bing", "bing"]);
});

test("a paragraph deadline caps queueing and serial engine fallback", async () => {
  const router = new TranslationRouter(1, 25, 25);
  const calls = [];
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const current = run(router, ["google"], async () => {
    started.resolve();
    return held.promise;
  }, { timeoutMs: 1000 });
  await started.promise;
  try {
    const deadline = Date.now() + 70;
    await assert.rejects(run(router, ["google", "bing", "youdao"], (id, control) => {
      calls.push(id);
      assert.ok(control.deadline <= deadline);
      return new Promise(() => {});
    }, {
      deadline,
      engines: engines("google", "bing", "youdao").map(engine => ({ ...engine, timeoutMs: 45 })),
    }), TranslationTimeoutError);
    assert.deepEqual(calls, ["bing"]);
  } finally {
    held.resolve("主请求译文");
    await current;
  }
});

test("request token aborts real transport on timeout and the lane recovers", async () => {
  const router = new TranslationRouter(1, 10, 10);
  let aborts = 0;
  const { requestTranslationHTTP } = await import("../src/translationHTTP.ts");
  globalThis.Zotero = { HTTP: { request(_method, _url, { cancellerReceiver, timeout }) {
    assert.ok(timeout > 0 && timeout <= 35);
    return new Promise((_, reject) => {
      cancellerReceiver(() => {
        aborts++;
        reject(new Error("Request cancelled"));
      });
    });
  } } };
  try {
    await assert.rejects(run(router, ["google"], (_, control) =>
      requestTranslationHTTP("GET", "https://example.test/", {}, control), { timeoutMs: 35 }), /超时/);
    assert.equal(aborts, 1);
    await sleep(20);
    assert.equal(await run(router, ["google"], async () => "恢复后的译文"), "恢复后的译文");
  } finally {
    delete globalThis.Zotero;
  }
});

test("global request capacity applies across provider lanes", async () => {
  const router = new TranslationRouter(1, 10, 10, () => 2);
  let active = 0, peak = 0;
  await Promise.all(["google", "bing", "youdao", "cnki", "iciba"].map(id =>
    run(router, [id], async () => {
      peak = Math.max(peak, ++active);
      await sleep(12);
      active--;
      return "译文";
    }, { timeoutMs: 500 })));
  assert.equal(peak, 2);
});

test("adaptive selection favors healthy available lanes", async () => {
  const router = new TranslationRouter(1, 10, 10);
  await run(router, ["bing"], async () => "译文");
  await run(router, ["google"], async () => { await sleep(20); return "译文"; });
  assert.equal(router.prioritize(engines("google", "bing"))[0].id, "bing");
  await assert.rejects(run(router, ["bing"], async () => { throw new TranslationHTTPError(429, 1000); }));
  assert.equal(router.prioritize(engines("bing", "google"))[0].id, "google");
});
