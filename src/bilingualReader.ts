import { peekTranslation } from "./translationCache";
import { indexed } from "./pdfDOM.ts";
import {
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_URL,
  getCacheEngineTag,
  getEngine,
  createTranslationRotation,
  getMaxCharsPerRequest,
  getMaxBatchParagraphs,
  getResolvedPDFTranslateService,
  getMaxConcurrent,
  getMaxConsecutiveErrors,
  getOllamaModel,
  getOllamaURL,
  getRequestGapMs,
  getRequestTimeoutMs,
  getRouteEngines,
  getRotationEngines,
  getRouteProviderGroup,
  getMixedRouteCacheTag,
  getRoutedCacheTags,
  getTranslationPageCount,
  getTranslateAllPages,
  setEngine,
  setOllamaModel,
  setOllamaURL,
  type TranslationEngine,
} from "./settings";
import {
  flushTranslationCacheIndex,
  loadCachedTranslation,
  saveCachedTranslation,
} from "./translationCache";
import { buildBatchPayload, packBatchItems, parsePartialBatchResult } from "./translationPipeline";
import { runParagraphPass } from "./translationCheckpoint";
import { openTranslationCheckpoint, type ZoteroCheckpoint } from "./zoteroCheckpoint";
import { CancellationToken } from "./cancellationToken";
import { isDeepLVersionNotice, isScientificPreserveOnly, normalizeTranslationSource, scientificSpans, validScientificTranslation, splitScientificText, translateScientificRequest } from "./scientificText";
import { TranslationRouter, TranslationCancelledError, TranslationRouteError, TranslationServiceNotice, translationHTTPError, remainingTranslationTime, TranslationTimeoutError, type RouterCancellation, type TranslationRequestControl, type RoutePhase } from "./translationRouter";
import { isBuiltInEngine, translateWithBuiltIn, translateBingBatch } from "./builtInTranslationServices";
import { isManagedService, getServiceDefinition, assertServiceConfigured } from "./serviceCatalog";
import { translateNativeParagraph } from "./nativeTranslation";
import { recordDiagnostic } from "./taskDiagnostics";
import { requestTranslationHTTP } from "./translationHTTP";
import { registerGraphicalAbstractCrops } from "./pdfReadingFigures";
import { cleanupReadingLayout, observeReadingLayout, refreshReadingLayout } from "./readingLayout";
import { registerAppearanceStyle } from "./translationAppearance";

const PLUGIN_ID = "bilingual-reader@zotero.local";
const TARGET_LANG = "zh-CN";
const TRANSLATION_CLASS = "bilingual-reader-translation";
const TOOLBAR_BUTTON_CLASS = "bilingual-reader-toolbar-button";
const REFRESH_BUTTON_CLASS = "bilingual-reader-refresh-button";
const STYLE_ID = "bilingual-reader-style";
const PREFERENCES_PANE_ID = "bilingual-reader-preferences";
const MAHJONG_EMOJI = "🀄";
const WEB_TRANSLATION_TIMEOUT_MS = 12_000;
const FREE_PARAGRAPH_BUDGET_MS = 30_000;
const FREE_RETRY_BUDGET_MS = 15_000;

type RouteProgress = (phase: RoutePhase, id: string) => void;
export function getParagraphTranslationBudget(engine: TranslationEngine): number {
  const service = engine === "pdftranslate" ? getResolvedPDFTranslateService() : engine;
  return getServiceDefinition(service)?.group === "free"
    ? FREE_PARAGRAPH_BUDGET_MS : getRequestTimeoutMs();
}
const MAX_BATCHED_PARAGRAPH_CHARS = 800;

type ParagraphDisplay = { state: "loading" | "paused" | "error"; text: string };

interface ReaderParagraph {
  refPath: string;
  sourceText: string;
  sourceElement: HTMLElement;
  block?: HTMLDivElement;
  translation?: string;
  display?: ParagraphDisplay;
  pageIndex?: number;
  retry?: () => void;
}

interface RunState {
  generation: number;
  running: boolean;
  cancellation?: CancellationToken;
}

const runStates = new WeakMap<object, RunState>();
const blockText = new WeakMap<HTMLDivElement, string>();

interface TranslationResponse {
  text: string;
  engineTag: string;
}

function isFailureText(text: string): boolean {
  const value = text.trim();
  if (!value || isDeepLVersionNotice(value)) return true;
  return (
    /^\[请求错误\]/u.test(value) ||
    /此翻译服务不可用/u.test(value) ||
    /(?:request|service|parse) error\s*:/iu.test(value) ||
    /HTTP\s+(?:GET|POST)?[^\n]*failed with status code/iu.test(value) ||
    /Translate for Zotero 未返回译文/u.test(value)
  );
}

class ReadingModeUnavailable extends Error {}

class RunCancelledError extends Error {
  constructor() {
    super("翻译任务已取消。");
    this.name = "RunCancelledError";
  }
}

function isCancellationError(error: unknown): boolean {
  return error instanceof RunCancelledError || error instanceof TranslationCancelledError || /翻译任务已取消/u.test(String(error));
}

async function translateWithPDFTranslate(
  text: string,
  itemID: number,
): Promise<TranslationResponse> {
  const pdfTranslate = (Zotero as any).PDFTranslate;
  if (!pdfTranslate?.api?.translate) {
    throw new Error(
      "未检测到 Translate for Zotero。请先安装并启用 zotero-pdf-translate，或在设置中切换为内置翻译引擎。",
    );
  }

  const options: Record<string, any> = {
    pluginID: PLUGIN_ID,
    itemID,
    langto: TARGET_LANG,
  };
  const task = await pdfTranslate.api.translate(text, options);
  const result = String(task?.result || "").trim();
  if (isDeepLVersionNotice(result)) throw new TranslationServiceNotice();

  if (task?.status && task.status !== "success") {
    throw new Error(result || "Translate for Zotero 翻译任务失败。");
  }
  if (!result || isFailureText(result)) {
    throw new Error(result || "Translate for Zotero 未返回译文，请检查翻译服务配置或网络状态。");
  }
  const actualService = String(task?.service || "").trim();
  return { text: result, engineTag: getCacheEngineTag(actualService, "pdftranslate") };
}

