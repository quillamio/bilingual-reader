/**
 * PDF.js extraction directly from the normal PDF viewer's PDFDocumentProxy.
 * Does NOT use Zotero SDT reading-mode data, getData().structure,
 * #sdt-content, or any reading-mode image blocks.
 *
 * We initially reuse the PDF.js document already loaded by Zotero's ordinary
 * PDF viewer; no duplicate network access or bundling of a second PDF.js.
 * It requires an open normal PDF tab (not the SDT reflowed reading mode).
 */
import { extractPDFJSPage, type NativeDocument, type PDFJSTextItem } from "./pdfNativeModel";
import { PDF_DEADLINES, PDFOperationTimeoutError, withPDFOperationDeadline } from "./pdfOperationDeadline";
import { PDFExportCancelledError, type PDFExportTask } from "./pdfExportTask";

interface PDFProxyHandle {
  pdf: any;
  contentWindow: any;
}
function unwrapPDFObject(value: any): any {
  try {
    return value?.wrappedJSObject || value || null;
  } catch (_) {
    return value || null;
  }
}
export function getNormalPDFProxy(reader: any): PDFProxyHandle | null {
  const internal = reader?._internalReader || reader;
  const possible: any[] = [
    reader?._iframeWindow,
    internal?._iframeWindow,
    internal?._primaryView?._iframeWindow,
    internal?._secondaryView?._iframeWindow,
    internal?._primaryPDFView?._iframeWindow,
    internal?._secondaryPDFView?._iframeWindow,
    internal?._primaryView?._pdfView?._iframeWindow,
    internal?._secondaryView?._pdfView?._iframeWindow,
  ];
  for (const view of [
    internal?._primaryPDFView, internal?._secondaryPDFView,
    internal?._primaryView, internal?._secondaryView,
    internal?._primaryView?._pdfView, internal?._secondaryView?._pdfView,
  ]) {
    try {
      if (view?._pdfDocument?.getPage &&
          Number.isInteger(view._pdfDocument.numPages) &&
          view._pdfDocument.numPages > 0) {
        return { pdf: view._pdfDocument, contentWindow: view?._iframeWindow || null };
      }
    } catch (_) { /* Detached view */ }
  }
  for (const win of [...possible]) {
    try {
      if (win?.frames) {
        const size = Math.min(6, Number(win.frames.length) || 0);
        for (let i = 0; i < size; i++) possible.push(win.frames[i]);
      }
    } catch (_) { /* Detached frame */ }
  }
  const unique = new Set<any>();
  for (const candidate of possible) {
    const win = unwrapPDFObject(candidate);
    if (!win || unique.has(win)) continue;
    unique.add(win);
    try {
      const pdf = win?.PDFViewerApplication?.pdfDocument ||
        win?.PDFViewerApplication?.pdfViewer?.pdfDocument ||
        win?.pdfDocument;
      if (pdf?.getPage && Number.isInteger(pdf.numPages)) {
        return { pdf, contentWindow: win };
      }
    } catch (_) { /* Inaccessible privileged frame */ }
  }
  if (internal?._pdfDocument?.getPage &&
      Number.isInteger(internal._pdfDocument.numPages) &&
      internal._pdfDocument.numPages > 0) {
    return { pdf: internal._pdfDocument, contentWindow: null };
  }
  return null;
}
export interface NativePDFProgress {
  page: number;
  pages: number;
  stage: "parse" | "render";
}
function cloneForWindow<T>(value: T, target: any): T {
  if (!target) return value;
  try {
    const utils = (globalThis as any).Components?.utils || (globalThis as any).Cu;
    if (utils?.cloneInto) return utils.cloneInto(value, target) as T;
  } catch (_) { /* Same-origin/same compartment may not need cloneInto. */ }
  return value;
}
async function pdfFontWeights(page: any, items: any, task?: PDFExportTask): Promise<Map<string, boolean>> {
  const fonts = unwrapPDFObject(page.commonObjs);
  const weights = new Map<string, boolean>();
  if (!fonts?.has || !items?.length) return weights;
  const names = new Set<string>();
  for (let index = 0; index < items.length; index++) {
    const name = items[index]?.fontName;
    if (typeof name === "string") names.add(name);
  }
  if ([...names].some(name => !fonts.has(name)) && typeof page.getOperatorList === "function") {
    try {
      await withPDFOperationDeadline("PDF.js 字体信息读取", PDF_DEADLINES.font, () => page.getOperatorList(), undefined, task);
    } catch (error) {
      if (error instanceof PDFOperationTimeoutError || error instanceof PDFExportCancelledError) throw error;
      // Keep geometry when font data is unavailable.
    }
  }
  for (const name of names) {
    if (!fonts.has(name)) continue;
    const font = unwrapPDFObject(fonts.get(name));
    const weight = Number(font?.cssFontInfo?.fontWeight || 0);
    weights.set(name, Boolean(font?.bold || font?.black || weight >= 600 ||
      /bold|demi|heavy|black/iu.test(font?.name || "")));
  }
  return weights;
}

