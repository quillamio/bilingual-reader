import { renderPDFRegion, snapshotPDFPage } from "./pdfNativeRuntime";
import { indexed } from "./pdfDOM.ts";
import { PDF_DEADLINES, waitForPDFExport, withPDFOperationDeadline } from "./pdfOperationDeadline";
import { PDFExportCancelledError, PDFExportTask } from "./pdfExportTask";
/**
 * Freeze images in the current SDT reader before printing its cloned HTML.
 *
 * The cloned HTML is loaded in a different HiddenBrowser. In-memory blob:
 * URLs belong to the reader, lazy <img> elements may not have loaded, and
 * canvas.cloneNode() deliberately does NOT copy the canvas bitmap.
 * Embed assets as data: URLs, without mutating Zotero's live reader.
 *
 * Zotero renders source-PDF figure crops only as they approach the viewport.
 * Prepare those crops before taking the export snapshot.
 */
import { recoverReadingFigure, registerGraphicalAbstractCrops, sourceRegions } from "./pdfReadingFigures";

export interface ExportAssetReport {
  imageElements: number;
  canvasElements: number;
  embedded: number;
  preserved: number;
  failed: number;
  absentFigureCaptions: number;
}

const MAX_EMBEDDED_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 96 * 1024 * 1024;

function exportElements<T extends Element>(root: HTMLElement, selector: string): T[] {
  return indexed(root.querySelectorAll(selector)) as T[];
}

/** Ask the native SDT view to render offscreen source crops before cloning. */
export async function preparePDFExportFigures(view: any, root: HTMLElement, reader: any, task?: PDFExportTask): Promise<void> {
  registerGraphicalAbstractCrops(view, root);
  const pending = exportElements<HTMLElement>(
    root, 'figure.sdt-source-crop[data-source-crop-state="ready"], ' +
      'figure.sdt-source-crop[data-source-crop-state="loading"], ' +
      'figure.sdt-source-crop[data-source-crop-state="unavailable"], ' +
      'figure.sdt-source-crop[data-source-crop-state="loaded"]',
  );
  for (const [index,figure] of pending.entries()) {
    if (figure.hidden && figure.dataset.bilingualGraphicFragment === "true") continue;
    task?.reportProgress("正在准备图表",index+1,pending.length);
    if (task?.trace) {
      task.trace.figure=index+1;
      const page=sourceRegions(view,figure).keys().next().value;
      task.trace.page=page===undefined ? undefined : page+1;
    }
    for (let attempt=0;attempt<2;attempt++) {
      task?.throwIfCancelled();
      const child = new PDFExportTask();
      child.trace=task?.trace;
      const unsubscribe = task?.onCancel(()=>child.cancel());
      let native:any;
      try {
        await withPDFOperationDeadline("原始 PDF 图表提取",20000,async()=>{
          if (figure.dataset.sourceCropState === "ready") {
            native=view?._loadSourceCrop?.(figure);
            await (native?.promise || native);
          }
          while (figure.dataset.sourceCropState === "loading" && figure.isConnected) {
            await waitForPDFExport(50,child);
          }
          child.throwIfCancelled();
          await recoverReadingFigure(reader,view,figure,()=>child.cancelled,child);
          const images=exportElements<HTMLImageElement>(figure,"img");
          if (!images.length || images.some(img=>!normalizeSrc(img) || (img.complete && !img.naturalWidth))) {
            throw new Error("图表缺少有效图像");
          }
        },()=>{child.cancel();native?.cancel?.();},task);
        break;
      } catch (error) {
        task?.throwIfCancelled();
        if (attempt) Zotero.logError(error as Error);
      } finally { unsubscribe?.(); child.cancel(); }
    }
  }
}

async function retryImage<T>(stage:string, task:PDFExportTask|undefined, run:(abort:(fn:()=>void)=>void)=>Promise<T>|T) {
  for (let attempt=0;;attempt++) {
    let abort:(()=>void)|undefined;
    try {
      return await withPDFOperationDeadline(stage,PDF_DEADLINES.image,()=>run(fn=>{abort=fn;}),()=>abort?.(),task);
    } catch(error) {
      if (attempt || error instanceof PDFExportCancelledError) throw error;
    }
  }
}

function placeholder(target:Element) {
  const note=target.ownerDocument!.createElement("div");
  note.className="br-missing-image";
  note.textContent="【图表未能载入，请对照原始 PDF】";
  const svg=target.closest("svg");
  if (svg) svg.after(note);
  else if (target.matches("figure,figcaption,.sdt-caption")) target.prepend(note);
  else (target.closest("picture") || target).replaceWith(note);
}

