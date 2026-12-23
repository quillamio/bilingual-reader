import {
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_SKIP_LAST_PAGES,
  getCacheMaxEntries,
  getTranslateAllPages,
  setCacheMaxEntries,
  setTranslateAllPages,
  DEFAULT_OLLAMA_URL,
  getEngine,
  getFreeRotation,
  setFreeRotation,
  getBelinKey,
  setBelinKey,
  getMaxCharsPerRequest,
  getMaxBatchParagraphs,
  getMaxConcurrent,
  getMaxConsecutiveErrors,
  getOllamaModel,
  getOllamaURL,
  getRequestGapMs,
  getRequestTimeoutMs,
  getSkipLastPages,
  setEngine,
  setMaxCharsPerRequest,
  setMaxBatchParagraphs,
  setMaxConcurrent,
  setMaxConsecutiveErrors,
  setOllamaModel,
  setOllamaURL,
  setRequestGapMs,
  setRequestTimeoutMs,
  setSkipLastPages,
} from "../settings";
import { enforceTranslationCacheLimit } from "../translationCache";
import { getCheckpointEnabled, setCheckpointEnabled } from "../zoteroCheckpoint";
import {
  SERVICE_CATALOG,
  getServiceDefinition,
  DICTIONARY_ONLY_SERVICES,
  getServiceSetting,
  updateServiceSettings,
  isManagedService,
} from "../serviceCatalog";
import { translateNativeParagraph } from "../nativeTranslation";
import { getCloudKey, setCloudKey } from "../pdfCloudParsers";

import { checkBelinConnection } from "../belinDocClient";
import { checkPaddleConnection } from "../paddleOCRClient";

import { getPDFDiagnosticReport } from "../pdfDiagnostics";
import { getDiagnosticReport } from "../taskDiagnostics";
import {
  DEFAULT_APPEARANCE, getTranslationAppearance, registerAppearanceStyle, setTranslationAppearance,
  type TranslationAppearance,
} from "../translationAppearance";

const PROJECT_URL = "https://github.com/quillamio/bilingual-reader";

function getElement<T extends HTMLElement>(doc: Document, id: string): T | null {
  return doc.getElementById(id) as T | null;
}

function setStatus(doc: Document, message: string): void {
  const status = getElement<HTMLElement>(doc, "bilingualreader-settings-status");
  if (status) status.textContent = message;
}

type FeedbackState = "pending" | "success" | "error";

function setFeedback(doc: Document, name: string, message = "", state?: FeedbackState): void {
  const status = getElement<HTMLElement>(doc, "bilingualreader-" + name + "-status");
  if (!status) return;
  const palette = {
    pending: ["#1e40af", "#dbeafe"],
    success: ["#166534", "#dcfce7"],
    error: ["#991b1b", "#fee2e2"],
  };
  const [color, background] = state ? palette[state] : ["", ""];
  status.dataset.state = state || "";
  status.style.color = color;
  status.style.backgroundColor = background;
  status.style.padding = state ? "3px 6px" : "";
  status.style.borderRadius = state ? "4px" : "";
  status.textContent = message;
}

function onPreferenceEdit<T extends HTMLInputElement | HTMLSelectElement>(
  control: T | null,
  save: (control: T) => void,
  saveOnInput = true,
): void {
  const doc = control?.ownerDocument;
  if (!control || !doc) return;
  const commit = () => {
    try {
      const previousError = control.title;
      save(control);
      const status = getElement<HTMLElement>(doc, "bilingualreader-settings-status");
      if (previousError && status?.textContent === previousError) status.textContent = "";
      control.removeAttribute("aria-invalid");
      control.removeAttribute("title");
    } catch (error) {
      const message = (error as Error).message;
      control.setAttribute("aria-invalid", "true");
      control.title = message;
      setStatus(doc, message);
    }
  };
  control.addEventListener("change", commit);
  if (saveOnInput && control.localName === "input" && (control as HTMLInputElement).type !== "checkbox") {
    control.addEventListener("input", commit);
  }
}

