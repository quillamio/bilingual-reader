import type { ParseControl, ParseRequest } from "./externalPDFClient.ts";
import type { PDFExportProgress } from "./pdfExportTask.ts";

const JOBS_URL = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";
export const PADDLE_RESULT_LIMIT = 24 * 1024 * 1024;
export const PADDLE_MODELS = ["PaddleOCR-VL-1.6", "PaddleOCR-VL-1.5", "PaddleOCR-VL", "PP-StructureV3"] as const;

export async function checkPaddleConnection(
  key: string, probeID: string,
  query: (url: string, headers: Record<string, string>) => Promise<{ status: number; response: unknown }>,
): Promise<void> {
  if (!key || /\s/u.test(key)) throw new Error("请填写 PaddleOCR Access Token。");
  if (!/^[0-9a-f-]{36}$/iu.test(probeID)) throw new Error("PaddleOCR 测试编号无效。");
  const { status, response } = await query(JOBS_URL + "/" + probeID, {
    Authorization: "Bearer " + key, Accept: "application/json",
  });
  // The read-only probe uses a random, nonexistent task. Only the service's
  // specific authenticated job-not-found code confirms access.
  if (status === 404 && Number((response as { code?: unknown } | null)?.code) === 11001) return;
  if (status === 401 || status === 403) throw new Error("PaddleOCR 未接受此令牌，请核对后重试。");
  if (status !== 200 && status !== 404) throw new Error(`PaddleOCR 服务返回 HTTP ${status}。`);
  throw new Error("PaddleOCR 已响应，暂时无法确认令牌是否有效。");
}

export interface PaddlePage {
  markdown: string;
  width?: number;
  height?: number;
  blocks: unknown[];
}
type PaddleRequest = (...args: [...Parameters<ParseRequest>, responseType?: "text"]) => Promise<unknown>;

function storageURL(value: unknown): string {
  let url: URL;
  try { url = new URL(typeof value === "string" ? value : ""); }
  catch (_) { throw new Error("PaddleOCR 返回无效结果地址。"); }
  const allowed = /^(?:[a-z0-9-]+\.)*(?:bcebos\.com|baidubce\.com)$/u;
  if (url.protocol !== "https:" || url.username || url.password || url.port || !allowed.test(url.hostname)) {
    throw new Error("PaddleOCR 返回未经允许的结果地址。");
  }
  return url.href;
}

function data(value: any): any {
  if (value?.code !== 0 || !value.data || typeof value.data !== "object") {
    throw new Error("PaddleOCR API 返回失败状态。请检查令牌、模型和额度。");
  }
  return value.data;
}

function form(bytes: Uint8Array, model: string, boundary: string): ArrayBuffer {
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const options = {
    useDocOrientationClassify: false,
    useDocUnwarping: false,
    visualize: false,
    ...(model.startsWith("PaddleOCR-VL") ? { returnMarkdownImages: false } : {}),
  };
  const encoder = new TextEncoder();
  const head = encoder.encode(field("model", model) + field("optionalPayload", JSON.stringify(options)) +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="document.pdf"\r\nContent-Type: application/pdf\r\n\r\n`);
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return body.buffer;
}

export function parsePaddleJSONL(value: unknown, pageCount: number): PaddlePage[] {
  const invalid = () => new Error("PaddleOCR 返回的分页结果无效或不完整。");
  if (typeof value !== "string" || !value.trim() || value.length > PADDLE_RESULT_LIMIT) throw invalid();
  const pages: PaddlePage[] = [];
  for (const line of value.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let rows: any;
    try { rows = JSON.parse(line)?.result?.layoutParsingResults; }
    catch (_) { throw invalid(); }
    if (!Array.isArray(rows) || rows.length > pageCount - pages.length) throw invalid();
    for (const row of rows) {
      if (!row || typeof row.markdown?.text !== "string") throw invalid();
      const parsed = row.prunedResult;
      pages.push({ markdown: row.markdown.text, width: parsed?.width, height: parsed?.height,
        blocks: Array.isArray(parsed?.parsing_res_list) ? parsed.parsing_res_list : [] });
    }
  }
  if (pages.length !== pageCount || !pages.length) throw invalid();
  return pages;
}

export async function parsePaddleOCR(
  request: PaddleRequest, bytes: Uint8Array, key: string, model: string,
  pageCount: number, control: ParseControl & { progress?: PDFExportProgress },
): Promise<PaddlePage[]> {
  if (!key || !PADDLE_MODELS.some(value => value === model)) throw new Error("PaddleOCR 令牌或文档解析模型无效。");
  const boundary = "BRPaddle" + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const auth = { Authorization: "Bearer " + key };
  control.check();
  control.progress?.("正在上传原始 PDF…");
  const start = data(await request("POST", JOBS_URL,
    { ...auth, "Content-Type": "multipart/form-data; boundary=" + boundary }, form(bytes, model, boundary)));
  const id = start.jobId;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/u.test(id)) {
    throw new Error("PaddleOCR 返回无效任务 ID。");
  }
  const deadline = Date.now() + 10 * 60 * 1000;
  let delay = 1500;
  let lastStatus: string | undefined;
  let lastPage: number | undefined;
  let lastTotal: number | undefined;
  for (let poll = 0; poll < (control.maxPolls ?? 90) && Date.now() < deadline; poll++) {
    control.check();
    const status = data(await request("GET", JOBS_URL + "/" + id, auth));
    control.check();
    if (status.state === "done") {
      control.progress?.("正在下载 OCR 结果…");
      const result = await request("GET", storageURL(status.resultUrl?.jsonUrl), {}, undefined, "text");
      control.check();
      return parsePaddleJSONL(result, pageCount);
    }
    if (status.state === "failed") {
      const statusCode = typeof status.errorMsg === "string"
        ? /(?:状态码|HTTP(?: status)?)\s*[:：]?\s*([45]\d{2})\b/iu.exec(status.errorMsg)?.[1] : undefined;
      const detail = statusCode ? "（OCR 服务 HTTP " + statusCode + "）" : "";
      throw new Error("PaddleOCR 解析任务失败" + detail + "。请查看服务历史。");
    }
    if (!["pending", "running"].includes(status.state)) throw new Error("PaddleOCR 返回未知任务状态。");
    const total = status.extractProgress?.totalPages;
    const done = status.extractProgress?.extractedPages;
    const hasCount = status.state === "running" && Number.isSafeInteger(total) && total > 0 &&
      Number.isSafeInteger(done) && done >= 0 && done <= total;
    const page = hasCount ? done as number : undefined;
    const pages = hasCount ? total as number : undefined;
    if (lastStatus !== status.state || lastPage !== page || lastTotal !== pages) {
      control.progress?.(status.state === "pending" ? "云端排队…" : "云端 OCR 解析", page, pages);
      lastStatus = status.state;
      lastPage = page;
      lastTotal = pages;
      delay = 1500;
    }
    await control.wait(Math.max(0, Math.min(delay, deadline - Date.now())));
    delay = Math.min(8000, Math.round(delay * 1.5));
  }
  throw new Error("PaddleOCR 等待超时，任务可能仍在运行，请查看服务历史。");
}
