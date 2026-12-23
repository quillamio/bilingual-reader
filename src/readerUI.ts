import { PDFTrace } from "./pdfDiagnostics";
import { indexed } from "./pdfDOM.ts";
import { recordDiagnostic } from "./taskDiagnostics";
import { PDFExportQueue } from "./pdfExportQueue";
import { configureBilingualPDFPrintSettings, hasCompletePDFMarkers, normalizeExportContent, sanitizeExportFileBaseName, withPDFPrintDeadline } from "./pdfExportUtils";
import { freezePDFExportImages, preparePDFExportFigures, supplementCaptions } from "./pdfExportAssets";
import { PDF_DEADLINES, PDFOperationTimeoutError, withPDFOperationDeadline, writeTemporaryWithDeadline, waitForPDFExport } from "./pdfOperationDeadline";
import { PDFExportTask, PDFExportCancelledError } from "./pdfExportTask";

const TRANSLATION_CLASS = "bilingual-reader-translation";
const EXPORT_BUTTON_CLASS = "bilingual-reader-export-button";
const PRINTER_EMOJI = "🖨️";
const exportTasks = new WeakMap<object, PDFExportTask>();
const paddleDocuments = new Set<number>();
const paddleExports = new PDFExportQueue();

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

function getDialogWindow(reader: any): any {
  try {
    return reader?._iframeWindow || Zotero.getMainWindow();
  } catch (_) {
    return Zotero.getMainWindow();
  }
}

function showMessage(reader: any, message: string): void {
  const win = getDialogWindow(reader);
  if (win?.alert) {
    win.alert(message);
    return;
  }
  Zotero.logError(new Error(message));
}

export function showPDFExportComplete(...descriptions: string[]): void {
  try {
    const progress = new Zotero.ProgressWindow();
    progress.changeHeadline("双语 PDF 已保存");
    for (const text of descriptions) progress.addDescription(text);
    progress.show();
    progress.startCloseTimer(5000);
  } catch (error) {
    Zotero.logError(error as Error);
  }
}

function applyEmojiButtonStyle(button: HTMLButtonElement): void {
  button.style.minWidth = "34px";
  button.style.paddingInline = "5px";
  button.style.fontSize = "19px";
  button.style.lineHeight = "1";
  button.style.fontFamily = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
}

function createToolbarEmojiButton(
  doc: Document,
  className: string,
  emoji: string,
  title: string,
  onClick: (button: HTMLButtonElement) => void,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.className = `toolbar-button ${className}`;
  button.type = "button";
  button.tabIndex = -1;
  button.textContent = emoji;
  button.title = title;
  button.setAttribute("aria-label", title);
  applyEmojiButtonStyle(button);

  button.addEventListener("click", (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick(button);
  });
  return button;
}