async function translateWithOllama(text: string, control?: TranslationRequestControl): Promise<TranslationResponse> {
  const baseURL = getOllamaURL();
  const model = getOllamaModel();
  const url = `${baseURL}/api/chat`;

  const body = {
    model,
    stream: false,
    keep_alive: "30m",
    messages: [
      {
        role: "system",
        content:
          "你是专业的生物医学论文翻译助手。把用户提供的英文准确翻译为简体中文。保留基因、蛋白、药物、统计学符号、数字、单位、图表编号和文献引用；不要总结，不要解释，不要添加前言，只输出译文。如果出现 [[BRSEG_0000]] 或 [[BRSCI_0000]] 这类标记，必须逐字原样保留，不遗漏或重复。",
      },
      {
        role: "user",
        content: text,
      },
    ],
    options: {
      temperature: 0.1,
    },
  };

  const xhr = await requestTranslationHTTP("POST", url, {
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    responseType: "json",
    timeout: getRequestTimeoutMs(),
  }, control);

  if (!xhr || xhr.status < 200 || xhr.status >= 300) {
    throw new Error(`Ollama 请求失败：HTTP ${xhr?.status || "unknown"}`);
  }

  let response: any = xhr.response;
  if (typeof response === "string") {
    try {
      response = JSON.parse(response);
    } catch (_) {
      // Common validation below handles malformed responses.
    }
  }

  const result = response?.message?.content;
  if (!result || typeof result !== "string") {
    throw new Error("Ollama 未返回有效译文。请确认 Ollama 已启动、模型名称正确并可正常运行。");
  }
  return { text: result.trim(), engineTag: getCacheEngineTag(undefined, "ollama") };
}

export async function translateText(
  text: string,
  itemID: number,
  engine: TranslationEngine,
  control?: TranslationRequestControl,
): Promise<TranslationResponse> {
  if (engine === "ollama") {
    return translateWithOllama(text, control);
  }
  if (isManagedService(engine)) {
    const translated = isBuiltInEngine(engine)
      ? await translateWithBuiltIn(text, engine, control)
      : await translateNativeParagraph(text, engine, control);
    return { text: translated, engineTag: getCacheEngineTag(undefined, engine) };
  }
  return translateWithPDFTranslate(text, itemID);
}

const translationRouter = new TranslationRouter(undefined, undefined, undefined, getMaxConcurrent);

function routeEngine(id: string) {
  const group = getRouteProviderGroup(id);
  const free = getServiceDefinition(id === "pdftranslate" ? getResolvedPDFTranslateService() : id)?.group === "free";
  const minimum = group === "bing" ? 250 : group === "google" ? 750 : id === "pdftranslate" || free ? 1000 : 0;
  return { id, group, gapMs: Math.max(getRequestGapMs(), minimum), timeoutMs: free ? WEB_TRANSLATION_TIMEOUT_MS : undefined };
}

function routeTranslation(
  text: string, itemID: number, engines: string[], accept: (result: string) => string | undefined,
  cancellation?: RouterCancellation, deadline?: number, onProgress?: RouteProgress,
): Promise<TranslationResponse> {
  return translationRouter.translate({
    engines: engines.map(routeEngine),
    timeoutMs: getRequestTimeoutMs(), cancellation, deadline, onProgress,
    request: async (id, control) => {
      try { return await translateText(text, itemID, id, control); }
      catch (error) { throw translationHTTPError(error) || error; }
    },
    validate: response => {
      if (isFailureText(response.text) || /^HTTP\s+[45]\d\d/u.test(response.text.trim())) return false;
      const checked = accept(response.text);
      if (checked === undefined) return false;
      response.text = checked;
      return true;
    },
  });
}

export async function translateTextRouted(
  text: string, itemID: number, primary: TranslationEngine, cancellation?: RouterCancellation,
  batch = false, preferred?: TranslationEngine, deadline?: number, onProgress?: RouteProgress,
): Promise<TranslationResponse> {
  const rotation = preferred === undefined ? [] : getRotationEngines(primary);
  const eligible = rotation.length ? rotation : getRouteEngines(primary);
  const preferredEngine = preferred && eligible.includes(preferred) ? preferred : primary;
  const engines = [preferredEngine, ...eligible.filter(id => id !== preferredEngine)];
  if (rotation.length) {
    engines.splice(0, engines.length, ...translationRouter.prioritize(engines.map(routeEngine)).map(engine => engine.id));
  }
  const first = engines[0];
  if (batch) return routeTranslation(text, itemID, engines, value => value, cancellation, deadline, onProgress);
  const translateThrough = (providers: string[]) => translateScientificRequest(text,
    (payload, accept) => routeTranslation(payload, itemID, providers, accept, cancellation, deadline, onProgress),
    getMaxCharsPerRequest(), () => Boolean(cancellation?.cancelled));
  // Recover scientific tokens on the primary service before trying another
  // provider. Sending unprotected copies to each provider can repeat the same loss.
  const firstGroup = getRouteProviderGroup(first);
  const alternatives = engines.slice(1).filter(id => getRouteProviderGroup(id) !== firstGroup);
  try { return await translateThrough([first]); }
  catch (firstError) {
    if (firstError instanceof TranslationTimeoutError || isCancellationError(firstError) || cancellation?.cancelled || !alternatives.length) throw firstError;
    onProgress?.("switch", alternatives[0]);
    try { return await translateThrough(alternatives); }
    catch (nextError) {
      if (!(firstError instanceof TranslationRouteError) || !(nextError instanceof TranslationRouteError)) throw nextError;
      throw new TranslationRouteError([...firstError.failures, ...nextError.failures],
        Math.min(firstError.retryAt, nextError.retryAt),
        firstError.rejectedTranslation || nextError.rejectedTranslation,
        firstError.transportFailure || nextError.transportFailure);
    }
  }
}

const batchQuality = new Map<string, number>();

