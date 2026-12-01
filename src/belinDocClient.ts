/** Official BelinDoc document API. Transport is injected for offline tests. */
export type BelinResponse = "json" | "text" | "arraybuffer";
export type BelinRequest = (method: "POST" | "PUT" | "GET", url: string, headers: Record<string,string>, body: string | ArrayBuffer | undefined, response: BelinResponse) => Promise<unknown>;
export const BELIN_BASE = "https://belindoc.com/api/external/";
export const BELIN_MAX_BYTES = 30 * 1024 * 1024;
export const BELIN_OUTPUT_LIMIT = 150 * 1024 * 1024;
export type BelinLayout = "stacked" | "side-by-side" | "translation";
export const outputType = (layout: BelinLayout): number => layout === "side-by-side" ? 3 : layout === "stacked" ? 4 : 2;
export function belinData(value: any): any {
  if (String(value?.code) !== "200") {
    const code = String(value?.code || "");
    const messages: Record<string,string> = {"30306":"API Key 无效","30307":"API Key 已禁用","30308":"API Key 已过期","30309":"IP 不在白名单","30312":"API Key 已封禁"};
    throw new Error("BelinDoc：" + (messages[code] || "服务拒绝请求，请检查额度、模型和任务历史") + (/^\d{3,8}$/u.test(code) ? "（" + code + "）" : ""));
  }
  return value.data;
}
export async function checkBelinConnection(request: BelinRequest, key: string): Promise<void> {
  if (!/^ft_[A-Za-z0-9_-]+$/u.test(key)) throw new Error("请填写以 ft_ 开头的 BelinDoc API Key。");
  const wallet = belinData(await request("POST", BELIN_BASE + "user/getMyWalletInfo",
    { "X-Api-Key": key, "Content-Type": "application/json", Accept: "application/json" }, "{}", "json"));
  if (!Number.isFinite(wallet?.userId) && !Number.isFinite(wallet?.translateQuota)) {
    throw new Error("BelinDoc 账户查询返回异常。");
  }
}