function escapeHTML(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function translationStats(root:HTMLElement, total:number) {
  const blocks = indexed(root.querySelectorAll("."+TRANSLATION_CLASS)) as HTMLElement[];
  const done = blocks.filter(b=>b.dataset.state==="done" && b.textContent?.trim()).length;
  const pending = blocks.filter(b=>["pending","loading","queued"].includes(b.dataset.state || "")).length;
  return {done, unfinished:Math.max(total,blocks.length)-done, pending};
}

function removeTemporary(file:any, kind:"html"|"pdf", task?:PDFExportTask) {
  const log = task?.trace?.files[kind];
  try {
    if (!file.exists()) { log?.push("absent"); return; }
    file.remove(false);
    log?.push("deleted");
  } catch (error) { log?.push("delete failed"); task?.trace?.start(kind+" cleanup")(error); }
}

export function buildExportHTML(
  doc: Document, title: string, preparedRoot?: HTMLElement,
): string {
  const sourceRoot = doc.querySelector("#sdt-content") as HTMLElement | null;
  if (!sourceRoot) throw new Error("无法读取当前 Zotero 阅读模式正文。");

  const root = preparedRoot || (sourceRoot.cloneNode(true) as HTMLElement);
  // Reflow only the export clone. The live SDT reader maintains its original
  // viewport-relative geometry so highlights/annotations keep working.
  normalizeExportContent(root);
  const unfinishedBlocks = indexed(
    root.querySelectorAll(`.${TRANSLATION_CLASS}:not([data-state="done"])`),
  ) as HTMLElement[];
  for (const block of unfinishedBlocks) block.remove();

  const removable = indexed(
    root.querySelectorAll("script, style, link, iframe, object, embed, button, input, textarea, select"),
  ) as HTMLElement[];
  for (const element of removable) element.remove();

  for (const node of [root, ...indexed(root.querySelectorAll("*"))] as Element[]) {
    for (const attr of indexed(node.attributes) as Attr[]) {
      if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
    }
  }
  const safeTitle = escapeHTML(title || "中英对照翻译");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
<title>${safeTitle}</title>
<style>
  @page {
    size: A4;
    margin: 16mm 17mm 20mm;
  }
  html, body {
    background: #fff;
    color: #111;
    width: 100%;
    max-width: 100%;
    margin: 0;
    padding: 0;
    box-sizing: border-box;
    height: auto;
    min-height: 0;
    max-height: none;
    overflow: visible;
  }
  body {
    overflow-wrap: anywhere;
    font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial,
      "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 10.5pt;
    line-height: 1.55;
  }
  /* The printable width is governed by @page margins, not Zotero's
     on-screen SDT viewport. All exported text must reflow inside it. */
  #sdt-content {
    position: static !important;
    transform: none !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    box-sizing: border-box !important;
    margin: 0 !important;
    padding: 0 !important;
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    contain: none !important;
    content-visibility: visible !important;
  }
  #sdt-content :is(
    p, h1, h2, h3, h4, h5, h6, div, section, article,
    li, ul, ol, blockquote, aside, figcaption
  ):not(figure *) {
    position: static !important;
    transform: none !important;
    translate: none !important;
    float: none !important;
    left: auto !important;
    right: auto !important;
    width: auto !important;
    min-width: 0 !important;
    max-width: 100% !important;
    box-sizing: border-box !important;
    margin-left: 0 !important;
    margin-right: 0 !important;
    overflow-wrap: anywhere !important;
    height: auto !important;
    min-height: 0 !important;
    max-height: none !important;
    overflow: visible !important;
    contain: none !important;
    content-visibility: visible !important;
    clip: auto !important;
    clip-path: none !important;
  }
  #sdt-content :is(p, li, blockquote, aside, figcaption) {
    text-indent: 0 !important;
    white-space: normal !important;
  }
  #sdt-content :is(ul, ol) {
    padding-inline-start: 1.25em !important;
  }
  /* Keep long bilingual paragraphs flowing across page boundaries. */
  p, li, blockquote, .${TRANSLATION_CLASS} {
    break-inside: auto !important;
    page-break-inside: auto !important;
    orphans: 2;
    widows: 2;
  }
  h1, h2, h3, h4, h5, h6 {
    break-after: avoid-page;
    page-break-after: avoid;
    line-height: 1.3;
  }
  /* Prevent blank bands caused by pushing whole figures/tables/pre
     blocks to the next sheet. Individual table rows remain together. */
  figure, table, pre {
    break-inside: auto !important;
    page-break-inside: auto !important;
  }
  .br-source-page, figure[data-bilingual-graphical-abstract="true"] {
    break-inside: avoid-page !important;
    page-break-inside: avoid !important;
  }
  tr { break-inside: avoid-page; page-break-inside: avoid; }
  pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }
  img, svg, canvas {
    max-width: 100% !important;
    height: auto !important;
    object-fit: contain;
  }
  figure { margin: 8pt 0; max-width: 100%; overflow: visible; }
  figure img, figure svg, figure canvas { max-height: 225mm !important; }
  .sdt-source-crop-page { break-inside: avoid-page !important; page-break-inside: avoid !important; max-width: 100%; aspect-ratio: auto !important; }
  .sdt-source-crop-page img { display: block; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 9pt;
  }
  th, td {
    border: 0.5pt solid #bbb;
    padding: 3pt 4pt;
    vertical-align: top;
  }
  a {
    color: inherit;
    text-decoration: none;
  }
  .${TRANSLATION_CLASS} {
    white-space: pre-wrap !important;
    overflow-wrap: anywhere !important;
    margin: 0.18em 0 0.7em !important;
    padding: 0.12em 0 0.12em 0.78em !important;
    border-left: 2.2pt solid #c7354a !important;
    color: #222 !important;
    background: transparent !important;
    font-size: 10.2pt !important;
    line-height: 1.58 !important;
    break-inside: auto !important;
    page-break-inside: auto !important;
    orphans: 2;
    widows: 2;
  }
  .${TRANSLATION_CLASS}[data-state="done"]::before {
    content: "";
  }