function prepareReadingBatches(
  texts: string[], engine: TranslationEngine, itemID: number, cancellation: RouterCancellation,
  rotating: boolean,
): Map<string, (deadline: number, progress: RouteProgress) => Promise<Map<string, TranslationResponse>>> {
  const lookup = new Map<string, (deadline: number, progress: RouteProgress) => Promise<Map<string, TranslationResponse>>>();
  const service = engine === "pdftranslate" ? getResolvedPDFTranslateService() : engine;
  if (!isBuiltInEngine(service)) return lookup;
  const quality = batchQuality.get(engine) ?? 1;
  const maxItems = Math.min(getMaxBatchParagraphs(), quality < 0.65 ? 2 : Infinity);
  if (maxItems < 2) return lookup;
  const nativeBing = engine === "bing";
  let batchFormatUnsupported = false;
  const candidates = [...new Set(texts)].slice(1)
    .filter(text => text.length <= MAX_BATCHED_PARAGRAPH_CHARS && !isScientificPreserveOnly(text) &&
      !/\[\[\s*BRSEG/iu.test(text));
  const batches = packBatchItems(candidates.map((source, index) => ({
    id: String(index), source, text: normalizeTranslationSource(source),
  })), Math.min(getMaxCharsPerRequest(), rotating && !nativeBing ? 420 : 2800), maxItems);
  async function requestBatch(
    group: typeof batches[number], deadline: number, onProgress: RouteProgress,
  ): Promise<Map<string, TranslationResponse>> {
    const results = new Map<string, TranslationResponse>();
    if (batchFormatUnsupported || (rotating && !translationRouter.isReady(getRouteProviderGroup(engine)))) return results;
    const batchDeadline = Math.min(deadline, Date.now() + WEB_TRANSLATION_TIMEOUT_MS);
    const started = Date.now();
    try {
      let translations: (string | undefined)[] = [];
      let engineTag: string;
      if (nativeBing) {
        translations = await translationRouter.translate({
          engines: [routeEngine(engine)], timeoutMs: getRequestTimeoutMs(), deadline: batchDeadline,
          cancellation, onProgress, request: (_, control) => translateBingBatch(group.map(item => item.text), control),
          validate: rows => rows.some(Boolean),
        });
        engineTag = getCacheEngineTag(undefined, engine);
      } else {
        const response = await routeTranslation(buildBatchPayload(group), itemID, [engine], output => {
          const parsed = parsePartialBatchResult(output, group.length);
          if (!parsed) batchFormatUnsupported = true;
          if (!parsed?.some(Boolean)) return undefined;
          translations = parsed;
          return output;
        }, cancellation, batchDeadline, onProgress);
        engineTag = response.engineTag;
      }
      group.forEach(({ source }, index) => {
        const translated = translations[index];
        if (translated && !isFailureText(translated) && validScientificTranslation(source, translated)) {
          results.set(source, { text: translated, engineTag });
        }
      });
    } catch (error) {
      if (cancellation.cancelled || isCancellationError(error)) throw error;
    }
    const fraction = results.size / group.length;
    const previous = batchQuality.get(engine) ?? 1;
    batchQuality.set(engine, previous * 0.75 + fraction * 0.25);
    recordDiagnostic(engine, "batch", fraction === 1 ? "success" : fraction === 0 ? "failure" : "partial",
      undefined, group.length, Date.now() - started);
    return results;
  }
  for (const group of batches) {
    if (group.length < 2) continue;
    let result: Promise<Map<string, TranslationResponse>> | undefined;
    for (const item of group) lookup.set(item.source, (deadline, progress) => result ??= requestBatch(group, deadline, progress));
  }
  return lookup;
}

export function loadRoutedCachedResponse(
  itemKey: string, text: string, engine: TranslationEngine, invalid: (value: string) => boolean,
): TranslationResponse | undefined {
  for (const tag of getRoutedCacheTags(engine)) {
    const result = loadCachedTranslation(itemKey, text, tag, invalid);
    if (result) return { text: result, engineTag: tag };
  }
  return undefined;
}

export function loadRoutedCachedTranslation(
  itemKey: string, text: string, engine: TranslationEngine, invalid: (value: string) => boolean,
): string | undefined {
  return loadRoutedCachedResponse(itemKey, text, engine, invalid)?.text;
}

export async function translateTextLimited(
  text: string,
  request: (chunk: string, index: number, total: number) => Promise<TranslationResponse>,
  engine: TranslationEngine,
  itemKey: string,
  parallel: boolean,
): Promise<TranslationResponse> {
  const group = getRouteProviderGroup(engine);
  const maxChars = getMaxCharsPerRequest();
  const denseWebParagraph = (group === "google" || group === "bing") &&
    text.length > MAX_BATCHED_PARAGRAPH_CHARS && scientificSpans(text).length >= 12;
  const chunks = splitScientificText(normalizeTranslationSource(text), denseWebParagraph ? Math.min(520, maxChars) : maxChars);
  if (chunks.length === 1) return request(chunks[0], 0, 1);

  const translated: TranslationResponse[] = [];
  const tags = ["scientific:preserved", ...getRoutedCacheTags(engine)];
  let cursor = 0;
  let stopped = false;
  async function worker() {
    try {
      while (!stopped && cursor < chunks.length) {
        const index = cursor++;
        const chunk = chunks[index];
        const invalid = (value: string) => !validScientificTranslation(chunk, value);
        let cached: TranslationResponse | undefined;
        for (const engineTag of tags) {
          const text = loadCachedTranslation(itemKey, chunk, "chunk:" + engineTag, invalid);
          if (text) {
            cached = { text, engineTag };
            break;
          }
        }
        if (cached?.text) {
          translated[index] = { text: cached.text, engineTag: cached.engineTag };
          recordDiagnostic(engine, "cache", "hit");
          continue;
        }
        recordDiagnostic(engine, "cache", "miss");
        const response = await request(chunk, index, chunks.length);
        translated[index] = response;
        try { saveCachedTranslation(itemKey, chunk, response.text, "chunk:" + response.engineTag, invalid); }
        catch (_) { Zotero.logError(new Error("译文分块缓存写入失败。")); }
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: parallel ? 2 : 1 }, () => worker()));
  const failure = settled.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;

  const result = translated.map(chunk => chunk.text).join(" ").trim();
  if (!validScientificTranslation(text, result)) throw new Error("合并译文未通过科学文本校验。");
  const providers = new Set(translated.map(chunk => chunk.engineTag).filter(tag => tag !== "scientific:preserved"));
  return { text: result, engineTag: providers.size === 1 ? [...providers][0] : getMixedRouteCacheTag(engine) };
}

function getInternalReader(reader: any): any {
  return reader?._internalReader || reader;
}

function getActiveSDTView(reader: any): any {
  const internal = getInternalReader(reader);
  if (!internal) return null;

  const primary = internal._lastViewPrimary !== false || !internal._secondaryView;
  return primary ? internal._primarySDTView : internal._secondarySDTView;
}

function getSDTDocument(reader: any): Document | null {
  try {
    const view = getActiveSDTView(reader);
    return view?._iframeDocument || view?._iframe?.contentDocument || null;
  } catch (_) {
    return null;
  }
}

function getSDTStructure(reader: any): any | null {
  try {
    const view = getActiveSDTView(reader);
    return view?.getData?.()?.structure || view?._structure || null;
  } catch (_) {
    return null;
  }
}

function getDocumentRoot(doc: Document): HTMLElement | null {
  try {
    return doc.documentElement as HTMLElement | null;
  } catch (_) {
    return null;
  }
}

function isDeadObjectError(error: unknown): boolean {
  return /dead object|can't access dead object|cannot access dead object/i.test(String(error));
}

function nextGeneration(reader: any): number {
  const current = runStates.get(reader) || { generation: 0, running: false };
  current.cancellation?.cancel();
  current.generation += 1;
  current.running = true;
  current.cancellation = new CancellationToken();
  runStates.set(reader, current);
  return current.generation;
}

function cancelRun(reader: any): void {
  const current = runStates.get(reader) || { generation: 0, running: false };
  current.cancellation?.cancel();
  current.generation += 1;
  current.running = false;
  current.cancellation = undefined;
  runStates.set(reader, current);
}

function isCurrentRun(reader: any, generation: number, doc: Document): boolean {
  const state = runStates.get(reader);
  if (
    !state ||
    !state.running ||
    state.generation !== generation ||
    state.cancellation?.cancelled
  ) {
    return false;
  }

  try {
    return getSDTDocument(reader) === doc && !!doc.querySelector("#sdt-content");
  } catch (_) {
    return false;
  }
}

function getRunCancellation(reader: any, generation: number): CancellationToken {
  const state = runStates.get(reader);
  if (!state?.running || state.generation !== generation || !state.cancellation) {
    throw new RunCancelledError();
  }
  return state.cancellation;
}

function finishRun(reader: any, generation: number): void {
  const state = runStates.get(reader);
  if (!state || state.generation !== generation) return;
  state.running = false;
  state.cancellation = undefined;
}

async function ensureReadingMode(reader: any): Promise<Document> {
  let doc = getSDTDocument(reader);
  if (doc?.querySelector("#sdt-content")) return doc;

  const internal = getInternalReader(reader);
  if (!internal) {
    throw new Error("无法访问 Zotero PDF 阅读器。");
  }

  const primary = internal._lastViewPrimary !== false || !internal._secondaryView;
  if (typeof internal._setReadingMode === "function") {
    await internal._setReadingMode(primary, true);
  } else {
    throw new Error("当前 Zotero 版本未提供可用的阅读模式接口。请开启“阅读模式”后重试。");
  }

  for (let i = 0; i < 150; i++) {
    doc = getSDTDocument(reader);
    if (doc?.querySelector("#sdt-content")) return doc;
    await Zotero.Promise.delay(100);
  }

  throw new Error("Zotero 阅读模式加载超时。请关闭并重新打开 PDF 后重试。");
}

function installStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;

  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    [data-bilingual-graphic-fragment][hidden] { display: none !important; }
    .${TRANSLATION_CLASS}[data-state="loading"] {
      opacity: 0.62;
    }
    .${TRANSLATION_CLASS}[data-state="error"],
    .${TRANSLATION_CLASS}[data-state="paused"] {
      opacity: 0.78;
    }
  `;

  const target = doc.head || doc.documentElement;
  target?.append(style);
  const appearance = doc.createElement("style");
  target?.append(appearance);
  registerAppearanceStyle(appearance, "." + TRANSLATION_CLASS, () => refreshReadingLayout(doc));
}

function isTranslatableElement(element: HTMLElement): boolean {
  if (element.closest(`.${TRANSLATION_CLASS}`)) return false;
  if (element.hidden || element.closest("[data-bilingual-graphic-fragment]")) return false;

  const tag = element.tagName.toLowerCase();
  if (
    tag === "li" &&
    element.querySelector(
      "p[data-ref-path], h1[data-ref-path], h2[data-ref-path], h3[data-ref-path], h4[data-ref-path], h5[data-ref-path], h6[data-ref-path]",
    )
  ) {
    return false;
  }
  return true;
}

function parseRefPath(refPath: string): number[] {
  return refPath
    .split(".")
    .map((part) => Number(part))
    .filter((part) => Number.isFinite(part));
}

function compareRefPath(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function getPageIndexForRef(structure: any, refPath: string): number | undefined {
  const ref = parseRefPath(refPath);
  if (!ref.length) return undefined;
  const pages = structure?.catalog?.pages;
  if (!Array.isArray(pages)) return undefined;

  for (let i = 0; i < pages.length; i++) {
    const range = pages[i]?.contentRange;
    if (!Array.isArray(range) || range.length !== 2) continue;
    const start = Array.isArray(range[0]) ? range[0] : [];
    const end = Array.isArray(range[1]) ? range[1] : [];
    if (
      start.length &&
      end.length &&
      compareRefPath(ref, start) >= 0 &&
      compareRefPath(ref, end) < 0
    ) {
      return i;
    }
  }
  return undefined;
}

function collectParagraphs(
  doc: Document | HTMLElement,
  itemKey: string,
  structure: any,
  checkpoint: ZoteroCheckpoint,
  snapshot = false,
): { paragraphs: ReaderParagraph[]; excluded: boolean } {
  const selector = [
    "#sdt-content p[data-ref-path]",
    "#sdt-content h1[data-ref-path]",
    "#sdt-content h2[data-ref-path]",
    "#sdt-content h3[data-ref-path]",
    "#sdt-content h4[data-ref-path]",
    "#sdt-content h5[data-ref-path]",
    "#sdt-content h6[data-ref-path]",
    "#sdt-content figcaption[data-ref-path]",
    "#sdt-content aside.sdt-note[data-ref-path]",
    "#sdt-content li[data-ref-path]",
  ].join(",");

  const totalPages = Array.isArray(structure?.catalog?.pages) ? structure.catalog.pages.length : 0;
  const cutoff = getTranslationPageCount(totalPages);
  const translateAllPages = getTranslateAllPages();
  const elements = indexed(doc.querySelectorAll(selector)) as HTMLElement[];
  const paragraphs: ReaderParagraph[] = [];
  let excluded = false;

  for (const element of elements) {
    if (!isTranslatableElement(element)) continue;

    const sourceText = readingSourceText(element);
    if (sourceText.length < 2 || isScientificPreserveOnly(sourceText)) continue;

    const refPath = element.dataset.refPath || "";
    const pageIndex = getPageIndexForRef(structure, refPath);
    if ((!translateAllPages && element.closest(".sdt-reference")) ||
        (pageIndex !== undefined && pageIndex >= cutoff)) {
      excluded = true;
      continue;
    }

    const next = element.nextElementSibling as HTMLElement | null;
    const existing = next?.classList.contains(TRANSLATION_CLASS) && next.dataset.state === "done" &&
      next.dataset.sourceRefPath === refPath && next.textContent?.trim();
    if (snapshot || existing) {
      const valid = (text:string) => validScientificTranslation(sourceText,text);
      const entry = existing ? undefined : checkpoint.get(sourceText, valid);
      const translation = existing || (entry?.state === "done" && entry.text) ||
        peekTranslation(itemKey,sourceText,getRoutedCacheTags(getEngine()),valid) || "";
      paragraphs.push({refPath,sourceText,sourceElement:element,pageIndex,translation});
      continue;
    }
    const checkpointEntry = checkpoint.get(sourceText, value => validScientificTranslation(sourceText, value));
    const cached = checkpointEntry?.state === "done" ? undefined : loadRoutedCachedResponse(itemKey, sourceText, getEngine(), value => !validScientificTranslation(sourceText, value));
    if (cached) checkpoint.record(sourceText, { text: cached.text, tag: cached.engineTag });
    recordDiagnostic(getEngine(), "cache", cached || checkpointEntry?.state === "done" ? "hit" : "miss");
    paragraphs.push({
      refPath,
      sourceText,
      sourceElement: element,
      pageIndex,
      translation: (checkpointEntry?.state === "done" ? checkpointEntry.text : undefined) || cached?.text || "",
    });
  }

  return { paragraphs, excluded };
}

function readingSourceText(element: HTMLElement): string {
  return (element.textContent || "").replace(/\s+/gu, " ").trim();
}

function renderTranslationBlock(doc: Document, paragraph: ReaderParagraph): void {
  let source = paragraph.sourceElement;
  if (!source.closest("#sdt-content")?.isConnected) {
    const ref = Zotero.getMainWindow().CSS.escape(paragraph.refPath);
    const candidates = indexed(doc.querySelectorAll(`#sdt-content [data-ref-path="${ref}"]`)) as HTMLElement[];
    const replacement = candidates.find(element => element.tagName === source.tagName && readingSourceText(element) === paragraph.sourceText);
    if (!replacement) return;
    source = paragraph.sourceElement = replacement;
  }
  let block = source.nextElementSibling as HTMLDivElement | null;
  if (!block?.classList.contains(TRANSLATION_CLASS) || block.dataset.sourceRefPath !== paragraph.refPath) {
    block = doc.createElement("div");
    block.className = TRANSLATION_CLASS;
    block.lang = TARGET_LANG;
    block.dataset.sourceRefPath = paragraph.refPath;
    if (paragraph.pageIndex !== undefined) block.dataset.sourcePage = String(paragraph.pageIndex + 1);
    source.after(block);
  }
  paragraph.block = block;
  const display = paragraph.translation ? { state: "done", text: paragraph.translation }
    : paragraph.display || { state: "loading", text: "等待翻译…" };
  if (block.dataset.state !== display.state) block.dataset.state = display.state;
  if (blockText.get(block) === display.text && Boolean(block.querySelector("button")) === Boolean(paragraph.retry)
      && (!paragraph.translation || block.textContent === display.text)) return;
  blockText.set(block, display.text);
  block.textContent = display.text;
  if (paragraph.retry) {
    const retry = doc.createElement("button");
    retry.type = "button";
    retry.textContent = "重试本段";
    retry.addEventListener("click", event => {
      event.stopPropagation();
      paragraph.retry?.();
    });
    block.append(" ", retry);
  }
}