function normalizeSrc(image: HTMLImageElement): string {
  const raw = image.currentSrc || image.getAttribute("src") || image.getAttribute("data-src") || "";
  if (!raw || raw.trim().startsWith("data:")) return raw.trim();
  try {
    return new URL(raw, image.ownerDocument?.baseURI || "about:blank").href;
  } catch (_) {
    return raw;
  }
}

function mimeFor(url: string, suppliedType: string): string {
  if (/^image\/(?:png|jpeg|webp|gif|svg\+xml|bmp|tiff)$/iu.test(suppliedType)) {
    return suppliedType;
  }
  if (/\.jpe?g(?:[?#]|$)/iu.test(url)) return "image/jpeg";
  if (/\.webp(?:[?#]|$)/iu.test(url)) return "image/webp";
  if (/\.svg(?:[?#]|$)/iu.test(url)) return "image/svg+xml";
  if (/\.gif(?:[?#]|$)/iu.test(url)) return "image/gif";
  return "image/png";
}

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let output = "";
  // Do not pass a multi-megabyte array to String.fromCharCode(...bytes).
  for (let i = 0; i < bytes.length; i += 0x8000) {
    output += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return Zotero.getMainWindow().btoa(output);
}

async function loadImageBytes(url: string, doc: Document, abort:(fn:()=>void)=>void): Promise<{ body: ArrayBuffer; mime: string }> {
  // A blob URL often only exists in the document that created it.
  const win = doc.defaultView;
  // Only reader-scoped blob URLs require the originating window. Normal
  // HTTP/resource URLs use Zotero.HTTP with a bounded 15-second timeout;
  // window.fetch() can hang indefinitely during PDF export.
  if (/^blob:/iu.test(url)) {
    if (!win) {
      throw new Error("Reader blob URL is not accessible.");
    }
    const xhr = new (win as any).XMLHttpRequest() as XMLHttpRequest;
    abort(()=>xhr.abort());
    try {
      return await new Promise<{body:ArrayBuffer;mime:string}>((resolve,reject)=>{
        xhr.open("GET",url,true);
        xhr.responseType="arraybuffer";
        xhr.onload=()=>resolve({body:xhr.response,mime:mimeFor(url,xhr.getResponseHeader("Content-Type")||"")});
        xhr.onerror=xhr.onabort=()=>reject(new Error("无法读取阅读器图片"));
        xhr.send();
      });
    } finally { xhr.onload=xhr.onerror=xhr.onabort=null; }
  }
  const xhr = await Zotero.HTTP.request("GET", url, {
    responseType: "arraybuffer",
    timeout: 15000,
    cancellerReceiver:abort,
  });
  if (xhr?.status !== 200) throw new Error("Cannot retrieve original image bytes.");
  // Firefox may return a cross-compartment ArrayBuffer, which fails
  // instanceof ArrayBuffer against the plugin's global constructor.
  const response = xhr.response;
  let bytes: Uint8Array | null = null;
  if (ArrayBuffer.isView(response)) {
    bytes = new Uint8Array(response.buffer, response.byteOffset, response.byteLength);
  } else if (response && typeof response.byteLength === "number") {
    bytes = new Uint8Array(response as ArrayBuffer);
  }
  if (!bytes?.length) throw new Error("Image response contains no usable bytes.");
  const contentType = typeof xhr.getResponseHeader === "function"
    ? String(xhr.getResponseHeader("content-type") || "").split(";")[0]
    : "";
  return { body: bytes.slice().buffer as ArrayBuffer, mime: mimeFor(url, contentType) };
}

function setEmbeddedImage(target: HTMLImageElement, url: string): void {
  target.removeAttribute("srcset");
  target.removeAttribute("sizes");
  target.removeAttribute("data-src");
  target.setAttribute("src", url);
  target.setAttribute("loading", "eager");
  // The source may have been picked via <picture> and override our new src.
  if (target.parentElement?.tagName.toLowerCase() === "picture") {
    for (const source of indexed(target.parentElement.querySelectorAll("source")) as Element[]) {
      source.remove();
    }
  }
}

function isCaptionWithoutNearbyImage(caption: Element): boolean {
  if (!/^\s*(?:fig(?:ure)?\.?\s*\d+|图\s*\d+)/iu.test(caption.textContent || "")) {
    return false;
  }
  const container = caption.closest("figure");
  if (container) return !container.querySelector("img, svg, canvas, picture");
  let previous = caption.previousElementSibling;
  if (previous?.matches(".bilingual-reader-translation")) previous=previous.previousElementSibling;
  return !previous?.matches("figure, img, svg, canvas, picture") &&
    !previous?.querySelector("img, svg, canvas, picture");
}

// A multi-panel graphic may be reduced to text labels by SDT, with no
// <figure> at all. Use the caption's anchored source page, never guess a crop.
export async function supplementCaptions(reader:any, view:any, clone:HTMLElement, task:PDFExportTask) {
  const captions=exportElements<HTMLElement>(clone,"figcaption, .sdt-caption").filter(isCaptionWithoutNearbyImage);
  const pages=view?.getData?.()?.structure?.catalog?.pages || view?._structure?.catalog?.pages;
  let missing=0;
  for (const [i,caption] of captions.entries()) {
    task.throwIfCancelled();
    const page=sourceRegions(view,caption).keys().next().value;
    const box = page===undefined ? undefined : pages?.[page]?.viewRect;
    if (task.trace) {
      task.trace.page=page===undefined?undefined:page+1;
      task.trace.figure=i+1;
    }
    task.reportProgress("正在补充图注对应原页",i+1,captions.length);
    let recovered=false;
    if (page!==undefined && box?.length===4 && indexed(box).every(Number.isFinite)) {
      for(let attempt=0;attempt<2;attempt++) {
        const end=task.trace?.start("图注原页补渲染");
        const image=clone.ownerDocument!.createElement("img");
        try {
          const internal=reader?._internalReader || reader;
          const active=internal._lastViewPrimary===false && internal._secondaryView || internal._primaryView;
          const win=active?._iframeWindow;
          const pdf=win?.PDFViewerApplication?.pdfDocument;
          // Prefer a private canvas and cancellable RenderTask. Retain the
          // native renderer as the single fallback for older viewer APIs.
          const src=!attempt && pdf?.getPage ?
            await snapshotPDFPage(pdf,page,clone.ownerDocument!,win,2.5,task) :
            await renderPDFRegion(reader,page,indexed<number>(box),task);
          if (!src) throw new Error("图注原页不可用");
          image.src=src;
          await withPDFOperationDeadline("补图解码",10000,()=>image.decode(),()=>image.removeAttribute("src"),task);
          const figure=clone.ownerDocument!.createElement("figure");
          figure.className="br-source-page";
          figure.append("图表所在原文第 "+(page+1)+" 页（阅读模式未提供独立图像）",image);
          caption.before(figure);
          recovered=true;
          end?.();
          break;
        } catch(error) {
          end?.(error);
          task.throwIfCancelled();
        }
      }
    }
    if (!recovered) { missing++; placeholder(caption); }
  }
  return missing;
}

/**
 * The original and its clone have identical DOM element order at this stage.
 * Embed before removal of unfinished translation placeholders.
 */
export async function freezePDFExportImages(
  source: HTMLElement,
  clone: HTMLElement, task?: PDFExportTask,
): Promise<ExportAssetReport> {
  const originalImages = exportElements<HTMLImageElement>(source, "img");
  const cloneImages = exportElements<HTMLImageElement>(clone, "img");
  const originalCanvases = exportElements<HTMLCanvasElement>(source, "canvas");
  const cloneCanvases = exportElements<HTMLCanvasElement>(clone, "canvas");

  const report: ExportAssetReport = {
    imageElements: originalImages.length,
    canvasElements: originalCanvases.length,
    embedded: 0,
    preserved: 0,
    failed: 0,
    absentFigureCaptions: exportElements<Element>(
      source, "figcaption, .sdt-caption",
    ).filter(isCaptionWithoutNearbyImage).length,
  };

  for (const figure of exportElements<Element>(clone,"figure.sdt-source-crop")) {
    if (!figure.querySelector("img,canvas,svg,.br-missing-image") && !figure.matches("[data-bilingual-graphic-fragment][hidden]")) {
      placeholder(figure);
      report.failed++;
    }
  }
  let totalBytes = 0;
  const count = Math.min(originalImages.length, cloneImages.length);
  for (let i = 0; i < count; i++) {
    task?.throwIfCancelled();
    const original = originalImages[i];
    const target = cloneImages[i];
    task?.reportProgress("正在嵌入图像",i+1,count);
    if (task?.trace) { task.trace.figure=i+1; task.trace.page=undefined; }
    const src = normalizeSrc(original);
    if (!src) {
      placeholder(target);
      report.failed++;
      continue;
    }
    if (src.startsWith("data:")) {
      if (task && typeof original.decode==="function") {
        try {
          await retryImage("验证图像解码",task,abort=>{
            const image=original.ownerDocument!.createElement("img");
            abort(()=>image.removeAttribute("src"));
            image.src=src;
            return image.decode();
          });
        } catch(error) {
          if (error instanceof PDFExportCancelledError) throw error;
          placeholder(target); report.failed++; continue;
        }
      }
      setEmbeddedImage(target, src);
      report.preserved++;
      continue;
    }
    try {
      const doc = original.ownerDocument;
      if (!doc) throw new Error("Image element has no owner document.");
      const { body, mime } = await retryImage("阅读模式图像提取",task,abort=>loadImageBytes(src,doc,abort));
      if (!body.byteLength || body.byteLength > MAX_EMBEDDED_IMAGE_BYTES ||
        totalBytes + body.byteLength > MAX_TOTAL_IMAGE_BYTES) {
        throw new Error("Image exceeds export size limit.");
      }
      totalBytes += body.byteLength;
      setEmbeddedImage(target, "data:" + mime + ";base64," + await retryImage("图片编码",task,()=>bufferToBase64(body)));
      report.embedded++;
    } catch (error) {
      if (error instanceof PDFExportCancelledError) throw error;
      // Do not export a dead reader-only blob URL into HiddenBrowser.
      placeholder(target);
      report.failed++;
    }
  }
  if (cloneImages.length !== originalImages.length) {
    report.failed += Math.abs(cloneImages.length - originalImages.length);
  }

  for (let i = 0; i < Math.min(originalCanvases.length, cloneCanvases.length); i++) {
    task?.throwIfCancelled();
    const original = originalCanvases[i];
    const target = cloneCanvases[i];
    try {
      const dataURI = await retryImage("Canvas 转换",task,()=>original.toDataURL("image/png"));
      if (!/^data:image\/png;base64,/iu.test(dataURI) || dataURI.length < 32) {
        throw new Error("Canvas has no pixel data.");
      }
      const doc = target.ownerDocument;
      if (!doc) throw new Error("Canvas clone has no owner document.");
      const replacement = doc.createElement("img");
      replacement.setAttribute("src", dataURI);
      replacement.setAttribute("alt", original.getAttribute("aria-label") || "PDF figure");
      replacement.setAttribute("width", String(original.width));
      replacement.setAttribute("height", String(original.height));
      replacement.style.cssText = original.style.cssText;
      target.replaceWith(replacement);
      report.embedded++;
    } catch (error) {
      if (error instanceof PDFExportCancelledError) throw error;
      placeholder(target);
      // A tainted canvas cannot be serialized. Never pretend it was copied.
      report.failed++;
    }
  }
  if (cloneCanvases.length !== originalCanvases.length) {
    report.failed += Math.abs(cloneCanvases.length - originalCanvases.length);
  }

  // Inline SVG is preserved by cloneNode(), but nested <image> elements can
  // still reference blob: URLs owned by the reader frame.
  const svgImages = exportElements<Element>(source, "svg image");
  const targetSvgImages = exportElements<Element>(clone, "svg image");
  for (let i = 0; i < Math.min(svgImages.length, targetSvgImages.length); i++) {
    task?.throwIfCancelled();
    const original = svgImages[i];
    const target = targetSvgImages[i];
    const raw = original.getAttribute("href") ||
      original.getAttributeNS("http://www.w3.org/1999/xlink", "href") || "";
    if (!raw) { placeholder(target); report.failed++; continue; }
    if (raw.startsWith("data:")) {
      report.preserved++;
      continue;
    }
    try {
      const uri = new URL(raw, original.ownerDocument?.baseURI || "about:blank").href;
      const owner = original.ownerDocument;
      if (!owner) throw new Error("SVG has no document.");
      const { body, mime } = await retryImage("SVG 图像提取",task,abort=>loadImageBytes(uri,owner,abort));
      if (!body.byteLength || body.byteLength > MAX_EMBEDDED_IMAGE_BYTES ||
          totalBytes + body.byteLength > MAX_TOTAL_IMAGE_BYTES) {
        throw new Error("SVG image is too large.");
      }
      totalBytes += body.byteLength;
      const embedded = "data:" + mime + ";base64," + await retryImage("图片编码",task,()=>bufferToBase64(body));
      target.setAttribute("href", embedded);
      target.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", embedded);
      report.embedded++;
    } catch (error) {
      if (error instanceof PDFExportCancelledError) throw error;
      placeholder(target);
      report.failed++;
    }
  }
  task?.throwIfCancelled();
  return report;
}
