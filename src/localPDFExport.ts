import { PDFDocument } from "pdf-lib";
import { getLocalPDFURL, getLocalPDFToken } from "./settings";
import { validateDoclingEndpoint } from "./pdfNativeDocling";
import { readOriginalAttachment, writePDFFile, pairTranslatedPDF } from "./pdfVectorExport";
import { importExportedPDF, showPDFExportComplete } from "./readerUI";
import { waitForPDFExport, withPDFOperationDeadline } from "./pdfOperationDeadline";
import { BELIN_OUTPUT_LIMIT, checkBelinPDF } from "./belinDocClient";
import { PDFExportCancelledError, type PDFExportTask } from "./pdfExportTask";
import { recordDiagnostic } from "./taskDiagnostics";

const PDF2ZH_PREFS = "extensions.zotero.pdf2zh.";
const PDF2ZH_PORT = "http://localhost:8890";
const MAX_INPUT = 30 * 1024 * 1024;
const PDF2ZH_OPTIONS = [
  "service", "next_service", "engine", "sourceLang", "targetLang", "threadNum",
  "qps", "poolSize", "babeldoc", "skipSubsetFonts", "fontFile", "fontFamily",
  "ocr", "autoOcr", "disableGlossary", "skipClean", "disableRichTextTranslate",
  "enhanceCompatibility", "translateTableText",
] as const;
let active = false;

function localAddress(value: string): string {
  try {
    return validateDoclingEndpoint(value.trim());
  } catch (_) {
    throw new Error("PDF2zh 服务地址必须是本机 HTTP 根地址。");
  }
}

function pdf2zhPreference(name: string): unknown {
  return Zotero.Prefs.get(PDF2ZH_PREFS + name, true);
}

async function localRequest<T>(base: string, path: string, options: RequestInit,
  read: (response: Response) => Promise<T>, task?: PDFExportTask, timeout = 15000): Promise<T> {
  const main = Zotero.getMainWindow();
  const abort = new main.AbortController();
  try {
    return await withPDFOperationDeadline("PDF2zh " + path.split("?")[0], timeout, async () => {
      let response: Response;
      try {
        response = await main.fetch(base + path, {
          ...options, credentials: "omit", redirect: "error", cache: "no-store", signal: abort.signal,
        });
      } catch (_) {
        task?.throwIfCancelled();
        throw new Error("无法连接本机 PDF2zh 服务。请启动 PDF2zh Server 后重试。");
      }
      if (!response.ok) throw new Error(`PDF2zh 服务返回 HTTP ${response.status}。请查看本机服务日志。`);
      return read(response);
    }, () => abort.abort(), task);
  } finally { abort.abort(); }
}

async function readPDF(response: Response): Promise<Uint8Array> {
  if (Number(response.headers.get("Content-Length")) > BELIN_OUTPUT_LIMIT) {
    throw new Error("PDF2zh 的输出超过 150 MB。");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  try { checkBelinPDF(bytes); } catch (_) { throw new Error("PDF2zh 返回的文件不是完整 PDF，或超过 150 MB。"); }
  return bytes;
}

function dataURL(bytes: Uint8Array): Promise<string> {
  const win = Zotero.getMainWindow();
  return new Promise((resolve, reject) => {
    const reader = new win.FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("PDF2zh 无法读取原始 PDF。"));
    reader.onerror = () => reject(new Error("PDF2zh 无法读取原始 PDF。"));
    reader.readAsDataURL(new win.Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }));
  });
}