function clearTranslations(doc: Document): void {
  const nodes = indexed(doc.querySelectorAll(`.${TRANSLATION_CLASS}`)) as HTMLElement[];
  for (const node of nodes) {
    try {
      node.remove();
    } catch (_) {
      // Reader may have replaced the SDT iframe while cleaning up.
    }
  }

  const root = getDocumentRoot(doc);
  if (root) {
    delete root.dataset.bilingualReaderRunning;
    delete root.dataset.bilingualReaderTranslationTotal;
  }
  cleanupReadingLayout(doc);
}

function showError(reader: any, message: string): void {
  try {
    const win = reader?._iframeWindow;
    if (typeof win?.alert === "function") {
      win.alert(message);
      return;
    }
  } catch (_) {
    // Fall through to the Zotero main window.
  }

  try {
    Zotero.getMainWindow()?.alert(message);
  } catch (_) {
    Zotero.logError(new Error(message));
  }
}

function markUnfinishedPaused(doc: Document, paragraphs: ReaderParagraph[], text: string): void {
  for (const paragraph of paragraphs) {
    if (paragraph.translation || paragraph.display?.state === "error") continue;
    paragraph.display = { state: "paused", text };
    if (paragraph.block) renderTranslationBlock(doc, paragraph);
  }
}

function getViewportDistance(paragraph: ReaderParagraph, doc: Document): number {
  try {
    const rect = paragraph.sourceElement.getBoundingClientRect();
    const viewportHeight = doc.defaultView?.innerHeight || 0;
    if (rect.bottom >= 0 && rect.top <= viewportHeight) return 0;
    if (rect.top > viewportHeight) return rect.top - viewportHeight;
    return Math.abs(rect.bottom) + viewportHeight / 4;
  } catch (_) {
    return Number.MAX_SAFE_INTEGER;
  }
}

