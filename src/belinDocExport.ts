import { recordDiagnostic } from "./taskDiagnostics";
import { PDFDocument } from "pdf-lib";
import { BELIN_MAX_BYTES, BELIN_BASE, translateBelinPDF, type BelinRequest } from "./belinDocClient";
import { getBelinKey, type PDFExportLayout } from "./settings";
import { readOriginalAttachment, writePDFFile, pairTranslatedPDF } from "./pdfVectorExport";
import { importExportedPDF, showPDFExportComplete } from "./readerUI";
import { withPDFOperationDeadline, waitForPDFExport } from "./pdfOperationDeadline";
import { PDFExportCancelledError, type PDFExportTask } from "./pdfExportTask";

import { PDFExportQueue } from "./pdfExportQueue";

const documents = new Set<number>();
const exports = new PDFExportQueue();
const cloudJobs = new PDFExportQueue();
const submissions = new PDFExportQueue();
export async function exportBelinDoc(reader: any, button: HTMLButtonElement | null, layout: PDFExportLayout, task?: PDFExportTask): Promise<void> {
  const itemID = Number(reader?.itemID || 0);
  if (documents.has(itemID)) throw new Error("这篇文献已有 BelinDoc 导出任务。");
  const key = getBelinKey();
  if (!key) throw new Error("请在插件设置中填写 BelinDoc API Key。");
  const attachment = Zotero.Items.get(itemID);
  if (!attachment) throw new Error("未找到 PDF 附件。");
  const progress = (stage: string) => {
    if (task?.cancelled) return;
    task?.reportProgress(stage);
    if (button) {
      button.title = "BelinDoc · " + stage + " · 点击停止";
      button.setAttribute("aria-label", button.title);
    }
  };
  documents.add(itemID);
  let temp: any;
  try {
    await exports.run(3, task, () => progress("正在等待 BelinDoc 导出位置…"), async () => {
      progress("正在读取原始 PDF…");
      const original = await readOriginalAttachment(attachment, task);
      if (original.length > BELIN_MAX_BYTES) throw new Error("BelinDoc 插件上传上限为 30 MB。");
      const request: BelinRequest = async (method,url,headers,body,responseType) => {
        task?.throwIfCancelled();
        if (headers["X-Api-Key"] && !url.startsWith(BELIN_BASE)) throw new Error("拒绝向存储地址发送 API Key。");
        try {
          if (!headers["X-Api-Key"]) {
            const main=Zotero.getMainWindow(),abort=new main.AbortController();
            try {
              return await withPDFOperationDeadline("BelinDoc 存储请求",180000,async()=>{
                const response=await main.fetch(url,{method,body:body as ArrayBuffer|undefined,headers,credentials:"omit",redirect:"error",cache:"no-store",signal:abort.signal});
                if (!response.ok) throw Object.assign(new Error("存储请求失败"), { status: response.status });
                return responseType==="arraybuffer"?await response.arrayBuffer():await response.text();
              },()=>abort.abort(),task);
            } finally {abort.abort();}
          }
          const isSubmission = url === BELIN_BASE + "translate/batchSubmitTranslateTask";
          const xhr = await withPDFOperationDeadline<any>("BelinDoc 请求",180000,
            () => Zotero.HTTP.request(method,url,{body,headers,responseType,timeout:175000,followRedirects:false,noCache:true,debug:false,errorDelayMax:0} as any),undefined,isSubmission ? undefined : task);
          if (xhr.status < 200 || xhr.status >= 300) throw Object.assign(new Error("HTTP 请求失败"), { status: xhr.status });
          return responseType === "json" && typeof xhr.response === "string" ? JSON.parse(xhr.response):xhr.response;
        } catch (error: any) {
          if (task?.cancelled || error instanceof PDFExportCancelledError) throw new PDFExportCancelledError();
          const status = Number(error?.status || error?.xmlhttp?.status || 0);
          const stage = method === "PUT" ? "上传原始 PDF" : method === "GET" ? "下载 PDF" : "API 请求";
          const detail = status >= 400 && status < 600 ? "（HTTP " + status + "）" : "（网络、超时或响应异常）";
          const advice = method === "PUT" ? "。尚未提交翻译任务。" : "；若已提交，请查看云端历史，避免重复扣费。";
          throw new Error("BelinDoc " + stage + "失败" + detail + advice);
        }
      };
      const bytes = await withPDFOperationDeadline("BelinDoc 云端流程",30*60*1000,() => translateBelinPDF(request,original,{
        key, layout: layout === "side-by-side" ? "translation" : layout, ocr: "auto",
        check:()=>task?.throwIfCancelled(),
        wait:ms=>waitForPDFExport(ms,task),
        progress,
        runJob: (limit, work) => cloudJobs.run(limit, task, () => progress("正在等待 BelinDoc 账户的并行名额…"), work),
        submit: work => submissions.run(1, task, () => progress("正在等待提交 BelinDoc 任务…"), work),
      }),()=>task?.cancel(),task);
      if (!bytes) return;
      task?.throwIfCancelled();
      const pdf = await PDFDocument.load(bytes,{updateMetadata:false});
      if (!pdf.getPageCount()) throw new Error("BelinDoc 返回空 PDF。");
      const output = layout === "side-by-side"
        ? await pairTranslatedPDF(original, pdf, task) : bytes;
      temp=Zotero.getTempDirectory();
      temp.append("belindoc-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".pdf");
      progress("正在保存双语 PDF…");
      await writePDFFile(temp,output,task);
      await importExportedPDF(temp,attachment,layout === "side-by-side" ? "BelinDoc 左右对照" : "BelinDoc 上下对照",task);
      recordDiagnostic("belindoc", "export", "success");
      showPDFExportComplete("BelinDoc 已将结果添加到文献主条目。");
    });
  } finally {
    documents.delete(itemID);
    try { if(temp?.exists())temp.remove(false); } catch (_) { /* temporary only */ }
  }
}
