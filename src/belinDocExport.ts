import { PDFDocument } from "pdf-lib";
import { BELIN_MAX_BYTES, BELIN_BASE, translateBelinPDF, type BelinLayout, type BelinRequest } from "./belinDocClient";
import { getBelinKey, getBelinModel, getBelinOCR, getBelinLayout } from "./settings";
import { readOriginalAttachment, writePDFFile, pairTranslatedPDF } from "./pdfVectorExport";
import { importExportedPDF } from "./readerUI";
import { withPDFOperationDeadline, waitForPDFExport } from "./pdfOperationDeadline";
import { PDFExportCancelledError, type PDFExportTask } from "./pdfExportTask";

let active = false;
export async function exportBelinDoc(reader: any, button: HTMLButtonElement | null, task?: PDFExportTask, layout: BelinLayout = getBelinLayout()): Promise<void> {
  if (active) throw new Error("已有 BelinDoc 导出任务，请勿重复提交。");
  const key = getBelinKey(), model = getBelinModel(), ocr = getBelinOCR();
  if (!key || !model) throw new Error("请在插件设置中填写 BelinDoc API Key 和官方模型版本。");
  const attachment = Zotero.Items.get(Number(reader?.itemID || 0));
  if (!attachment) throw new Error("未找到 PDF 附件。");
  const win = reader?._iframeWindow || Zotero.getMainWindow();
  if (typeof win?.confirm !== "function" || !win.confirm("BelinDoc 将接收完整原始 PDF（包括参考文献、末页及可能存在的敏感内容），并使用你的账户额度。服务端排版不使用本地段落缓存、科学符号校验或跳页设置。免费额度及水印遵循服务规则。是否同意上传？")) return;
  active = true;
  let temp: any;
  try {
    const original = await readOriginalAttachment(attachment, task);
    if (original.length > BELIN_MAX_BYTES) throw new Error("BelinDoc 插件上传上限为 30 MB。");
    const source = await PDFDocument.load(original,{updateMetadata:false});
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
        const xhr = await withPDFOperationDeadline<any>("BelinDoc 请求",180000,
          () => Zotero.HTTP.request(method,url,{body,headers,responseType,timeout:175000,followRedirects:false,noCache:true,debug:false} as any),undefined,task);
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
      key, model, layout: layout === "side-by-side" ? "translation" : layout, ocr,
      check:()=>task?.throwIfCancelled(),
      wait:ms=>waitForPDFExport(ms,task),
      progress:stage=>{ if(button && !task?.cancelled){button.title="BelinDoc："+stage+" · 点击停止";button.setAttribute("aria-label",button.title);} },
      confirmSubmit:info=>Boolean(win.confirm("即将提交云端翻译，原始 "+source.getPageCount()+" 页；模型 "+info.model+"，额度系数 "+info.coefficient+"，OCR "+(info.ocr?"开启":"关闭")+"。剩余免费页："+(info.freePages??"未知")+"；账户页额度："+(info.quota??"未知")+"。实际消耗以服务为准，可能使用付费额度。是否确认提交？")),
    }),()=>task?.cancel(),task);
    if (!bytes) return;
    task?.throwIfCancelled();
    const pdf = await PDFDocument.load(bytes,{updateMetadata:false});
    if (!pdf.getPageCount()) throw new Error("BelinDoc 返回空 PDF。");
    const output = layout === "side-by-side"
      ? await pairTranslatedPDF(original, pdf, source.getPageCount(), task) : bytes;
    temp=Zotero.getTempDirectory();
    temp.append("belindoc-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".pdf");
    await writePDFFile(temp,output,task);
    await importExportedPDF(temp,attachment,layout==="side-by-side"?"BelinDoc 左右对照":layout==="stacked"?"BelinDoc 上下对照":"BelinDoc 译文",task);
    win.alert?.("BelinDoc PDF 已保存为独立附件。云端输出请检查译文及图表完整性。");
  } finally {
    active=false;
    try { if(temp?.exists())temp.remove(false); } catch (_) { /* temporary only */ }
  }
}