async function translateParagraphs(
  reader: any,
  doc: Document,
  itemID: number,
  itemKey: string,
  paragraphs: ReaderParagraph[],
  generation: number,
  engine: TranslationEngine,
  engineTag: string,
  checkpoint: ZoteroCheckpoint,
): Promise<void> {
  const maxErrors = getMaxConsecutiveErrors();
  const freeService = getServiceDefinition(engine)?.group === "free";
  const configuredConcurrent = getMaxConcurrent();
  const rotate = createTranslationRotation(engine);
  const concurrency = engine === "ollama" || (freeService && !rotate) ? 1 : configuredConcurrent;
  const pendingIndexes = paragraphs
    .map((paragraph, index) => (paragraph.translation ? -1 : index))
    .filter((index) => index >= 0);
  const documentOrder = pendingIndexes.slice();
  const viewportDistances = new Map(pendingIndexes.map(index => [index, getViewportDistance(paragraphs[index], doc)]));
  pendingIndexes.sort((a, b) => viewportDistances.get(a)! - viewportDistances.get(b)!);
  if (!pendingIndexes.length) { if (checkpoint.warning()) showError(reader, checkpoint.warning()); return; }

  const cancellation = getRunCancellation(reader, generation);
  const batches = prepareReadingBatches(pendingIndexes.map(index => paragraphs[index].sourceText),
    engine, itemID, cancellation, Boolean(rotate));
  const window = doc.defaultView;
  let dirty = false, dispatches = 0, oldest = 0;
  const onScroll = () => { dirty = true; };
  const onClose = () => cancellation.cancel();
  window?.addEventListener("scroll", onScroll, true);
  window?.addEventListener("resize", onScroll);
  window?.addEventListener("pagehide", onClose);
  function nextVisible(queued: number[]): number {
    if (++dispatches % 8 === 0) {
      while (oldest < documentOrder.length) {
        const position = queued.indexOf(documentOrder[oldest++]);
        if (position >= 0) return queued.splice(position, 1)[0];
      }
    }
    if (dirty) {
      const distances = new Map(queued.map(index => [index, getViewportDistance(paragraphs[index], doc)]));
      queued.sort((a, b) => distances.get(a)! - distances.get(b)!);
      dirty = false;
    }
    return queued.shift()!;
  }
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const index of pendingIndexes) {
    const text = paragraphs[index].sourceText;
    if (seen.has(text)) duplicated.add(text);
    seen.add(text);
  }
  seen.clear();
  const requests = new Map<string, Promise<TranslationResponse>>();
  const firstBudget = getParagraphTranslationBudget(engine);
  const service = engine === "pdftranslate" ? getResolvedPDFTranslateService() : engine;
  const retryBudget = getServiceDefinition(service)?.group === "free" ? FREE_RETRY_BUDGET_MS : firstBudget;
  const retryEnds = new Map<number, number>();
  const waitingForRetry = new Map<number, unknown>();
  function status(paragraph: ReaderParagraph, text: string) {
    if (!isCurrentRun(reader, generation, doc)) return;
    paragraph.display = { state: "loading", text };
    renderTranslationBlock(doc, paragraph);
  }
  function renderFailure(index: number, error: unknown) {
    const paragraph = paragraphs[index];
    const reason = error instanceof TranslationRouteError || error instanceof TranslationTimeoutError
      ? error.message : "翻译失败。";
    paragraph.display = { state: "error", text: reason };
    renderTranslationBlock(doc, paragraph);
  }
  async function requestParagraph(paragraph: ReaderParagraph, deadline: number, retry: boolean): Promise<TranslationResponse> {
    const text = paragraph.sourceText;
    function progress(phase: RoutePhase, id: string, part = "") {
      const service = getServiceDefinition(id)?.label || (id === "pdftranslate" ? "Translate for Zotero" : "Ollama");
      const label = phase === "queued" ? "等待翻译服务…" : phase === "switch" ? "正在切换翻译引擎…"
        : phase === "cooldown" ? "服务限流或冷却中…" : "正在翻译…";
      status(paragraph, (retry ? "第 1 次补译 · " : "") + label + " " + service + part);
    }
    const batch = retry ? undefined : batches.get(text);
    const batched = batch && (await batch(deadline, progress)).get(text);
    remainingTranslationTime(deadline);
    if (batched) return batched;
    return translateTextLimited(text, (chunk, index, total) => {
      if (!isCurrentRun(reader, generation, doc)) throw new RunCancelledError();
      if (isManagedService(engine)) assertServiceConfigured(engine);
      const part = total > 1 ? " · 分块 " + (index + 1) + "/" + total : "";
      return translateTextRouted(chunk, itemID, engine, cancellation, false, rotate?.(), deadline,
        (phase, id) => progress(phase, id, part));
    }, engine, itemKey, concurrency > 1 && Boolean(rotate));
  }

  try {
    const result = await runParagraphPass({
      items: pendingIndexes,
      concurrency,
      prioritize: nextVisible,
      retryWithoutSuccess: true,
      maxConsecutiveFailures: maxErrors,
      countsAsConsecutiveFailure: error => !(error instanceof TranslationTimeoutError ||
        error instanceof TranslationRouteError && error.rejectedTranslation && !error.transportFailure),
      shouldRetry: error => !(error instanceof TranslationRouteError && error.rejectedTranslationOnly),
      cancelled: () => cancellation.cancelled || !isCurrentRun(reader, generation, doc),
      isCancellation: error => isCancellationError(error) || isDeadObjectError(error),
      translate: async (paragraphIndex, retry) => {
        const paragraph = paragraphs[paragraphIndex];
        waitingForRetry.delete(paragraphIndex);
        const now = Date.now();
        if (!retry) retryEnds.set(paragraphIndex, now + firstBudget + retryBudget);
        const deadline = retry ? Math.min(now + retryBudget, retryEnds.get(paragraphIndex)!) : now + firstBudget;
        status(paragraph, retry ? "正在补译… 第 1 次重试" : "等待翻译…");
        const source = paragraph.sourceText;
        let request = requests.get(source);
        try {
          remainingTranslationTime(deadline);
          if (!request) {
            request = requestParagraph(paragraph, deadline, retry);
            if (duplicated.has(source)) requests.set(source, request);
          }
          const translated = await request;
          remainingTranslationTime(deadline);
          recordDiagnostic(engine, "paragraph", "success", undefined, retry ? 1 : 0, Date.now() - now);
          return translated;
        } catch (error) {
          if (requests.get(source) === request) requests.delete(source);
          recordDiagnostic(engine, "paragraph", error instanceof TranslationTimeoutError ? "timeout"
            : isCancellationError(error) ? "cancelled" : "failure", undefined, retry ? 1 : 0, Date.now() - now);
          throw error;
        }
      },
      success: (paragraphIndex, response) => {
        const paragraph = paragraphs[paragraphIndex];
        paragraph.translation = response.text;
        checkpoint.record(paragraph.sourceText, { text: response.text, tag: response.engineTag || engineTag });
        try { saveCachedTranslation(itemKey, paragraph.sourceText, response.text, response.engineTag || engineTag,
          value => !validScientificTranslation(paragraph.sourceText, value)); }
        catch (_) { Zotero.logError(new Error("普通译文缓存写入失败，保留当前译文。")); }
        renderTranslationBlock(doc, paragraph);
      },
      failure: (paragraphIndex, error, willRetry) => {
        checkpoint.record(paragraphs[paragraphIndex].sourceText);
        if (willRetry) {
          waitingForRetry.set(paragraphIndex, error);
          status(paragraphs[paragraphIndex], error instanceof TranslationTimeoutError
            ? "翻译超时，已加入补译队列" : "本段未完成，等待补译…");
        } else renderFailure(paragraphIndex, error);
      },
    });
    for (const [index, error] of waitingForRetry) renderFailure(index, error);
    checkpoint.flush();
    if (result.paused) markUnfinishedPaused(doc, paragraphs, "翻译服务连续失败，点击 🔄 补译。");
    if (checkpoint.warning()) showError(reader, checkpoint.warning());
  } finally {
    try {
      window?.removeEventListener("scroll", onScroll, true);
      window?.removeEventListener("resize", onScroll);
      window?.removeEventListener("pagehide", onClose);
    } catch (_) { /* The reader iframe may already be gone. */ }
  }
}