export async function parseNormalPDFWithPDFJS(
  { pdf }: PDFProxyHandle,
  onProgress?: (progress: NativePDFProgress) => void,
  isCancelled?: () => boolean,
  preserveTypography = false, task?: PDFExportTask,
): Promise<NativeDocument> {
  if (!pdf?.getPage || !Number.isInteger(pdf.numPages) || pdf.numPages < 1) {
    throw new Error("无法访问原始 PDF.js 文档，请先打开普通 PDF 页面视图。");
  }
  const pages = [];
  const warnings: string[] = [];
  for (let index = 0; index < pdf.numPages; index++) {
    if (isCancelled?.() || task?.cancelled) throw new PDFExportCancelledError();
    onProgress?.({ page: index + 1, pages: pdf.numPages, stage: "parse" });
    // Awaiting a PDF.js promise from the add-on scope can wrap its page in an
    // Xray that hides custom prototype methods. Use the page's viewer scope.
    let stage = "获取页面";
    let page: any;
    try {
      page = unwrapPDFObject(await withPDFOperationDeadline("PDF.js 页面加载", PDF_DEADLINES.page,
        () => pdf.getPage(index + 1), undefined, task));
      if (isCancelled?.() || task?.cancelled) throw new PDFExportCancelledError();
      stage = "读取页面尺寸";
      const geometry = pdfPageGeometry(page);
      stage = "提取文字";
      const content = unwrapPDFObject(await withPDFOperationDeadline("PDF.js 文本提取", PDF_DEADLINES.text,
        () => page.getTextContent(), undefined, task));
      stage = "整理文字坐标";
      const items: PDFJSTextItem[] = [];
      const source = content?.items;
      stage = "读取字体信息";
      const weights = preserveTypography ? await pdfFontWeights(page, source, task) : undefined;
      stage = "整理文字坐标";
      for (let i = 0; i < (source?.length || 0); i++) {
        const item = source[i];
        const t = item?.transform;
        if (typeof item?.str !== "string" || !t || t.length < 6) continue;
        items.push({
          str: item.str, width: item.width, height: item.height, hasEOL: item.hasEOL,
          bold: weights?.get(item.fontName),
          transform: [t[0], t[1], t[2], t[3], t[4], t[5]],
        });
      }
      const [left, bottom, right, top] = geometry.box;
      const native = extractPDFJSPage(index, right - left, top - bottom, items);
      if (!native.blocks.length) {
        warnings.push("第 " + (index + 1) + " 页未提取到可翻译文本（扫描 PDF 可能需要 OCR）。");
      }
      pages.push({ ...native, layout: { width: geometry.width, height: geometry.height, transform: geometry.transform } });
    } catch (error) {
      if (error instanceof PDFExportCancelledError) throw error;
      throw new Error(`第 ${index + 1} 页${stage}失败：${String(error)}`);
    } finally {
      try { page?.cleanup?.(); } catch (_) { /* Do not mask cancellation. */ }
    }
  }
  return { source: "pdfjs", pages, warnings };
}
export async function snapshotPDFPage(
  pdf: any,
  pageIndex: number,
  doc: Document,
  contentWindow: any,
  scale = 1.25, exportTask?: PDFExportTask,
): Promise<string> {
  const loaded = await withPDFOperationDeadline<any>("PDF.js 页面加载", PDF_DEADLINES.page,
    () => pdf.getPage(pageIndex + 1), undefined, exportTask);
  // A promise from the viewer can resolve to an Xray without PDF.js methods.
  // Limit the existing adapter to the active document and the requested page.
  let page=loaded;
  if (typeof loaded?.getViewport !== "function" &&
      contentWindow?.PDFViewerApplication?.pdfDocument===pdf) {
    const candidate=unwrapPDFObject(loaded);
    if (candidate?.pageNumber===pageIndex+1 && typeof candidate.render==="function") page=candidate;
  }
  if (typeof page?.getViewport!=="function") throw new Error("阅读器未提供 PDF.js 页面接口");
  const viewport = page.getViewport(cloneForWindow({ scale }, contentWindow));
  // Keep canvas and PDF.js rendering context in the viewer's compartment
  // when possible. Firefox's Xray wrappers may reject a canvas context that
  // originated from the privileged Zotero preferences window.
  let renderDocument: Document = doc;
  try { if (contentWindow?.document) renderDocument = contentWindow.document; }
  catch (_) { /* Retain caller's document */ }
  const canvas = renderDocument.createElement("canvas") as HTMLCanvasElement;
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const context = canvas.getContext("2d") as CanvasRenderingContext2D | null;
  if (!context) throw new Error("无法为原始 PDF 页面创建 Canvas。");
  // Draw white background for JPEG export, including PDFs with transparent
  // backgrounds. The original page's vector/pixel Figure are both present.
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  try {
    const options:any=cloneForWindow({background:"rgb(255,255,255)"},contentWindow);
    options.canvasContext=context;
    options.viewport=viewport;
    const task = page.render(options);
    await withPDFOperationDeadline("PDF.js 页面渲染", PDF_DEADLINES.render,
      () => task.promise, () => task.cancel?.(), exportTask);
    const image = await withPDFOperationDeadline("PDF 页面编码",PDF_DEADLINES.image,()=>canvas.toDataURL("image/jpeg", 0.9),undefined,exportTask);
    if (!image.startsWith("data:image/jpeg;base64,") || image.length < 64) {
      throw new Error("PDF.js 页面绘制结果无效。");
    }
    return image;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    try { page.cleanup?.(); } catch (_) { /* Do not mask the render error. */ }
  }
}
/** Retry one region without using the SDT view's shared render batch. */
export async function renderPDFRegion(reader: any, pageIndex: number, rect: number[], task?: PDFExportTask): Promise<string> {
  const internal = reader?._internalReader || reader;
  const baseView = internal?._lastViewPrimary !== false || !internal?._secondaryView
    ? internal?._primaryView : internal._secondaryView;
  const renderer = baseView?._pdfRenderer;
  if (typeof renderer?.renderRegionCrops !== "function") return "";
  const scope = baseView?._iframe?.ownerDocument?.defaultView || internal?._iframeWindow || reader?._iframeWindow;
  let operation:any;
  const images = await withPDFOperationDeadline<any>("PDF.js 区域渲染", PDF_DEADLINES.render, () => {
    operation = renderer.renderRegionCrops(pageIndex,cloneForWindow([rect],scope));
    return operation?.promise || operation;
  }, () => operation?.cancel?.(),task);
  const png = images?.[0];
  return typeof png === "string" && png.startsWith("data:image/png;base64,") ? png : "";
}