function pdf2zhOptions(): Record<string, unknown> {
  const options: Record<string, unknown> = {
    engine: "pdf2zh_next", sourceLang: "en", targetLang: "zh-CN",
    mono: "true", dual: "false", mono_cut: "false", dual_cut: "false",
    crop_compare: "false", compare: "false", noDual: "true", noMono: "false",
    noWatermark: "true", skipLastPages: "0", onlyIncludeTranslatedPage: "false",
  };
  for (const key of PDF2ZH_OPTIONS) {
    const value = pdf2zhPreference(key);
    if (["string", "number", "boolean"].includes(typeof value) && value !== "") options[key] = String(value);
  }
  if (!["pdf2zh", "pdf2zh_next"].includes(String(options.engine))) {
    throw new Error("请在 Zotero PDF2zh 设置中选用 PDF2zh 或 PDF2zh-next 引擎。");
  }
  const service = options.engine === "pdf2zh" ? options.service : options.next_service;
  const configs = (Zotero as any).pdf2zh?.data?.llmApis?.map;
  if (typeof configs?.values === "function") {
    for (const config of configs.values()) {
      if (config?.activate && config.service === service) {
        const { service, model, apiKey, apiUrl, extraData } = config;
        options.llm_api = { service, model, apiKey, apiUrl, extraData };
        break;
      }
    }
  }
  return options;
}

interface PDF2zhJob {
  taskId?: string | number;
  task_id?: string | number;
  status?: string;
  progress?: number;
  finished?: boolean;
  fileList?: unknown[];
  message?: string;
  error?: string;
  result?: Pick<PDF2zhJob, "status" | "fileList" | "message" | "error">;
}

interface PDF2zhResponse extends PDF2zhJob {
  version?: string;
  tasks?: PDF2zhJob[];
  history?: PDF2zhJob[];
}

function taskID(record?: PDF2zhJob): string {
  const value = record?.taskId ?? record?.task_id;
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function pdf2zhFailure(job: PDF2zhJob, engine: unknown): Error {
  const name = engine === "google" ? "Google 引擎" : engine === "bing" ? "Bing 引擎" : "所选翻译引擎";
  const details = [job.error, job.message, job.result?.error, job.result?.message]
    .filter((value): value is string => typeof value === "string").join("\n");
  if (/\b(?:HTTP(?:Error| status)?[ :]+429|429 Client Error|Too Many Requests)\b/iu.test(details)) {
    return new Error(`PDF2zh 的 ${name} 请求被限流（HTTP 429）。请稍后重试，或在 Zotero PDF2zh 设置中切换翻译引擎。`);
  }
  return new Error(`PDF2zh 的 ${name} 未完成翻译。请查看本机 PDF2zh Server 终端中堆栈之前的第一条错误。`);
}

async function translateWithPDF2zhServer(base: string, original: Uint8Array, task?: PDFExportTask): Promise<Uint8Array> {
  const json = (path: string, options: RequestInit = {}, timeout?: number) =>
    localRequest(base, path, options, async response => await response.json() as PDF2zhResponse, task, timeout);
  task?.reportProgress("正在连接 PDF2zh 本机服务…");
  const health = await json("/health");
  if (health?.status !== "ok" || typeof health?.version !== "string" ||
    typeof health?.message !== "string" || !/pdf2zh/iu.test(health.message)) {
    throw new Error("本机地址未返回 PDF2zh Server 的健康状态。");
  }

  const fileStem = "bilingual-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  const options = pdf2zhOptions();
  const engine = options.engine === "pdf2zh" ? options.service : options.next_service;
  task?.reportProgress("正在提交 PDF2zh 本机翻译…");
  const fileContent = await dataURL(original);
  const submission = await json("/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-PDF2zh-Protocol": "accepted" },
    body: JSON.stringify({ ...options, fileName: fileStem + ".pdf", fileContent, asyncJob: true }),
  }, 120000);
  let result = submission;
  if (submission?.status === "accepted") {
    const id = taskID(submission);
    if (!id) throw new Error("PDF2zh 本机服务未返回任务编号。");
    const deadline = Date.now() + 60 * 60 * 1000;
    let noFileSince: number | undefined;
    task?.reportProgress("PDF2zh 本机排队或翻译中…");
    while (Date.now() < deadline) {
      const tasks = (await json("/api/tasks"))?.tasks;
      let status = Array.isArray(tasks) ? tasks.find(record => taskID(record) === id) : undefined;
      if (!status) {
        const history = (await json("/api/history"))?.history;
        status = Array.isArray(history) ? history.find(record => taskID(record) === id) : undefined;
      }
      if (status) {
        const phase = status.status;
        if (["failed", "error", "cancelled", "失败", "取消", "已取消"].includes(phase || "") ||
          ["failed", "error"].includes(status.result?.status || "")) {
          throw pdf2zhFailure(status, engine);
        }
        const files = status.result?.fileList ?? status.fileList;
        if (status.finished === true || ["success", "完成"].includes(phase || "") || status.result?.status === "success") {
          if (Array.isArray(files) && files.length > 0) {
            result = { status: "success", fileList: files };
            break;
          }
          noFileSince ??= Date.now();
          if (Date.now() - noFileSince >= 20000) throw new Error("PDF2zh 任务已结束，服务未返回 PDF 文件。");
        } else if (typeof status.progress === "number" && status.progress >= 0 && status.progress <= 100) {
          task?.reportProgress("PDF2zh 本机翻译", Math.round(status.progress), 100);
        }
      }
      await waitForPDFExport(1500, task);
    }
  }
  if (["failed", "error"].includes(result?.status || "")) throw pdf2zhFailure(result, engine);
  if (result?.status !== "success" || !Array.isArray(result.fileList)) {
    throw new Error("PDF2zh 未完成本机翻译。请查看服务任务记录。");
  }
  const files = result.fileList.filter((name): name is string => typeof name === "string" &&
    name.length < 240 && name.startsWith(fileStem) && /^[\w.-]+[.-]mono\.pdf$/iu.test(name));
  if (files.length !== 1) throw new Error("PDF2zh 未返回该任务的唯一译文 PDF。");
  task?.reportProgress("正在读取 PDF2zh 译文…");
  return localRequest(base, "/translatedFile/" + encodeURIComponent(files[0]), {}, readPDF, task, 180000);
}