async function prepareAndRun(reader: any, refresh: boolean, retryParagraph?: ReaderParagraph): Promise<void> {
  const generation = nextGeneration(reader);
  let root: HTMLElement | null = null;
  let doc: Document | undefined;
  let paragraphs: ReaderParagraph[] = [];
  let checkpoint: ZoteroCheckpoint | undefined;
  try {
    try {
      doc = await ensureReadingMode(reader);
    } catch (error) {
      if (isDeadObjectError(error)) throw error;
      throw new ReadingModeUnavailable((error as Error).message);
    }
    if (!isCurrentRun(reader, generation, doc)) return;

    root = getDocumentRoot(doc);
    if (!root) throw new ReadingModeUnavailable("无法访问 Zotero 阅读模式页面。");
    if (refresh) clearTranslations(doc);

    const itemID = Number(reader?.itemID || 0);
    const item = itemID ? Zotero.Items.get(itemID) : null;
    const itemKey = String(item?.key || reader?.itemKey || itemID || "reader");
    if (!itemID) throw new Error("无法取得当前 PDF 的 Zotero 条目编号。");

    try {
      await (Zotero as any).SDT?.ensure?.(itemID, { isPriority: true });
    } catch (error) {
      Zotero.logError(error as Error);
    }
    if (!isCurrentRun(reader, generation, doc)) return;

    const engine = getEngine();
    const engineTag = getCacheEngineTag(undefined, engine);
    checkpoint = openTranslationCheckpoint(itemID, itemKey, engine, true);
    const readingContent = doc.querySelector("#sdt-content");
    if (readingContent) registerGraphicalAbstractCrops(getActiveSDTView(reader), readingContent);
    const collected = collectParagraphs(doc, itemKey, getSDTStructure(reader), checkpoint);
    if (retryParagraph) {
      const match = collected.paragraphs.find(paragraph => paragraph.refPath === retryParagraph.refPath &&
        paragraph.sourceText === retryParagraph.sourceText);
      if (!match) return;
      Object.assign(retryParagraph, match, { retry: undefined, display: undefined });
      paragraphs = [retryParagraph];
    } else paragraphs = collected.paragraphs;
    if (!paragraphs.length && collected.excluded) {
      showError(reader, "当前翻译范围内没有可翻译的段落。");
      return;
    }
    if (!paragraphs.length) {
      throw new ReadingModeUnavailable("当前阅读模式中没有检测到可翻译的正文段落。");
    }
    installStyles(doc);
    const readingDoc = doc;
    const reconcile = () => {
      for (const paragraph of paragraphs) {
        // Rebind only when Zotero replaced a source node or removed a translation block.
        if (paragraph.block && (!paragraph.block.isConnected || paragraph.sourceElement.nextElementSibling !== paragraph.block ||
            (paragraph.translation && paragraph.block.textContent !== paragraph.translation))) {
          renderTranslationBlock(readingDoc, paragraph);
        }
      }
    };
    if (!retryParagraph) observeReadingLayout(getActiveSDTView(reader), doc, reader, reconcile);
    for (const paragraph of paragraphs) if (paragraph.translation) renderTranslationBlock(doc, paragraph);
    if (!retryParagraph) root.dataset.bilingualReaderTranslationTotal = String(paragraphs.length);

    root.dataset.bilingualReaderRunning = "true";
    await translateParagraphs(reader, doc, itemID, itemKey, paragraphs, generation, engine, engineTag, checkpoint);
  } catch (error: any) {
    if (runStates.get(reader)?.generation === generation &&
        !isDeadObjectError(error) && !isCancellationError(error)) {
      if (error instanceof ReadingModeUnavailable) {
        try {
          const { openMinerUReadingFallback } = await import("./pdfNativeReadingPanel");
          if (runStates.get(reader)?.generation === generation) {
            await openMinerUReadingFallback(reader);
          }
        } catch (fallbackError) {
          if (!isDeadObjectError(fallbackError)) showError(reader, (fallbackError as Error).message);
        }
      } else {
        showError(reader, error?.message || String(error));
      }
    }
  } finally {
    checkpoint?.flush();
    if (runStates.get(reader)?.generation === generation) {
      finishRun(reader, generation);
      try {
        if (root) delete root.dataset.bilingualReaderRunning;
        if (doc) {
          markUnfinishedPaused(doc, paragraphs.filter(paragraph => paragraph.display?.state !== "paused"),
            "本段翻译已暂停。");
          for (const paragraph of paragraphs) {
            if (!paragraph.block || paragraph.translation) continue;
            paragraph.retry = () => {
              if (runStates.get(reader)?.running || getSDTDocument(reader) !== doc) return;
              paragraph.retry = undefined;
              renderTranslationBlock(doc, paragraph);
              void prepareAndRun(reader, false, paragraph);
            };
            renderTranslationBlock(doc, paragraph);
          }
        }
      } catch (_) {
        // Zotero can destroy the reading document while a request is pending.
      }
    }
    flushTranslationCacheIndex();
  }
}