export function signedBelinURL(value: unknown, purpose: "upload" | "download" = "upload"): string {
  let url: URL;
  try { url = new URL(String(value)); } catch (_) { throw new Error("BelinDoc 返回无效存储地址。"); }
  const allowed = ["belindoc.com","amazonaws.com","amazonaws.com.cn","aliyuncs.com","myqcloud.com","r2.cloudflarestorage.com"];
  // The service currently returns this CDN for its signed PDF downloads.
  const allowedDownload = purpose === "download" && url.hostname === "dvsc0lrgzfinw.cloudfront.net";
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      (!allowedDownload && !allowed.some(s => url.hostname === s || url.hostname.endsWith("." + s)))) {
    throw new Error("BelinDoc 返回未经允许的存储地址。");
  }
  return url.href;
}
function uploadHeaders(url: string, encodedName: unknown): Record<string, string> {
  const signed = new URL(url).searchParams.get("X-Amz-SignedHeaders");
  if (!signed) return {};
  const headers = signed.toLowerCase().split(";");
  if (headers.some(header => header !== "host" && header !== "content-disposition")) {
    throw new Error("BelinDoc 上传授权要求插件不支持的签名请求头。");
  }
  if (!headers.includes("content-disposition")) return {};
  // BelinDoc signs the RFC 5987 filename returned in encodeFileName verbatim.
  if (typeof encodedName !== "string" || encodedName.length > 512 ||
      !/^(?:[A-Za-z0-9._~-]|%[A-Fa-f0-9]{2})+$/u.test(encodedName)) {
    throw new Error("BelinDoc 上传授权缺少有效的编码文件名。");
  }
  return { "Content-Disposition": "attachment; filename*=UTF-8''" + encodedName };
}
export function belinDownloadURL(sse: unknown, order: string): string {
  if (typeof sse !== "string" || sse.length > 1000000) throw new Error("BelinDoc 下载事件无效。");
  for (const event of sse.replace(/\r\n/gu, "\n").split("\n\n")) {
    const lines = event.split("\n");
    if (!lines.some(line => /^event:\s*\[DONE\]\s*$/u.test(line))) continue;
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    let parsed: any;
    try { parsed = JSON.parse(data); } catch (_) { throw new Error("BelinDoc 下载事件解析失败。"); }
    if (parsed.translateOrderNo && parsed.translateOrderNo !== order) throw new Error("BelinDoc 下载任务不匹配。");
    return signedBelinURL(parsed.url, "download");
  }
  throw new Error("BelinDoc 未返回完成下载事件。");
}
export function checkBelinPDF(bytes: Uint8Array): void {
  if (bytes.length < 16 || bytes.length > BELIN_OUTPUT_LIMIT || new TextDecoder().decode(bytes.slice(0,8)).indexOf("%PDF-") !== 0 ||
      !/%%EOF\s*$/u.test(new TextDecoder().decode(bytes.slice(-2048)))) throw new Error("BelinDoc 下载结果不是完整 PDF 或超过容量上限。");
}
export interface BelinOptions {
  key: string; model?: string; layout: BelinLayout; ocr: "auto" | "off" | "on";
  progress?: (stage: string) => void; check: () => void; wait: (ms: number) => Promise<void>;
  confirmSubmit?: (info: {model: string; coefficient: number; ocr: boolean; freePages: number | undefined; quota: number | undefined}) => boolean;
  maxPolls?: number;
  runJob?: (limit: number, work: () => Promise<Uint8Array | undefined>) => Promise<Uint8Array | undefined>;
  submit?: (work: () => Promise<unknown>) => Promise<unknown>;
}
function objectString(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) throw new Error("BelinDoc 返回的任务标识无效。");
  return value;
}
export async function translateBelinPDF(request: BelinRequest, source: Uint8Array, options: BelinOptions): Promise<Uint8Array | undefined> {
  const { key, model: requestedModel, progress, check, confirmSubmit } = options;
  if (!/^ft_[A-Za-z0-9_-]+$/u.test(key)) throw new Error("请配置 BelinDoc Developer Center 的 API Key。");
  if (!source.length || source.length > BELIN_MAX_BYTES) throw new Error("BelinDoc 当前插件限制为 30 MB。");
  const api = async (endpoint: string, payload: unknown, format: BelinResponse = "json") => {
    check();
    const response = await request("POST", BELIN_BASE + endpoint, {"X-Api-Key":key,"Content-Type":"application/json",Accept:format === "text" ? "text/event-stream" : "application/json"}, JSON.stringify(payload), format);
    check();
    return format === "json" ? belinData(response) : response;
  };
  progress?.("查询模型和账户额度");
  const [models, plan, wallet] = await Promise.all([
    api("translate/getModelList", {}), api("user/getMySubscriptionInfo", {}),
    confirmSubmit ? api("user/getMyWalletInfo", {}) : undefined,
  ]);
  if (!Array.isArray(models)) throw new Error("BelinDoc 模型列表格式异常。");
  const standardModels = models.filter(m => typeof m?.version === "string" &&
    m.version.trim() && Number(m.coefficient) === 1);
  const selected = requestedModel
    ? models.find(m => m?.version === requestedModel)
    : standardModels.find(m => m.version === "Gemini-2.5-Flash") ?? standardModels[0];
  if (!selected) throw new Error("BelinDoc 当前没有可用的默认翻译模型。");
  const model: string = selected.version;
  const coefficient = Number(selected.coefficient);
  if (!Number.isFinite(coefficient) || coefficient <= 0) throw new Error("BelinDoc 模型额度系数无效。");
  const sizeLimit = Number(plan?.uploadFileSize);
  if (sizeLimit > 0 && source.length > sizeLimit * 1024 * 1024) throw new Error("文件超过 BelinDoc 账户上传上限。");
  const run = () => runBelinJob(request, source, options, api, model, coefficient, wallet);
  const advertisedLimit = Number(plan?.concurrenceTask);
  const limit = Number.isSafeInteger(advertisedLimit) && advertisedLimit > 0 ? Math.min(advertisedLimit, 3) : 1;
  return options.runJob ? options.runJob(limit, run) : run();
}