export async function exportLocalPDF(attachment: Zotero.Item, task?: PDFExportTask): Promise<void> {
  if (active) throw new Error("已有 PDF2zh 本机任务，请等待完成后再导出。");
  const token = getLocalPDFToken();
  if (token && !/^[A-Za-z0-9_-]{24,128}$/u.test(token)) throw new Error("本机 PDF2zh 桥接服务令牌无效。");
  const installedURL = pdf2zhPreference("new_serverip");
  const base = localAddress(token ? getLocalPDFURL() : typeof installedURL === "string" && installedURL ? installedURL : PDF2ZH_PORT);
  active = true;
  let temp: any;
  try {
    task?.reportProgress("正在读取原始 PDF…");
    const original = await readOriginalAttachment(attachment, task);
    if (original.length > MAX_INPUT) throw new Error("本机 PDF2zh 导出上限为 30 MB。");
    let result: Uint8Array;
    if (token) {
      task?.reportProgress("PDF2zh 本机翻译中…");
      result = await localRequest(base, "/translate?engine=pdf2zh-next&output=mono", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/pdf" },
        body: original as Uint8Array<ArrayBuffer>,
      }, readPDF, task, 31 * 60 * 1000);
    } else {
      result = await translateWithPDF2zhServer(base, original, task);
    }
    task?.throwIfCancelled();
    const translated = await PDFDocument.load(result, { updateMetadata: false });
    if (!translated.getPageCount()) throw new Error("PDF2zh 返回空 PDF。");
    const output = await pairTranslatedPDF(original, translated, task);
    temp = Zotero.getTempDirectory();
    temp.append("pdf2zh-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".pdf");
    await writePDFFile(temp, output, task);
    await importExportedPDF(temp, attachment, "PDF2zh 左右对照", task);
    recordDiagnostic("pdf2zh", "export", "success");
    showPDFExportComplete("PDF2zh 已将结果添加到文献主条目。");
  } catch (error) {
    if (task?.cancelled) throw new PDFExportCancelledError();
    throw error;
  } finally {
    active = false;
    try { if (temp?.exists()) temp.remove(false); } catch (_) { /* temporary only */ }
  }
}