export async function toggleBilingualReading(reader: any): Promise<void> {
  try {
    const { hasMinerUReadingFallback, cleanupNativeReadingPanel } = await import("./pdfNativeReadingPanel");
    if (hasMinerUReadingFallback(reader)) {
      cancelRun(reader);
      cleanupNativeReadingPanel(reader);
      return;
    }
    const doc = getSDTDocument(reader);
    if (runStates.get(reader)?.running || doc?.querySelector(`.${TRANSLATION_CLASS}`)) {
      cancelRun(reader);
      if (doc) clearTranslations(doc);
      return;
    }
    await prepareAndRun(reader, false);
  } catch (error) {
    if (!isDeadObjectError(error)) showError(reader, String(error));
  }
}

export async function refreshBilingualReading(reader: any): Promise<void> {
  const { cleanupNativeReadingPanel } = await import("./pdfNativeReadingPanel");
  cleanupNativeReadingPanel(reader);
  await prepareAndRun(reader, true);
}

function getPromptWindow(reader: any): any {
  try {
    return reader?._iframeWindow || Zotero.getMainWindow();
  } catch (_) {
    return Zotero.getMainWindow();
  }
}

export function configureTranslation(reader: any): void {
  try {
    const preferencesWindow = Zotero.Utilities.Internal.openPreferences(PREFERENCES_PANE_ID);
    if (preferencesWindow) return;
  } catch (error) {
    Zotero.logError(error as Error);
  }

  // Retain a minimal fallback for unusual installations where Zotero cannot
  // open a registered plugin preference pane.
  const win = getPromptWindow(reader);
  if (!win?.prompt) {
    showError(reader, "无法打开翻译设置窗口。请在 Zotero 设置 → 中英对照 中配置。");
    return;
  }

  const currentEngine = getEngine();
  const answer = win.prompt(
    "快速切换翻译后端:\n1 = Google 翻译（免 API Key）\n2 = Bing 翻译（免 API Key）\n3 = Translate for Zotero（默认）\n4 = Ollama\n\n完整设置请前往 Zotero 设置 → 中英对照。",
    currentEngine === "google"
      ? "1"
      : currentEngine === "bing"
        ? "2"
        : currentEngine === "pdftranslate"
          ? "3"
          : "4",
  );
  if (answer === null) return;

  if (String(answer).trim() === "4") {
    const url = win.prompt("Ollama 地址：", getOllamaURL() || DEFAULT_OLLAMA_URL);
    if (url === null) return;

    const model = win.prompt(
      "Ollama 模型名称：\n本地推荐：gpt-oss:20b\n云端可用：gpt-oss:120b-cloud",
      getOllamaModel() || DEFAULT_OLLAMA_MODEL,
    );
    if (model === null) return;

    setEngine("ollama");
    setOllamaURL(String(url));
    setOllamaModel(String(model));
    win.alert?.("已切换为 Ollama。点击 🔄 会清除旧结果并重新翻译。");
    return;
  }

  const choice = String(answer).trim();
  const selectedEngine: TranslationEngine =
    choice === "2" ? "bing" : choice === "3" ? "pdftranslate" : "google";
  setEngine(selectedEngine);
  win.alert?.("翻译后端已更新。点击 🔄 即可重新翻译。");
}