async function runBelinJob(request: BelinRequest, source: Uint8Array, options: BelinOptions,
  api: (endpoint: string, payload: unknown, format?: BelinResponse) => Promise<any>,
  model: string, coefficient: number, wallet: any): Promise<Uint8Array | undefined> {
  const { layout, ocr, progress, check, wait, confirmSubmit } = options;
  check();
  // Never upload the real attachment name or library identity.
  // A unique synthetic name also identifies an accepted job when the service
  // creates it without exposing a batch number in the submission response.
  const fileName = "document-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + ".pdf";
  progress?.("获取上传授权");
  const uploads = await api("translate/batchPresignedUploadUrl",{fileNameList:[fileName]});
  if (!Array.isArray(uploads) || uploads.length !== 1) throw new Error("BelinDoc 上传授权格式异常。");
  const upload = uploads[0], objectKey = objectString(upload.objectKey);
  const url = signedBelinURL(upload.persignedUploadUrl);
  check(); progress?.("上传原始 PDF");
  await request("PUT", url, uploadHeaders(url, upload.encodeFileName), source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer, "text");
  check();
  let scan = ocr === "on";
  if (ocr === "auto") {
    const storageType = Number(upload.storageType);
    if (!Number.isInteger(storageType)) throw new Error("BelinDoc 存储类型无效。");
    const detected = await api("translate/isOcr",{fileObjectKey:objectKey,storageType});
    if (![0,1].includes(detected?.isOcr)) throw new Error("BelinDoc OCR 检测结果无效。");
    scan = detected.isOcr === 1 && detected.isDoubleDeck !== 1;
  }
  const finite = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : undefined;
  const freeTotal = finite(wallet?.totalFreeTranslateQuota), freeUsed = finite(wallet?.useFreeTranslateQuota);
  check();
  if (confirmSubmit && !confirmSubmit({model,coefficient,ocr:scan,freePages:freeTotal !== undefined && freeUsed !== undefined ? Math.max(0,freeTotal-freeUsed):undefined,quota:finite(wallet?.translateQuota)})) return undefined;
  const send = () => {
    progress?.("正在提交云端翻译…");
    return api("translate/batchSubmitTranslateTask",{fileList:[{fileName,fileObjectKey:objectKey,isOcrFile:scan?1:0}],sourceLanguage:"AnyLanguage",targetLanguage:"zh-CN",model,isOcr:scan?1:0,isMath:1});
  };
  const submitted: any = options.submit ? await options.submit(send) : await send();
  const batchNo = typeof submitted?.batchNo === "string" && submitted.batchNo.trim()
    ? objectString(submitted.batchNo) : undefined;
  if (!batchNo) progress?.("正在从云端历史定位已提交任务");
  let order = "", previousStatus: number | undefined, delay = 1500;
  const deadline = Date.now() + 25 * 60 * 1000;
  for (let i = 0; i < (options.maxPolls ?? 360) && Date.now() < deadline; i++) {
    check();
    let tasks: any;
    if (batchNo) {
      tasks = await api("translate/searchTranslateFileByBatchNo", { batchNo });
    } else {
      const history = await api("translate/searchTranslateFilePage", { pageNum: 1, pageSize: 10, sourceFileName: fileName });
      if (!Array.isArray(history?.records) || history.records.length > 10) throw new Error("BelinDoc 返回无效任务历史。");
      tasks = history.records.filter((task: any) => task?.sourceFileName === fileName);
    }
    if (!Array.isArray(tasks) || tasks.length > 1) throw new Error("BelinDoc 返回不匹配的文档任务。");
    const current = tasks[0];
    if (current) {
      if ((batchNo && current.batchNo !== batchNo) || current.sourceFileName !== fileName) throw new Error("BelinDoc 返回不匹配的文档任务。");
      const status = Number(current.status);
      if (status===3) { order=objectString(current.translateOrderNo); break; }
      if (status===4 || status===5) throw new Error("BelinDoc 云端任务失败或取消，请查看服务历史。");
      if (![0,1,2].includes(status)) throw new Error("BelinDoc 云端任务状态无效。");
      if (status !== previousStatus) {
        progress?.(["云端排队","云端解析","云端翻译"][status]);
        previousStatus = status;
        delay = 1500;
      }
    }
    await wait(Math.max(0, Math.min(delay, deadline - Date.now())));
    delay = Math.min(8000, Math.ceil(delay * 1.5));
  }
  if (!order) throw new Error("BelinDoc 等待超时；任务可能仍在云端执行，请先查看服务历史，避免重复扣费。");
  progress?.("获取双语 PDF 下载地址");
  const events = await api("translate/getTranslateS3DownloadUrl",{translateOrderNo:order,urlType:outputType(layout)},"text");
  const download = belinDownloadURL(events,order);
  check(); progress?.("下载并验证 PDF");
  const result = await request("GET",download,{},undefined,"arraybuffer");
  check();
  if (!(result instanceof ArrayBuffer) && Object.prototype.toString.call(result)!=="[object ArrayBuffer]") throw new Error("BelinDoc 下载响应无效。");
  const bytes = new Uint8Array(result as ArrayBuffer);
  checkBelinPDF(bytes);
  return bytes;
}