function bindTextPreference(
  doc: Document, id: string, value: string, save: (value: string) => void,
): void {
  const input = getElement<HTMLInputElement>(doc, id);
  if (!input) return;
  input.value = value;
  onPreferenceEdit(input, (control) => save(control.value));
}

async function requestCredentialProbe(
  method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string>, body?: string | ArrayBuffer,
) {
  try {
    const result = await Zotero.HTTP.request(method, url, {
      headers, body: body instanceof ArrayBuffer ? new Uint8Array(body) : body,
      responseType: "json", timeout: 12000, successCodes: false, followRedirects: false,
      noCache: true, debug: false, errorDelayMax: 0,
    });
    return { status: result.status, response: result.response };
  } catch (error: any) {
    const status = Number(error?.status || error?.xmlhttp?.status);
    throw new Error(status >= 400 && status < 600 ? `服务返回 HTTP ${status}。` : "连接超时或网络异常。");
  }
}

function bindCloudCredential(
  doc: Document, name: string, field: string, get: () => string, save: (value: string) => void,
  check: (value: string) => Promise<void>,
): void {
  const input = getElement<HTMLInputElement>(doc, "bilingualreader-" + field);
  const saveButton = getElement<HTMLButtonElement>(doc, "bilingualreader-" + name + "-save");
  const testButton = getElement<HTMLButtonElement>(doc, "bilingualreader-" + name + "-test");
  const status = getElement(doc, "bilingualreader-" + name + "-status");
  if (!input || !testButton || !status) return;
  input.value = get();
  input.addEventListener("input", () => setFeedback(doc, name));
  saveButton?.addEventListener("click", () => {
    const value = input.value.trim();
    try {
      save(value);
      input.value = value;
      setFeedback(doc, name, value ? "已保存" : "已清除", "success");
    } catch (_) {
      setFeedback(doc, name, "无法保存，请重试。", "error");
    }
  });
  testButton.addEventListener("click", async () => {
    const value = input.value.trim();
    if (!value) {
      setFeedback(doc, name, "请先填写 API 凭据。", "error");
      return;
    }
    if (testButton.disabled) return;
    testButton.disabled = true;
    setFeedback(doc, name, "正在测试…", "pending");
    const stillTesting = () => input.value.trim() === value && status.dataset.state === "pending";
    try {
      await check(value);
      if (stillTesting()) setFeedback(doc, name, value === get() ? "连接成功" : "连接成功 · 点击保存应用", "success");
    } catch (error) {
      if (stillTesting()) setFeedback(doc, name, "测试失败 · " + (error as Error).message, "error");
    } finally {
      testButton.disabled = false;
    }
  });
}

function updateBackendVisibility(doc: Document): void {
  const engine = getElement<HTMLSelectElement>(doc, "bilingualreader-engine")?.value;
  const pdfSection = getElement<HTMLElement>(doc, "bilingualreader-pdftranslate-section");
  const ollamaSection = getElement<HTMLElement>(doc, "bilingualreader-ollama-section");
  if (pdfSection) pdfSection.hidden = engine !== "pdftranslate";
  if (ollamaSection) ollamaSection.hidden = engine !== "ollama";
  const configSection = getElement<HTMLElement>(doc, "bilingualreader-service-config-section");
  if (configSection) configSection.hidden = !engine || !isManagedService(engine);
  renderServiceFields(doc, engine || "");
}


const HTML_NS = "http://www.w3.org/1999/xhtml";

function html(doc: Document, name: string): HTMLElement {
  return doc.createElementNS(HTML_NS, name) as HTMLElement;
}