function createToolbarButton(
  doc: Document,
  className: string,
  text: string,
  title: string,
  onClick: (event: Event) => void,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.className = `toolbar-button ${className}`;
  button.type = "button";
  button.tabIndex = -1;
  button.textContent = text;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.style.minWidth = "34px";
  button.style.paddingInline = "5px";
  button.style.fontSize = "19px";
  button.style.lineHeight = "1";
  button.style.fontFamily = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  button.addEventListener("click", (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick(event);
  });
  return button;
}

export function renderBilingualToolbarButtons(event: any): void {
  const { reader, doc, append } = event || {};
  if (!reader || reader.type !== "pdf" || !doc || typeof append !== "function") return;

  if (!doc.querySelector(`.${TOOLBAR_BUTTON_CLASS}`)) {
    append(
      createToolbarButton(
        doc,
        TOOLBAR_BUTTON_CLASS,
        MAHJONG_EMOJI,
        "开启或关闭上下双语对照",
        () => void toggleBilingualReading(reader),
      ),
    );
  }

  if (!doc.querySelector(`.${REFRESH_BUTTON_CLASS}`)) {
    append(
      createToolbarButton(
        doc,
        REFRESH_BUTTON_CLASS,
        "🔄",
        "取消当前任务、清除错误结果，并按当前设置重新翻译",
        () => void refreshBilingualReading(reader),
      ),
    );
  }
}

export function cleanupBilingualReader(reader: any): void {
  cancelRun(reader);

  const internal = getInternalReader(reader);
  for (const view of [internal?._primarySDTView, internal?._secondarySDTView]) {
    try {
      const doc = view?._iframeDocument || view?._iframe?.contentDocument;
      if (doc) clearTranslations(doc);
    } catch (_) {
      // A split view's iframe may already have been destroyed.
    }
  }

  let toolbarDoc: Document | undefined;
  try {
    toolbarDoc = reader?._iframeWindow?.document as Document | undefined;
  } catch (_) {
    toolbarDoc = undefined;
  }

  const buttons = toolbarDoc
    ? (Array.from(
        toolbarDoc.querySelectorAll(`.${TOOLBAR_BUTTON_CLASS}, .${REFRESH_BUTTON_CLASS}`),
      ) as HTMLElement[])
    : [];
  for (const button of buttons) {
    button.remove();
  }
}

// Only called on an export clone. No SDT.ensure, request queue or live DOM writes.
export function fillExportSnapshot(reader:any, clone:HTMLElement) {
  const id = Number(reader.itemID);
  const key = String(Zotero.Items.get(id)?.key || reader.itemKey || id);
  const checkpoint = openTranslationCheckpoint(id,key,getEngine(),true);
  const {paragraphs} = collectParagraphs(clone,key,getSDTStructure(reader),checkpoint,true);
  let hits = 0;
  for (const paragraph of paragraphs) {
    if (!paragraph.translation) continue;
    const source = paragraph.sourceElement;
    let block = source.nextElementSibling as HTMLElement | null;
    if (!block?.classList.contains(TRANSLATION_CLASS)) {
      block = clone.ownerDocument!.createElement("div");
      block.className = TRANSLATION_CLASS;
      block.dataset.sourceRefPath = paragraph.refPath;
      source.after(block);
    }
    if (block.dataset.state === "done" && block.textContent?.trim()) continue;
    block.dataset.state = "done";
    block.textContent = paragraph.translation;
    hits++;
  }
  return {hits,total:paragraphs.length};
}

export function resumeMissingTranslations(reader:any) {
  return prepareAndRun(reader,false);
}