function pdfPageGeometry(page: any) {
  const box = Array.from(page.view as number[]);
  const [left, bottom, right, top] = box;
  const scale = Number(page.userUnit) || 1;
  const rotation = ((Number(page.rotate) || 0) % 360 + 360) % 360;
  if (box.length !== 4 || !box.every(Number.isFinite) ||
      right <= left || top <= bottom || ![0, 90, 180, 270].includes(rotation)) {
    throw new Error("原始 PDF 的页面坐标无效。");
  }
  const matrices: Record<number, number[]> = {
    0: [1, 0, 0, -1, -left, top],
    90: [0, 1, 1, 0, -bottom, -left],
    180: [-1, 0, 0, 1, right, -bottom],
    270: [0, -1, -1, 0, top, right],
  };
  const quarter = rotation === 90 || rotation === 270;
  return {
    box, transform: matrices[rotation].map(value => value * scale),
    width: (quarter ? top - bottom : right - left) * scale,
    height: (quarter ? right - left : top - bottom) * scale,
  };
}

export async function getPDFPageLayout(reader: any, pageIndex: number, task?: PDFExportTask) {
  const handle = getNormalPDFProxy(reader);
  if (!handle) throw new Error("无法读取原始 PDF 的页面坐标。");
  return pdfPageGeometry(unwrapPDFObject(await withPDFOperationDeadline("PDF.js 页面坐标加载",
    PDF_DEADLINES.page, () => handle.pdf.getPage(pageIndex + 1), undefined, task)));
}

export async function getOriginalPDFBytes(pdf: any): Promise<Uint8Array> {
  if (typeof pdf?.getData !== "function") {
    throw new Error("当前 PDF.js 文档未提供原始字节。Docling 无法处理此文件。");
  }
  const data = await withPDFOperationDeadline<any>("PDF.js 原始文件读取", PDF_DEADLINES.fileRead, () => pdf.getData());
  if (!data || typeof data.length !== "number" || data.length < 4) {
    throw new Error("PDF.js 返回的原始文件为空。");
  }
  if (data.length > 30 * 1024 * 1024) {
    throw new Error("Docling 本地接口目前只接受不超过 30 MB 的原始 PDF。");
  }
  // Copy to privileged plugin compartment (pdf.js may return an Xray proxy).
  const result = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) result[i] = data[i];
  return result;
}