function renderServiceSelector(doc: Document): void {
  const select = getElement<HTMLSelectElement>(doc, "bilingualreader-engine");
  if (!select) return;
  while (select.firstChild) select.removeChild(select.firstChild);
  const pdfTranslate = html(doc, "option") as HTMLOptionElement;
  pdfTranslate.value = "pdftranslate";
  pdfTranslate.textContent = "Translate for Zotero（默认）";
  select.append(pdfTranslate);

  const names: Record<string, string> = {
    free: "免 API Key（在线网页翻译）",
    api: "需 API Key（各自配置密钥）",
    local: "自托管服务（指定本地地址）",
  };
  for (const group of ["free", "api", "local"]) {
    const optgroup = html(doc, "optgroup") as HTMLOptGroupElement;
    optgroup.label = names[group];
    for (const service of SERVICE_CATALOG.filter((item) => item.group === group)) {
      const option = html(doc, "option") as HTMLOptionElement;
      option.value = service.id;
      option.textContent = service.label;
      optgroup.append(option);
    }
    select.append(optgroup);
  }
  const ollama = html(doc, "option") as HTMLOptionElement;
  ollama.value = "ollama";
  ollama.textContent = "Ollama 本地 / 云端";
  select.append(ollama);
}

function renderServiceFields(doc: Document, id: string): void {
  const target = getElement<HTMLElement>(doc, "bilingualreader-service-fields");
  const hint = getElement<HTMLElement>(doc, "bilingualreader-service-config-hint");
  if (!target) return;
  while (target.firstChild) target.removeChild(target.firstChild);
  const definition = getServiceDefinition(id);
  if (!definition) return;
  if (hint) {
    hint.textContent = definition.help || (definition.fields.length
      ? "密钥和服务配置保存在本机。"
      : "此服务无需配置。");
  }
  for (const field of definition.fields) {
    const wrap = html(doc, "div");
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.gap = "12px";
    const label = html(doc, "label") as HTMLLabelElement;
    label.textContent = field.label;
    label.style.minWidth = "210px";
    label.style.maxWidth = "210px";
    const elementId = "bilingualreader-service-field-" + field.key;
    label.htmlFor = elementId;
    let input: HTMLInputElement | HTMLSelectElement;
    if (field.type === "select") {
      const select = html(doc, "select") as HTMLSelectElement;
      for (const optionSpec of field.options || []) {
        const option = html(doc, "option") as HTMLOptionElement;
        option.value = optionSpec.value;
        option.textContent = optionSpec.label;
        select.append(option);
      }
      input = select;
    } else {
      const textInput = html(doc, "input") as HTMLInputElement;
      textInput.type = field.type === "password" ? "password" : "text";
      textInput.autocomplete = "off";
      input = textInput;
    }
    input.id = elementId;
    input.style.flex = "1";
    input.style.minWidth = "200px";
    input.style.padding = "5px 6px";
    input.value = getServiceSetting(id, field.key);
    onPreferenceEdit(input, (control) => {
      if (control.value.trim() !== getServiceSetting(id, field.key)) setFeedback(doc, "engine");
      updateServiceSettings(id, { [field.key]: control.value });
    });
    wrap.append(label, input);
    target.append(wrap);
  }
}
async function testSelectedService(doc: Document): Promise<void> {
  const engine = getElement<HTMLSelectElement>(doc, "bilingualreader-engine")?.value || "";
  if (!isManagedService(engine)) return;
  const button = getElement<HTMLButtonElement>(doc, "bilingualreader-test-service");
  if (button?.disabled) return;
  const invalidField = doc.querySelector<HTMLElement>(
    '#bilingualreader-service-fields [aria-invalid="true"]',
  );
  if (invalidField) {
    invalidField.focus();
    setFeedback(doc, "engine", invalidField.title, "error");
    return;
  }
  if (button) button.disabled = true;
  const status = getElement<HTMLElement>(doc, "bilingualreader-engine-status");
  setFeedback(doc, "engine", "正在测试…", "pending");
  try {
    const result = await translateNativeParagraph("The patient received treatment.", engine);
    if (getEngine() === engine && status?.dataset.state === "pending") {
      setFeedback(doc, "engine", "连接成功 · " + result.slice(0, 80), "success");
    }
  } catch (error: any) {
    if (getEngine() === engine && status?.dataset.state === "pending") {
      setFeedback(doc, "engine", "测试失败 · " + (error?.message || "未知错误"), "error");
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function testOllama(doc: Document): Promise<void> {
  const url = (
    getElement<HTMLInputElement>(doc, "bilingualreader-ollama-url")?.value || DEFAULT_OLLAMA_URL
  ).replace(/\/+$/, "");
  const model =
    getElement<HTMLInputElement>(doc, "bilingualreader-ollama-model")?.value ||
    DEFAULT_OLLAMA_MODEL;

  const button = getElement<HTMLButtonElement>(doc, "bilingualreader-test-ollama");
  if (button?.disabled) return;
  if (button) button.disabled = true;
  setFeedback(doc, "engine", "正在测试…", "pending");
  const status = getElement<HTMLElement>(doc, "bilingualreader-engine-status");
  try {
    const xhr = await Zotero.HTTP.request("GET", `${url}/api/tags`, {
      responseType: "json",
      timeout: 15000,
    });
    if (!xhr || xhr.status < 200 || xhr.status >= 300) {
      throw new Error(`HTTP ${xhr?.status || "unknown"}`);
    }

    const response: any = xhr.response;
    const models = Array.isArray(response?.models)
      ? response.models
          .map((entry: any) => String(entry?.name || entry?.model || ""))
          .filter(Boolean)
      : [];
    if (getEngine() !== "ollama" || status?.dataset.state !== "pending") return;
    const hasModel = models.includes(model);
    if (models.length) {
      setFeedback(doc, "engine", hasModel ? `连接成功 · 已检测到 ${model}`
        : `连接成功 · 本地列表未找到 ${model}`, "success");
    } else {
      setFeedback(doc, "engine", "连接成功 · 本地模型列表为空", "success");
    }
  } catch (error: any) {
    if (getEngine() === "ollama" && status?.dataset.state === "pending") {
      setFeedback(doc, "engine", `连接失败 · ${error?.message || String(error)}`, "error");
    }
  } finally {
    if (button) button.disabled = false;
  }
}

function updatePDFTranslateStatus(doc: Document): void {
  const api = (Zotero as any).PDFTranslate?.api;
  const target = getElement<HTMLElement>(doc, "bilingualreader-pdftranslate-status");
  if (!target) return;

  if (!api?.translate) {
    target.textContent = "未检测到 Translate for Zotero。请先安装并启用该插件。";
    return;
  }

  let version = "";
  try {
    version = api.getVersion?.() || "";
  } catch (_) {
    version = "";
  }

  target.textContent = `使用 Translate for Zotero${version ? " " + version : ""} 的默认服务。`;
}

function registerExternalLink(doc: Document, id: string, url: string): void {
  getElement<HTMLAnchorElement>(doc, id)?.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      const launcher = (Zotero as any).launchURL;
      if (typeof launcher === "function") launcher(url);
      else doc.defaultView?.open(url, "_blank");
    },
  );
}

function bindTranslationAppearance(doc: Document): void {
  const section = getElement(doc, "bilingualreader-appearance-section");
  if (!section) return;
  const style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style") as HTMLStyleElement;
  section.append(style);
  registerAppearanceStyle(style, "#br-appearance-example");
  const controls = [
    ["preset", "preset"], ["font", "font"], ["size", "size"], ["lineHeight", "line-height"],
    ["accent", "accent"], ["color", "color"], ["customColor", "custom-color"], ["bold", "bold"],
    ["italic", "italic"], ["background", "background"], ["opacity", "opacity"],
    ["before", "before"], ["after", "after"], ["localFont", "local-font"],
  ] as const;
  const sync = () => {
    const value = getTranslationAppearance();
    for (const [key, id] of controls) {
      const control = getElement<HTMLInputElement | HTMLSelectElement>(doc, "br-appearance-" + id);
      if (!control) continue;
      if (key === "customColor" || key === "bold" || key === "italic") (control as HTMLInputElement).checked = value[key];
      else control.value = String(value[key]);
      if (key === "color") control.disabled = !value.customColor;
      if (key === "localFont") control.disabled = value.font !== "custom";
      if (key === "background" || key === "opacity") control.disabled = value.preset !== "highlight";
    }
  };
  sync();
  for (const [key, id] of controls) {
    const control = getElement<HTMLInputElement | HTMLSelectElement>(doc, "br-appearance-" + id);
    onPreferenceEdit(control, input => {
      const next = getTranslationAppearance();
      let value: string | number | boolean = input.value;
      if (key === "customColor" || key === "bold" || key === "italic") value = (input as HTMLInputElement).checked;
      if (key === "size" || key === "lineHeight" || key === "opacity" || key === "before" || key === "after") {
        if (!input.validity.valid || !Number.isFinite((input as HTMLInputElement).valueAsNumber)) {
          throw new Error("请输入有效范围内的数值。");
        }
        value = (input as HTMLInputElement).valueAsNumber;
      }
      setTranslationAppearance({ ...next, [key]: value } as TranslationAppearance);
      sync();
    }, key === "accent" || key === "color" || key === "background");
  }
  getElement<HTMLButtonElement>(doc, "br-appearance-reset")?.addEventListener("click", () => {
    setTranslationAppearance(DEFAULT_APPEARANCE);
    sync();
  });
}

export async function registerPrefsScripts(window: Window): Promise<void> {
  const doc = window.document;
  const root = getElement<HTMLElement>(doc, "bilingualreader-settings-root");
  if (!root || root.dataset.initialized === "true") return;
  root.dataset.initialized = "true";

  bindTranslationAppearance(doc);
  getElement<HTMLButtonElement>(doc, "br-copy-pdf")?.addEventListener("click", () => {
    Zotero.Utilities.Internal.copyTextToClipboard(getPDFDiagnosticReport());
    const status = getElement<HTMLElement>(doc, "br-diagnostics-status");
    if (status) status.textContent = "已复制 PDF 导出诊断";
  });
  getElement<HTMLButtonElement>(doc, "br-copy-diagnostics")?.addEventListener("click", () => {
    Zotero.Utilities.Internal.copyTextToClipboard(getDiagnosticReport());
    const status = getElement<HTMLElement>(doc, "br-diagnostics-status");
    if (status) status.textContent = "已复制";
  });
  renderServiceSelector(doc);
  const engine = getElement<HTMLSelectElement>(doc, "bilingualreader-engine");
  if (engine) engine.value = getEngine();
  onPreferenceEdit(engine, (control) => {
    setEngine(control.value);
    updateBackendVisibility(doc);
    setFeedback(doc, "engine");
  });

  bindTextPreference(doc, "bilingualreader-ollama-url", getOllamaURL(), (value) => {
    if (value !== getOllamaURL()) setFeedback(doc, "engine");
    setOllamaURL(value);
  });
  bindTextPreference(doc, "bilingualreader-ollama-model", getOllamaModel(), (value) => {
    if (value !== getOllamaModel()) setFeedback(doc, "engine");
    setOllamaModel(value);
  });

  bindCloudCredential(doc, "belin", "belin-key", getBelinKey, setBelinKey,
    key => checkBelinConnection(async (method, url, headers, body) => {
      const result = await requestCredentialProbe(method, url, headers, body);
      if (result.status !== 200) throw new Error(`BelinDoc 服务返回 HTTP ${result.status}。`);
      return result.response;
    }, key));
  bindCloudCredential(doc, "paddleocr", "cloud-paddleocr-key", () => getCloudKey("paddleocr"),
    value => setCloudKey("paddleocr", value), key => checkPaddleConnection(key,
      Zotero.getMainWindow().crypto.randomUUID(), (url, headers) => requestCredentialProbe("GET", url, headers)));
  const allPages = getElement<HTMLInputElement>(doc, "bilingualreader-translate-all-pages");
  const nonReferences = getElement<HTMLInputElement>(doc, "bilingualreader-translate-non-references");
  const skipPages = getElement<HTMLInputElement>(doc, "bilingualreader-skip-last-pages");
  const updatePageRange = () => {
    const all = getTranslateAllPages();
    if (allPages) allPages.checked = all;
    if (nonReferences) nonReferences.checked = !all;
    if (skipPages) skipPages.disabled = all;
  };
  updatePageRange();
  for (const [input, all] of [[allPages, true], [nonReferences, false]] as const) {
    onPreferenceEdit(input, ({ checked }) => {
      if (!checked) return;
      setTranslateAllPages(all);
      updatePageRange();
    }, false);
  }

  const numberPreferences = [
    ["skip-last-pages", () => getSkipLastPages() || DEFAULT_SKIP_LAST_PAGES, setSkipLastPages],
    ["cache-max-entries", getCacheMaxEntries, (count: number) => {
      if (getCacheMaxEntries() === count) return;
      setCacheMaxEntries(count);
      enforceTranslationCacheLimit();
    }],
    ["max-concurrent", getMaxConcurrent, setMaxConcurrent],
    ["request-gap", getRequestGapMs, setRequestGapMs],
    ["max-chars", getMaxCharsPerRequest, setMaxCharsPerRequest],
    ["max-batch-paragraphs", getMaxBatchParagraphs, setMaxBatchParagraphs],
    ["max-errors", getMaxConsecutiveErrors, setMaxConsecutiveErrors],
    ["request-timeout", getRequestTimeoutMs, setRequestTimeoutMs],
  ] as const;
  for (const [id, get, set] of numberPreferences) {
    const input = getElement<HTMLInputElement>(doc, "bilingualreader-" + id);
    if (input) input.value = String(get());
    onPreferenceEdit(input, (control) => {
      if (!control.validity.valid || !Number.isFinite(control.valueAsNumber)) {
        throw new Error(`请输入 ${control.min} 到 ${control.max} 之间的整数。`);
      }
      set(control.valueAsNumber);
    // Commit cache size after editing so intermediary digits cannot evict entries.
    }, id !== "cache-max-entries");
  }

  const freeRotation = getElement<HTMLInputElement>(doc, "bilingualreader-free-rotation");
  if (freeRotation) freeRotation.checked = getFreeRotation();
  onPreferenceEdit(freeRotation, control => setFreeRotation(control.checked));

  const checkpointEnabled = getElement<HTMLInputElement>(doc, "bilingualreader-checkpoint-enabled");
  if (checkpointEnabled) checkpointEnabled.checked = getCheckpointEnabled();
  onPreferenceEdit(checkpointEnabled, control => setCheckpointEnabled(control.checked));
  updateBackendVisibility(doc);
  updatePDFTranslateStatus(doc);
  registerExternalLink(doc, "bilingualreader-github-link", PROJECT_URL);
  const dictionaryNote = getElement<HTMLElement>(doc, "bilingualreader-dictionary-note");
  if (dictionaryNote) {
    dictionaryNote.textContent = "词典类服务仅支持查词：" +
      DICTIONARY_ONLY_SERVICES.join("、") + "。";
  }
  getElement<HTMLButtonElement>(doc, "bilingualreader-test-service")?.addEventListener(
    "click",
    () => { void testSelectedService(doc); },
  );

  getElement<HTMLButtonElement>(doc, "bilingualreader-test-ollama")?.addEventListener(
    "click",
    () => {
      void testOllama(doc);
    },
  );
}