</style>
</head>
<body>
${root.outerHTML}
</body>
</html>`;
}

async function readPDFMarkers(file: any): Promise<{ header: string; tail: string }> {
  const header = await (Zotero.File as any).getBinaryContentsAsync(file.path, 8);
  const bytesToRead = Math.min(file.fileSize, 4096);
  // Zotero 10 exposes the Firefox/XPCOM file-stream interfaces. Do not rely
  // on OS.File or IOUtils being visible in the add-on's global scope.
  const components = (globalThis as any).Components;
  if (!components?.classes || !components?.interfaces) {
    throw new Error("当前 Zotero 无法访问 PDF 文件读取接口。");
  }
  const stream = components.classes["@mozilla.org/network/file-input-stream;1"].createInstance(
    components.interfaces.nsIFileInputStream,
  );
  stream.init(file, 0x01, 0, 0);
  try {
    stream
      .QueryInterface(components.interfaces.nsISeekableStream)
      .seek(components.interfaces.nsISeekableStream.NS_SEEK_END, -bytesToRead);
    const binary = components.classes["@mozilla.org/binaryinputstream;1"].createInstance(
      components.interfaces.nsIBinaryInputStream,
    );
    binary.setInputStream(stream);
    return { header, tail: binary.readBytes(bytesToRead) };
  } finally {
    stream.close();
  }
}

async function waitForGeneratedFile(file: any, task?: PDFExportTask): Promise<void> {
  let previousSize = 0;
  let stableObservations = 0;
  let sawOutput = false;

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    task?.throwIfCancelled();
    try {
      if (file.exists() && file.fileSize >= 32) {
        sawOutput = true;
        const currentSize = file.fileSize;
        stableObservations = currentSize === previousSize ? stableObservations + 1 : 0;
        previousSize = currentSize;

        // Size alone does not prove the PDF has finished being written.
        if (stableObservations >= 2) {
          const { header, tail } = await withPDFOperationDeadline("打印文件完整性检查",
            Math.min(PDF_DEADLINES.fileMarkers, Math.max(1, deadline - Date.now())), () => readPDFMarkers(file), undefined, task);
          if (hasCompletePDFMarkers(header, tail)) return;
        }
      }
    } catch (error) {
      if (error instanceof PDFOperationTimeoutError || error instanceof PDFExportCancelledError) throw error;
      // Printing may still be creating or flushing the file.
    }
    await waitForPDFExport(100, task);
  }
  throw new Error(
    sawOutput
      ? "PDF 文件头或结束标记无效，或打印任务未完成；已取消导入，避免保存损坏附件。"
      : "PDF 打印任务已结束，但未检测到输出文件。",
  );
}

export async function importExportedPDF(tempFile: any, sourceAttachment: any, suffix = "中英对照翻译", task?: PDFExportTask): Promise<any> {
  const parentItemID = Number(sourceAttachment?.parentItemID || 0);
  if (!parentItemID) {
    throw new Error("当前 PDF 没有父级文献条目，无法作为条目附件保存。请先为该 PDF 创建父级条目。");
  }

  const parentItem = Zotero.Items.get(parentItemID);
  const parentTitle = String(parentItem?.getField?.("title") || "中英对照翻译").trim();
  task?.beginImport();
  const attachment = await (Zotero.Attachments as any).importFromFile({
    file: tempFile,
    parentItemID,
    fileBaseName: sanitizeExportFileBaseName(`${parentTitle || "文献"} - ${suffix}`),
    contentType: "application/pdf",
  });
  attachment.setField("title", `${parentTitle || "文献"} - ${suffix}`);
  await attachment.saveTx();
  return attachment;
}

function getHiddenBrowserConstructor(): any {
  const chromeUtils = (globalThis as any).ChromeUtils;
  if (!chromeUtils?.importESModule) {
    throw new Error("当前 Zotero 无法加载隐藏打印浏览器模块。");
  }
  const module = chromeUtils.importESModule("chrome://zotero/content/HiddenBrowser.mjs");
  if (!module?.HiddenBrowser) {
    throw new Error("当前 Zotero 未提供 HiddenBrowser 打印模块。");
  }
  return module.HiddenBrowser;
}

export async function printHTMLToPDF(
  html: string, tempFile: any, size?: { width: number; height: number }, task?: PDFExportTask,
): Promise<void> {
  task?.throwIfCancelled();
  const mainWindow = Zotero.getMainWindow() as any;
  const printUtils = mainWindow?.PrintUtils;
  if (!printUtils?.getPrintSettings) {
    throw new Error("无法取得 Zotero 的 PDF 打印设置。");
  }

  if (/\p{Script=Han}/u.test(html)) {
    const { addPrintCJKFont } = await import("./pdfDirectExport");
    html = await withPDFOperationDeadline("准备中文字体",60000,()=>addPrintCJKFont(html,task),undefined,task);
  }
  const HiddenBrowser = getHiddenBrowserConstructor();
  const stage = <T>(name:string, run:()=>Promise<T>) => {
    task?.reportProgress(name);
    return task?.trace ? task.trace.run(name,run) : run();
  };
  let browser:any;
  const htmlFile = Zotero.getTempDirectory();
  htmlFile.append("br-print-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".html");

  try {
    // A local temporary file avoids huge encoded data URLs and logging PDF
    // contents in the browser's load diagnostic.
    task?.trace?.files.html.push("allocated");
    await stage("正在写入临时文档",()=>writeTemporaryWithDeadline("打印 HTML 临时文件写入", PDF_DEADLINES.fileWrite,
      () => (Zotero.File as any).putContentsAsync(htmlFile.path, html),
      () => removeTemporary(htmlFile,"html",task), task));
    task?.trace?.files.html.push("written");
    browser = new HiddenBrowser({ useHiddenFrame:false });
    const loaded = await stage("正在加载 HiddenBrowser",()=>withPDFOperationDeadline("隐藏浏览器加载", PDF_DEADLINES.browserLoad,
      () => browser.load(htmlFile.path), undefined, task));
    if (!loaded) throw new Error("用于导出的中英对照页面加载失败。");

    // 'interactive' is too early: lazy images may still be loading.
    // Never silently print if the ready-state actor failed.
    await stage("正在等待打印资源",()=>withPDFOperationDeadline("打印页面资源加载", PDF_DEADLINES.browserReady,
      () => browser.waitForDocument({ allowInteractiveAfter: false }), undefined, task));

    const browsingContext = browser.browsingContext;
    if (!browsingContext?.print) {
      throw new Error("Zotero 隐藏打印浏览器没有可用的 PDF 打印上下文。");
    }

    const settings = printUtils.getPrintSettings("", false);
    // nsIPrintSettings no longer exposes a `printToFile` property. Assigning
    // that obsolete expando on an XPCOM WrappedNative throws on Zotero 10.
    // outputDestination=1 is the supported way to select file output.
    settings.outputDestination = 1;
    settings.outputFormat = 2;
    settings.toFileName = tempFile.path;
    settings.printSilent = true;
    settings.printInColor = true;
    settings.printBGColors = true;
    settings.printBGImages = true;
    // CSS @page sets the A4 margins. Reset prior printer offsets so the
    // entire text column is rendered inside the page instead of at x < 0.
    configureBilingualPDFPrintSettings(settings, size);
    settings.headerStrLeft = "";
    settings.headerStrCenter = "";
    settings.headerStrRight = "";
    settings.footerStrLeft = "";
    settings.footerStrCenter = "";
    settings.footerStrRight = "";

    // A hung Gecko print must reach finally so the hidden browser is destroyed.
    // Allow longer for a whole-document reflow than for a positioned page.
    await stage("正在生成 PDF",()=>withPDFPrintDeadline(() => browsingContext.print(settings), size ? 120000 : 300000, task,
      () => removeTemporary(tempFile,"pdf",task)));
    await stage("正在检查 PDF 完整性",()=>waitForGeneratedFile(tempFile,task));
    task?.trace?.files.pdf.push("written and verified");
  } finally {
    try {
      browser?.destroy();
    } catch (error) { task?.trace?.start("HiddenBrowser cleanup")(error); }
    removeTemporary(htmlFile,"html",task);
  }
}

const pdfExportOptions = [
  { choice: "stacked", label: "上下对照 · Zotero 阅读模式" },
  { choice: "belindoc", label: "左右对照 · BelinDoc" },
  { choice: "paddleocr", label: "左右对照 · PaddleOCR" },
  { choice: "pdf2zh", label: "左右对照 · PDF2zh（本机）" },
] as const;

export type PDFExportChoice = typeof pdfExportOptions[number]["choice"];

function choosePDFExport(reader: any): PDFExportChoice | undefined {
  const win = getDialogWindow(reader);
  const selected: { value?: number } = {};
  const accepted = Services.prompt.select(win?.top || win, "导出双语 PDF",
    "选择后直接导出。云端服务会上传完整原始 PDF，并可能使用账户额度。PDF2zh 使用本机服务，翻译引擎依照它的配置。", pdfExportOptions.map(option => option.label), selected);
  return accepted ? pdfExportOptions[selected.value ?? -1]?.choice : undefined;
}

export async function exportBilingualPDF(
  reader: any, choice: PDFExportChoice = "stacked", button: HTMLButtonElement | null = null, task?: PDFExportTask,
): Promise<void> {
  task?.throwIfCancelled();
  const itemID = Number(reader?.itemID || 0);
  const sourceAttachment = itemID ? Zotero.Items.get(itemID) : null;
  const parentItemID = sourceAttachment?.parentItemID;
  const parentItem = parentItemID ? Zotero.Items.get(parentItemID) : null;
  if (!sourceAttachment || !parentItem) {
    showMessage(reader, "请为当前 PDF 创建 Zotero 文献主条目后再导出。");
    return;
  }
  if (choice === "belindoc") {
    const { exportBelinDoc } = await import("./belinDocExport");
    await exportBelinDoc(reader, button, "side-by-side", task);
    return;
  }
  if (choice === "paddleocr") {
    if (paddleDocuments.has(itemID)) throw new Error("这篇文献已有 PaddleOCR 导出任务。");
    paddleDocuments.add(itemID);
    try {
      await paddleExports.run(2, task, () => task?.reportProgress("正在等待 PaddleOCR 导出位置…"), async () => {
        const { exportNativePDFBilingual } = await import("./pdfNativeExport");
        await exportNativePDFBilingual(reader, button, undefined, "side-by-side", task, "paddleocr");
      });
    } finally {
      paddleDocuments.delete(itemID);
    }
    return;
  }
  if (choice === "pdf2zh") {
    const { exportLocalPDF } = await import("./localPDFExport");
    await exportLocalPDF(sourceAttachment, task);
    return;
  }

  task ??= new PDFExportTask();
  const trace = task.trace = new PDFTrace();
  let tempFile:any;
  const stage = <T>(name:string, operation:()=>Promise<T>) => {
    task!.throwIfCancelled();
    task!.reportProgress(name);
    return trace.run(name,operation);
  };
  try {
    const {doc,liveRoot,view,total} = await stage("正在读取已有译文",()=>withPDFOperationDeadline("读取阅读器",15000,()=>{
      const doc = getSDTDocument(reader);
      const liveRoot = doc?.querySelector<HTMLElement>("#sdt-content");
      if (!doc || !liveRoot) throw new Error("请先在 Zotero 阅读模式中开启中英对照，再导出 PDF。");
      const view = getActiveSDTView(reader);
      try {
        const internal = getInternalReader(reader);
        const active = internal._lastViewPrimary === false && internal._secondaryView || internal._primaryView;
        const win = active?._iframeWindow;
        trace.pages = view?.getData?.()?.structure?.catalog?.pages?.length || win?.PDFViewerApplication?.pdfDocument?.numPages;
        const version = win?.pdfjsLib?.version || win?.PDFViewerApplication?.pdfjsVersion;
        if (/^\d+\.\d+\.\d+$/.test(version)) trace.pdfjs=version;
      } catch (_) { /* Metadata is optional. */ }
      const total = Number((doc.documentElement as HTMLElement)?.dataset.bilingualReaderTranslationTotal)||0;
      return {doc,liveRoot,view,total};
    },undefined,task));
    const {fillExportSnapshot,resumeMissingTranslations} = await import("./bilingualReader");
    task.throwIfCancelled();
    const snapshot = (root:HTMLElement) => {
      const initial = translationStats(root,total);
      const {hits,total:expected} = initial.unfinished || !initial.done ? fillExportSnapshot(reader,root) : {hits:0,total};
      return trace.coverage = {...translationStats(root,Math.max(total,expected)),pending:initial.pending,hits};
    };
    const initial = await stage("正在核对翻译缓存",()=>withPDFOperationDeadline("缓存快照",30000,()=>
      snapshot(liveRoot.cloneNode(true) as HTMLElement),undefined,task));
    if (initial.unfinished) {
      task.reportProgress("等待确认缺失译文 "+initial.unfinished+" 段");
      const selection:{value?:number}={};
      const options = initial.done ? ["保留原文继续导出","仅补译缺失段落，完成后再点导出"] : ["补译后再点导出"];
      if (!Services.prompt.select(Zotero.getMainWindow() as any,"译文尚未完成",
        "缺少 "+initial.unfinished+" 段译文。补译将使用当前翻译配置。",options,selection)) throw new PDFExportCancelledError();
      if (!initial.done || selection.value===1) {
        trace.result="translation requested";
        void resumeMissingTranslations(reader).catch(error=>Zotero.logError(error));
        return;
      }
    } else if (!initial.done) throw new Error("没有可导出的译文，请先开启中英对照。");
    const title = String(parentItem.getField("title") || sourceAttachment?.getField("title") || "文献");
    tempFile = Zotero.getTempDirectory();
    tempFile.append("bilingual-reader-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".pdf");
    trace.files.pdf.push("allocated");
    await stage("正在准备图表",()=>preparePDFExportFigures(view,liveRoot,reader,task));
    task.throwIfCancelled();
    if (doc!==getSDTDocument(reader) || !liveRoot.isConnected) throw new Error("阅读器已切换，请重新导出。");
    const {clone,done,unfinished} = await stage("正在保存阅读器快照",()=>withPDFOperationDeadline("阅读器快照",30000,()=>{
      const clone = liveRoot.cloneNode(true) as HTMLElement;
      return {clone,...snapshot(clone)};
    },undefined,task));
    if (done<initial.done || unfinished>initial.unfinished) throw new Error("导出期间译文发生变化，请重新导出。");
    const assets = await stage("正在嵌入图表",()=>freezePDFExportImages(liveRoot,clone,task));
    for (const fragment of indexed(clone.querySelectorAll("[data-bilingual-graphic-fragment][hidden]")) as Element[]) fragment.remove();
    const unresolved = assets.absentFigureCaptions ?
      await stage("正在核对缺图图注",()=>supplementCaptions(reader,view,clone,task!)) : 0;
    const missing = assets.failed + unresolved;
    trace.assets={...assets,unresolved};
    trace.page=trace.figure=undefined;
    if (missing) task.reportProgress("等待确认缺失图表");
    task.throwIfCancelled();
    if (missing && !Zotero.getMainWindow().confirm(missing+" 处图表资源缺失。保留位置并标注后继续导出？")) throw new PDFExportCancelledError();
    const html = await stage("正在构建双语文档",()=>withPDFOperationDeadline("构建双语文档",60000,async()=>{
      await waitForPDFExport(0,task);
      return buildExportHTML(doc,title+" - 中英对照翻译",clone);
    },undefined,task));
    await stage("正在准备 PDF 打印",()=>printHTMLToPDF(html,tempFile,undefined,task));
    const suffix = unfinished || missing ? "中英对照翻译（部分内容）" : undefined;
    await stage("正在保存至 Zotero",()=>importExportedPDF(tempFile,sourceAttachment,suffix,task));
    trace.result = suffix ? "partial" : "success";
    showPDFExportComplete("已添加到文献主条目。", ...(suffix ? ["缺少译文 "+unfinished+" 段，图表资源 "+missing+" 处。"] : []));
    recordDiagnostic("local","export",suffix?"partial":"success");
  } catch(error) {
    trace.result = error instanceof PDFExportCancelledError || task.cancelled ? "cancelled" : "failed";
    if (trace.result==="cancelled") trace.reason ??= task.cancelled ? "task cancelled" : "dialog declined";
    trace.start(trace.result)(error);
    throw error;
  } finally {
    if (tempFile) removeTemporary(tempFile,"pdf",task);
  }
}

function createPDFExportProgress(doc: Document, button: HTMLButtonElement) {
  const icon = doc.createElement("span");
  icon.className = "bilingual-reader-export-ring";
  icon.setAttribute("aria-hidden", "true");
  icon.style.cssText = "display:inline-grid; place-items:center; width:21px; height:21px; vertical-align:middle; pointer-events:none;";

  const ring = doc.createElement("span");
  ring.style.cssText = "grid-area:1/1; width:100%; height:100%; border-radius:50%; mask-image:radial-gradient(farthest-side, transparent calc(100% - 2.75px), black calc(100% - 2px));";
  const stop = doc.createElement("span");
  stop.style.cssText = "grid-area:1/1; width:7px; height:7px; border-radius:1.5px; background:currentColor;";
  icon.append(ring, stop);
  button.replaceChildren(icon);
  const status = doc.createElement("span");
  status.setAttribute("role","status");
  status.style.cssText = "position:fixed;bottom:18px;right:22px;z-index:2147483646;background:#24272c;color:white;font:13px/1.5 system-ui;padding:6px 12px;border-radius:6px;pointer-events:none;";
  if (doc.defaultView && doc.body !== button.parentElement) doc.body?.append(status);
  return {
    clear() { status.remove(); },
    update(stage: string, done?: number, total?: number) {
      const known = done !== undefined && total !== undefined && Number.isFinite(done) && Number.isFinite(total) && total > 0;
      const percent = known ? Math.min(100, Math.max(0, done / total * 100)) : undefined;
      const fill = percent ?? 100;
      ring.style.background = `conic-gradient(currentColor ${fill}%, color-mix(in srgb, currentColor 20%, transparent) ${fill}%)`;
      stop.hidden = button.disabled;
      const description = known ? `${stage} · ${done}/${total}` : stage;
      status.textContent = description;
      const title = button.disabled ? description : `${description} · 点击停止`;
      if (button.title !== title) {
        button.title = title;
        button.setAttribute("aria-label", title);
      }
    },
  };
}

export function renderReaderExportButton(event: any, selectExport = choosePDFExport): void {
  const { reader, doc, append } = event || {};
  if (!reader || reader.type !== "pdf" || !doc || typeof append !== "function") return;

  if (!doc.querySelector(`.${EXPORT_BUTTON_CLASS}`)) {
    append(
      createToolbarEmojiButton(
        doc,
        EXPORT_BUTTON_CLASS,
        PRINTER_EMOJI,
        "将当前中英对照结果导出为 PDF 并添加到文献附件",
        (button) => {
          const existing = exportTasks.get(reader);
          if (existing) {
            if (existing.canCancel) {
              try { button.disabled = true; } catch (_) { /* detached */ }
              existing.reportProgress("正在停止导出…");
              if (existing.trace) existing.trace.reason="stop button";
              existing.cancel();
            }
            return;
          }
          const choice = selectExport(reader);
          if (!choice) return;
          const oldTitle = button.title;
          let progress: ReturnType<typeof createPDFExportProgress> | undefined;
          try { progress = createPDFExportProgress(doc, button); } catch (_) { /* optional UI */ }
          const task = new PDFExportTask(() => {
            button.disabled = true;
            progress?.update("正在保存至 Zotero…");
          }, progress?.update);
          exportTasks.set(reader, task);
          try { button.setAttribute("aria-busy", "true"); } catch (_) { /* detached */ }
          task.reportProgress("正在准备导出…");
          const provider = choice === "stacked" ? "local" : choice;
          recordDiagnostic(provider,"export","start");
          void exportBilingualPDF(reader, choice, null, task).catch(error => {
            recordDiagnostic(provider,"export",task.cancelled || error instanceof PDFExportCancelledError?"cancelled":"failure");
            if (!task.cancelled && !(error instanceof PDFExportCancelledError)) {
              Zotero.logError(error as Error);
              showMessage(reader, String((error as Error).message || error));
            }
          }).finally(() => {
            exportTasks.delete(reader);
            try { progress?.clear(); } catch (_) { /* detached */ }

            try {
              button.disabled = false;
              button.textContent = PRINTER_EMOJI;
              button.title = oldTitle;
              button.setAttribute("aria-label", oldTitle);
              button.setAttribute("aria-busy", "false");
            } catch (_) { /* Reader may have closed during export. */ }
          });
        },
      ),
    );
  }
}

export function cleanupReaderUI(reader: any): void {
  if (reader && typeof reader === "object") {
    const task = exportTasks.get(reader);
    if (task?.trace && task.canCancel) task.trace.reason="reader closed";
    task?.cancel();
  }
  let doc: Document | null = null;
  try {
    doc = reader?._iframeWindow?.document || null;
  } catch (_) {
    doc = null;
  }
  doc?.querySelector(`.${EXPORT_BUTTON_CLASS}`)?.remove();
}
