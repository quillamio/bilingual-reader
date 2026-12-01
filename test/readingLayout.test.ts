import { assert } from "chai";
import { getNormalPDFProxy, parseNormalPDFWithPDFJS } from "../src/pdfNativeRuntime";
import { exportBilingualPDF, renderReaderExportButton, type PDFExportChoice } from "../src/readerUI";
import { normalizeMinerU } from "../src/pdfCloudModel";
import { exportNativePDFBilingual, saveSideBySidePDF, supplementReadingPDFPages } from "../src/pdfNativeExport";
import { toggleBilingualReading } from "../src/bilingualReader";
import { getMinerUReadingResult } from "../src/pdfNativeReadingPanel";
import { readPDFFile, writePDFFile } from "../src/pdfVectorExport";
import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { cleanupReadingLayout, observeReadingLayout } from "../src/readingLayout";
import { clearTranslationCache } from "../src/translationCache";

function nativeTest(title: string, run: () => Promise<void>): void {
  it(title, async function () {
    try {
      await run();
    } catch (error: any) {
      // Scaffold's JSON reporter drops non-enumerable native Error fields.
      assert.fail(`${String(error)}\n${error?.stack || ""}`);
    }
  });
}

// A tiny generated PDF keeps this regression independent of users' libraries,
// translation services, SDT downloads, and copyrighted sample documents.
function samplePDF(): string {
  const stream = "BT /F1 12 Tf 50 700 Td (Synthetic reader layout test.) Tj ET " +
    "BT /F1 12 Tf 315 700 Td (Independent right column text.) Tj ET " +
    "1 0 0 rg 60 410 95 100 re f 0 0 1 rg 155 410 95 100 re f";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("native Zotero reading-mode highlight layout", function () {
  this.timeout(180000);
  let attachment: Zotero.Item;
  let parent: Zotero.Item;
  let reader: any;
  let view: any;
  let doc: Document;
  let temporaryFile: any;
  let normalPDF: ReturnType<typeof getNormalPDFProxy>;

  before(async function () {
    try {
      temporaryFile = Zotero.getTempDirectory();
      temporaryFile.append(`bilingual-layout-${Date.now()}.pdf`);
      await Zotero.File.putContentsAsync(temporaryFile, samplePDF());
      parent = new Zotero.Item("document");
      parent.setField("title", "Synthetic PDF");
      await parent.saveTx();
      attachment = await Zotero.Attachments.importFromFile({
        file: temporaryFile, parentItemID: parent.id,
      });
      reader = await Zotero.Reader.open(attachment.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;
      normalPDF = getNormalPDFProxy(reader);

      // Exercise the shipped SDTView and annotation overlay. Only PDF-to-SDT
      // mapping is a fixture; the plugin does not alter that mapping in production.
      const structure = {
        metadata: { processor: { type: "pdf" }, languages: ["en"] },
        catalog: { outline: [], pages: [{ viewRect: [0, 0, 612, 792], contentRange: [[0], [100]] }] },
        content: [
          {
            type: "paragraph",
            content: [{ text: "Synthetic reader layout test." }],
            anchor: { pageRects: [[0, 49, 696, 202, 713]] },
          },
          { type: "paragraph", content: [{ text: "Highlighted original text remains aligned." }] },
          ...Array.from({ length: 85 }, () => ({
            type: "paragraph", content: [{ text: "Spacer paragraph above an offscreen PDF figure." }],
          })),
          { type: "image", content: [], anchor: { pageRects: [[0, 60, 410, 250, 510]] } },
          { type: "paragraph", content: [{ text: "Independent right column text." }],
            anchor: { pageRects: [[0, 314, 696, 483, 713]] } },
        ],
      };
      internal._sdt = Components.utils.cloneInto(
        {
          structure,
          mapper: {
            sourceToSDTPosition: () =>
              Components.utils.cloneInto(
                { start: [1, 0, 0], end: [1, 0, 25] },
                reader._iframeWindow,
              ),
            sdtToSourcePosition: () =>
              Components.utils.cloneInto(
                { pageIndex: 0, rects: [[50, 690, 180, 705]] },
                reader._iframeWindow,
              ),
          },
        },
        reader._iframeWindow,
        { cloneFunctions: true },
      );
      await internal._setReadingMode(true, true);
      view = internal._primarySDTView;
      await view.initializedPromise;
      doc = view._iframeDocument;
      view._sourceCropObserver?.disconnect();
      view.setAnnotations(
        Components.utils.cloneInto(
          [
            {
              id: "LAYOUT01",
              type: "highlight",
              color: "#a28ae5",
              text: "Highlighted original text",
              sortIndex: "00000|000000|00000",
              position: { pageIndex: 0, rects: [[50, 690, 180, 705]] },
            },
          ],
          reader._iframeWindow,
        ),
      );
      await Zotero.Promise.delay(250);
      view._handleViewUpdate(true);
    } catch (error: any) {
      assert.fail(`Native reading-mode fixture: ${String(error)}\n${error?.stack || ""}`);
    }
  });

  after(async function () {
    if (doc) cleanupReadingLayout(doc);
    if (reader) reader.close();
    if (parent) await parent.eraseTx();
    if (temporaryFile?.exists()) temporaryFile.remove(false);
  });

  nativeTest("shows the default toolbar and extracts text from an actual Zotero PDF reader", async () => {
    const toolbar = reader._iframeWindow.document;
    for (const name of ["toolbar", "refresh", "export"]) {
      assert.lengthOf(toolbar.querySelectorAll(`.bilingual-reader-${name}-button`), 1);
    }
    assert.notExists(toolbar.querySelector(".bilingual-reader-side-by-side-button"));
    assert.exists(normalPDF, "Zotero's ordinary PDF view must expose the PDF.js document");
    const parsed = await parseNormalPDFWithPDFJS(normalPDF!);
    assert.lengthOf(parsed.pages, 1);
    assert.include(parsed.pages[0].blocks.map((block) => block.text).join(" "), "Synthetic reader layout test.");
  });

  function printFromToolbar(
    alerts: string[], testReader?: any, select: () => PDFExportChoice | undefined = () => "stacked",
  ): HTMLButtonElement {
    const toolbarDoc = doc.implementation.createHTMLDocument("printer");
    renderReaderExportButton({
      reader: testReader || {
        type: "pdf", itemID: attachment.id, _internalReader: reader._internalReader,
        _iframeWindow: { confirm: (message: string) => {
          alerts.push(message);
          return true;
        }, alert: (message: string) => alerts.push(message) },
      },
      doc: toolbarDoc,
      append: (...elements: HTMLElement[]) => toolbarDoc.body.append(...elements),
    }, select);
    const button = toolbarDoc.querySelector("button")!;
    button.click();
    assert.isFalse(button.disabled, "Export must remain cancellable before import");
    return button;
  }

  async function waitForPrinter(button: HTMLButtonElement, timeout = 20000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (button.getAttribute("aria-busy") === "true" && Date.now() < deadline) await Zotero.Promise.delay(100);
    assert.notEqual(button.getAttribute("aria-busy"), "true", "Printer action did not finish: " + button.title);
    assert.isFalse(button.disabled, "Printer button did not recover: " + button.title);
  }

  nativeTest("the native PDF picker shows all four choices and cancel leaves the document unchanged", async () => {
    const before = parent.getAttachments();
    const toolbarDoc = doc.implementation.createHTMLDocument("printer");
    renderReaderExportButton({
      reader,
      doc: toolbarDoc,
      append: (...elements: HTMLElement[]) => toolbarDoc.body.append(...elements),
    });
    const button = toolbarDoc.querySelector("button")!;
    let labels: string[] = [];
    let initialSelection = -1;
    const observer = (subject: unknown) => {
      const dialog = subject as Window;
      try {
        const list = dialog.document.getElementById("list");
        labels = [...(list?.querySelectorAll("richlistitem") || [])].map(item => item.querySelector("label")?.getAttribute("value") || "");
        initialSelection = (list as any)?.selectedIndex;
      } finally {
        dialog.close();
      }
    };
    Services.obs.addObserver(observer, "select-dialog-loaded");
    try { button.click(); }
    finally { Services.obs.removeObserver(observer, "select-dialog-loaded"); }
    assert.deepEqual(labels, [
      "上下对照 · Zotero 阅读模式", "左右对照 · BelinDoc", "左右对照 · PaddleOCR", "左右对照 · PDF2zh（本机）",
    ]);
    assert.equal(initialSelection, 0);
    assert.notEqual(button.getAttribute("aria-busy"), "true");
    assert.equal(button.textContent, "🖨️");
    assert.deepEqual(parent.getAttachments(), before);
  });

  nativeTest("uses the installed PDF2zh configuration and attaches the paired PDF from the toolbar", async () => {
    const win = Zotero.getMainWindow();
    const previousGet = Zotero.Prefs.get;
    const previousFetch = win.fetch;
    const env = Components.classes["@mozilla.org/process/environment;1"].getService(Components.interfaces.nsIEnvironment);
    const liveURL = env.get("BR_TEST_PDF2ZH_URL");
    const base = liveURL || "http://127.0.0.1:18890";
    const service = env.get("BR_TEST_PDF2ZH_SERVICE") || "google";
    const before = parent.getAttachments();
    const calls: string[] = [];
    const alerts: string[] = [];
    let fileName = "";
    let statusReads = 0;
    let rateLimited = false;
    let printer: HTMLButtonElement;
    try {
      Zotero.Prefs.get = ((key: string, global?: boolean) => {
        const preferences: Record<string, string> = {
          "extensions.zotero.pdf2zh.new_serverip": base,
          "extensions.zotero.pdf2zh.next_service": service,
          "extensions.zotero.pdf2zh.disableGlossary": "true",
          "extensions.zotero.pdf2zh.qps": "2",
        };
        return preferences[key] ?? previousGet.call(Zotero.Prefs, key, global);
      }) as typeof previousGet;
      win.fetch = (async (url: string, options: RequestInit) => {
        assert.isTrue(url.startsWith(base + "/"));
        assert.equal(options.redirect, "error");
        const path = url.slice(base.length);
        calls.push(path);
        const json = (data: unknown) => new win.Response(JSON.stringify(data));
        if (path === "/translate") {
          const payload = JSON.parse(String(options.body));
          assert.equal(options.method, "POST");
          assert.equal(payload.next_service, service);
          assert.equal(payload.noDual, "true");
          assert.isTrue(payload.asyncJob);
          assert.match(payload.fileContent, /^data:application\/pdf;base64,JVBER/u);
          fileName = payload.fileName.replace(/\.pdf$/u, ".zh-CN.mono.pdf");
        }
        if (liveURL) return previousFetch.call(win, url, options);
        if (path === "/health") return json({ status: "ok", version: "4.1.8", message: "PDF2zh Server is running" });
        if (path === "/translate") return json({ status: "accepted", taskId: "pdf2zh-test" });
        if (path === "/api/tasks") {
          if (rateLimited) {
            return json({ tasks: [{ taskId: "pdf2zh-test", status: "失败", finished: true,
              error: "429 Client Error: Too Many Requests for url: https://translate.example/private" }] });
          }
          statusReads++;
          if (statusReads === 1) {
            return json({ tasks: [{ taskId: "pdf2zh-test", status: "running", progress: 37 }] });
          }
          const arc = printer.querySelector<HTMLElement>(".bilingual-reader-export-ring > span");
          assert.include(arc?.style.background || "", "37%");
          assert.include(printer.title, "37/100");
          assert.include(printer.getAttribute("aria-label") || "", "点击停止");
          return json({ tasks: [{ taskId: "pdf2zh-test", status: "success", finished: true,
            result: { status: "success", fileList: [fileName] } }] });
        }
        assert.equal(path, "/translatedFile/" + fileName);
        return new win.Response(await readPDFFile(temporaryFile) as Uint8Array<ArrayBuffer>);
      }) as typeof previousFetch;
      printer = printFromToolbar(alerts, undefined, () => "pdf2zh");
      await waitForPrinter(printer, liveURL ? 125000 : 20000);
      assert.isEmpty(alerts);
      assert.lengthOf(calls.filter(path => path === "/translate"), 1);
      assert.isTrue(calls.some(path => path.startsWith("/translatedFile/")));
      const [id] = parent.getAttachments().filter(child => !before.includes(child));
      assert.isOk(id, "PDF2zh did not attach its output");
      const output = Zotero.Items.get(id);
      assert.equal(output.parentID, parent.id);
      assert.include(String(output.getField("title")), "PDF2zh 左右对照");
      const file = Zotero.File.pathToFile((await output.getFilePathAsync()) as string);
      const pdf = await PDFDocument.load(await readPDFFile(file));
      assert.equal(pdf.getPageCount(), 1);
      assert.isAbove(pdf.getPage(0).getWidth(), 1100);
      const dir = env.get("BR_PDF_REGRESSION_DIR");
      if (dir) file.copyTo(Zotero.File.pathToFile(dir), "pdf2zh-paired.pdf");
      await output.eraseTx();
      if (!liveURL) {
        rateLimited = true;
        printer = printFromToolbar(alerts, undefined, () => "pdf2zh");
        await waitForPrinter(printer);
        assert.lengthOf(alerts, 1);
        assert.include(alerts[0], "HTTP 429");
        assert.notInclude(alerts[0], "translate.example");
        assert.deepEqual(parent.getAttachments(), before);
      }
    } finally {
      Zotero.Prefs.get = previousGet;
      win.fetch = previousFetch;
    }
  });

  nativeTest("cancels a toolbar export before attachment import and restores the control", async () => {
    const before = parent.getAttachments();
    const alerts: string[] = [];
    const button = printFromToolbar(alerts);
    assert.equal(button.getAttribute("aria-busy"), "true");
    const ring = button.querySelector<HTMLElement>(".bilingual-reader-export-ring");
    assert.exists(ring, "Export progress belongs inside the existing button");
    assert.equal(ring?.style.width, "21px");
    assert.lengthOf(button.parentElement!.children, 1, "Export must not add a toolbar slot");
    assert.include(button.title, "点击停止");
    assert.equal(button.getAttribute("aria-label"), button.title);
    button.click();
    assert.isTrue(button.disabled);
    await waitForPrinter(button);
    assert.deepEqual(parent.getAttachments(), before, "Cancel must not create an attachment");
    assert.equal(button.textContent, "🖨️");
  });

  nativeTest("the default stacked export ignores the removed appendix preference and still embeds figures", async () => {
    const figure = doc.querySelector<HTMLElement>("figure.sdt-source-crop")!;
    assert.equal(figure.dataset.sourceCropState, "ready");
    assert.isNull(figure.querySelector("img")!.getAttribute("src"));

    const translated = doc.createElement("div");
    translated.className = "bilingual-reader-translation";
    translated.dataset.state = "done";
    translated.textContent = "测试译文。";
    doc.querySelector('[data-ref-path="0"]')!.after(translated);
    const initial = parent.getAttachments();
    const alerts: string[] = [];
    const oldPref = "extensions.zotero.bilingualreader.export.useOriginal";
    const previous = Zotero.Prefs.get(oldPref, true);
    try {
      Zotero.Prefs.set(oldPref, true, true);
      await waitForPrinter(printFromToolbar(alerts));
      assert.isEmpty(alerts);
      assert.equal(figure.dataset.sourceCropState, "loaded");
      const [newID] = parent.getAttachments().filter((id) => !initial.includes(id));
      assert.exists(newID);
      assert.equal(Zotero.Items.get(newID).parentID, parent.id);
      const file = Zotero.File.pathToFile((await Zotero.Items.get(newID).getFilePathAsync()) as string);
      const pdf = await PDFDocument.load(await readPDFFile(file));
      assert.isTrue(pdf.getPages().every(page => page.getWidth() < 600));
      assert.isTrue(pdf.context.enumerateIndirectObjects().some(([, object]) =>
        object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image")));
      const environment = Components.classes["@mozilla.org/process/environment;1"]
        .getService(Components.interfaces.nsIEnvironment);
      const dir = environment.get("BR_PDF_REGRESSION_DIR");
      if (dir) file.copyTo(Zotero.File.pathToFile(dir), "offscreen-reflow.pdf");
    } finally {
      if (previous === undefined) Zotero.Prefs.clear(oldPref, true);
      else Zotero.Prefs.set(oldPref, previous, true);
      translated.remove();
      // These fixtures insert translations directly, without the production observer.
      // Restore the native annotation geometry before the next test.
      view._handleViewUpdate(true);
    }
  });

  nativeTest("prints both positioned translations on the right and keeps the original on the left", async () => {
    const before = parent.getAttachments();
    await saveSideBySidePDF(reader, attachment, [{
      pageIndex: 0,
      paragraphs: [
        { text: "LEFTANCHOR 左栏原位译文。", rects: [{ left: 49, bottom: 696, right: 202, top: 713 }] },
        { text: "RIGHTANCHOR 右栏原位译文。", rects: [{ left: 314, bottom: 696, right: 483, top: 713 }] },
      ],
    }], null);
    const [id] = parent.getAttachments().filter(itemID => !before.includes(itemID));
    assert.exists(id);
    const file = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
    const pdf = await PDFDocument.load(await readPDFFile(file));
    assert.equal(pdf.getPageCount(), 1);
    assert.isAbove(pdf.getPage(0).getWidth(), 1200);
    const env = Components.classes["@mozilla.org/process/environment;1"]
      .getService(Components.interfaces.nsIEnvironment);
    const dir = env.get("BR_PDF_REGRESSION_DIR");
    if (dir) file.copyTo(Zotero.File.pathToFile(dir), "side-by-side-export.pdf");
  });

  function alignmentError(): number {
    const path = view._annotationRenderRootEl.querySelector('[data-annotation-id="LAYOUT01"] path');
    assert.exists(path, "Zotero must display the native highlight");
    const range = view.toDisplayedRange({ pageIndex: 0, rects: [[50, 690, 180, 705]] });
    return Math.abs(path.getBoundingClientRect().top - range.getBoundingClientRect().top);
  }

  nativeTest(
    "reproduces stale coordinates and fixes insertion, text growth, resize, and removal",
    async function () {
      assert.isBelow(alignmentError(), 2);
      const block = doc.createElement("div");
      block.className = "bilingual-reader-translation";
      block.style.cssText = "height:70px;line-height:20px";
      block.textContent = "等待翻译…";
      doc.querySelector('[data-ref-path="0"]')!.after(block);
      await Zotero.Promise.delay(100);
      assert.isAbove(alignmentError(), 40, "Without the fix, the cached highlight stays behind");

      observeReadingLayout(view, doc);
      await Zotero.Promise.delay(100);
      assert.isBelow(alignmentError(), 2, "Inserted translation must refresh native coordinates");

      block.style.height = "auto";
      block.textContent = "译文第一行\n译文第二行\n译文第三行\n译文第四行";
      block.style.whiteSpace = "pre-wrap";
      await Zotero.Promise.delay(100);
      assert.isBelow(alignmentError(), 2, "Completed translations must remain aligned");

      block.style.height = "130px";
      await Zotero.Promise.delay(100);
      assert.isBelow(alignmentError(), 2, "Later layout changes must remain aligned");

      block.remove();
      cleanupReadingLayout(doc);
      assert.isBelow(
        alignmentError(),
        2,
        "Turning bilingual display off restores original geometry",
      );
      assert.equal(
        view._annotations[0].position.rects[0][1],
        690,
        "Stored PDF coordinates stay unchanged",
      );
    },
  );

  nativeTest("does not redraw in a loop or after cleanup", async function () {
    let updates = 0;
    const original = view._handleViewUpdate;
    view._handleViewUpdate = (...args: any[]) => {
      updates++;
      return original.apply(view, args);
    };
    try {
      observeReadingLayout(view, doc);
      observeReadingLayout(view, doc);
      await Zotero.Promise.delay(150);
      const settled = updates;
      await Zotero.Promise.delay(150);
      assert.equal(
        updates,
        settled,
        "Rendering the annotation overlay must not retrigger observation",
      );
      cleanupReadingLayout(doc);
      const stopped = updates;
      doc.querySelector('[data-ref-path="0"]')!.textContent += " More text after cleanup.";
      await Zotero.Promise.delay(100);
      assert.equal(updates, stopped);
    } finally {
      cleanupReadingLayout(doc);
      view._handleViewUpdate = original;
    }
  });
  nativeTest("falling back from a failed Zotero reading mode uses MinerU with consent", async () => {
    const env = Components.classes["@mozilla.org/process/environment;1"]
      .getService(Components.interfaces.nsIEnvironment);
    const liveToken = env.get("BR_MINERU_LIVE_TOKEN");
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const tokenPref = "extensions.zotero.bilingualreader.native.cloud.mineru.key";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const originalPrefGet = Zotero.Prefs.get;
    const originalRequest = Zotero.HTTP.request;
    const mainWindow = Zotero.getMainWindow();
    const originalFetch = mainWindow.fetch;
    const alerts: string[] = [];
    const consentPrompts: string[] = [];
    const requests: string[] = [];
    const selector = ".bilingual-reader-mineru-reading";
    const toolbar = reader._iframeWindow.document;
    const upload = "https://mineru.oss-cn-shanghai.aliyuncs.com/synthetic";
    const result = "https://cdn-mineru.openxlab.org.cn/synthetic.zip";
    const archive = "UEsDBBQAAAAIAPVUeV0OU6jFYQAAAJUAAAAZAAAAZml4dHVyZV9jb250ZW50X2xpc3QuanNvbnWMMQqAMBAEv3KkFrH2B9aWIhLMEgMaQ1zBIP7dCHZis8PCMN2pmAJULYo4qIqX+bfJcwLdKBHaIMqs07pTiI3lIwZtMThzZLm6CvkvNd4gII+nRGcnyrjO++LlEb6p/gZQSwECFAMUAAAACAD1VHldDlOoxWEAAACVAAAAGQAAAAAAAAAAAAAAgAEAAAAAZml4dHVyZV9jb250ZW50X2xpc3QuanNvblBLBQYAAAAAAQABAEcAAACYAAAAAAA=";
    let consent = false;
    const failedReader = {
      itemID: attachment.id,
      _internalReader: {
        _primaryView: reader._internalReader._primaryView,
        _iframeWindow: reader._iframeWindow,
        _setReadingMode: async () => { throw new Error("Synthetic SDT failure"); },
      },
      _iframeWindow: {
        document: toolbar,
        confirm: (message: string) => { consentPrompts.push(message); return consent; },
        alert: (message: string) => { alerts.push(message); },
      },
    };

    try {
      clearTranslationCache();
      Zotero.Prefs.get = ((key: string, global?: boolean) =>
        key === tokenPref ? (liveToken || "synthetic-mineru") : originalPrefGet.call(Zotero.Prefs, key, global)
      ) as typeof originalPrefGet;
      // Keep the user-provided live Token out of Zotero preferences and logs.
      Zotero.Prefs.set(enginePref, "bing", true);
      Zotero.HTTP.request = (async (method: string, url: string, options: any) => {
        requests.push(new URL(url).hostname + " " + method);
        if (url.startsWith("https://edge.microsoft.com/")) {
          return { status: 200, response: [{ translations: [{ text: "MinerU 测试译文。" }] }] };
        }
        if (liveToken) return originalRequest.call(Zotero.HTTP, method, url, options);
        if (url.endsWith("/file-urls/batch")) {
          return { status: 200, response: { code: 0, data: { batch_id: "test", file_urls: [upload] } } };
        }
        if (url.endsWith("/extract-results/batch/test")) {
          return { status: 200, response: { code: 0, data: { extract_result: [{ state: "done", full_zip_url: result }] } } };
        }
        assert.fail("Unexpected MinerU API request");
      }) as typeof originalRequest;
      if (!liveToken) mainWindow.fetch = (async (url: string, options: RequestInit) => {
        if (url === upload) {
          assert.equal(options.method, "PUT");
          assert.isUndefined(options.headers);
          assert.equal(options.credentials, "omit");
          return { ok: true, status: 200 };
        }
        assert.equal(url, result);
        const bytes = Uint8Array.from(mainWindow.atob(archive), (character) => character.charCodeAt(0));
        return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
      }) as typeof originalFetch;

      await toggleBilingualReading(failedReader);
      assert.lengthOf(consentPrompts, 1);
      assert.isEmpty(requests);
      assert.notExists(toolbar.querySelector(selector));

      consent = true;
      await toggleBilingualReading(failedReader);
      const panel = toolbar.querySelector(selector) as HTMLElement;
      assert.exists(panel);
      const status = panel.shadowRoot?.querySelector(".status")?.textContent || "";
      assert.include(status, "已完成 · 解析：MinerU", status);
      assert.include(panel.shadowRoot?.querySelector(".en")?.textContent,
        "Synthetic reader layout test.");
      assert.include(panel.shadowRoot?.querySelector(".zh")?.textContent, "MinerU 测试译文。");
      assert.include(requests, "mineru.net POST");

      const before = parent.getAttachments();
      const numberRequests = requests.length;
      const fallback = getMinerUReadingResult(failedReader);
      assert.exists(fallback);
      await exportNativePDFBilingual(failedReader, null, fallback, "side-by-side");
      const physical = await parseNormalPDFWithPDFJS(normalPDF!);
      assert.include(alerts.join("\n"), "左右对照导出成功",
        alerts.join(" | ") + " source: " + JSON.stringify(physical.pages[0].blocks.map(b => b.text)));
      assert.lengthOf(requests, numberRequests, "Export must reuse the completed MinerU result");
      const [id] = parent.getAttachments().filter((id) => !before.includes(id));
      assert.exists(id);
      const path = await Zotero.Items.get(id).getFilePathAsync() as string;
      const file = Zotero.File.pathToFile(path);
      const pdf = await PDFDocument.load(await readPDFFile(file));
      assert.equal(pdf.getPageCount(), 1);
      assert.isAbove(pdf.getPage(0).getWidth(), 1200);
      const dir = env.get("BR_PDF_REGRESSION_DIR");
      if (dir) file.copyTo(Zotero.File.pathToFile(dir), "mineru-fallback.pdf");

      const beforeStacked = parent.getAttachments();
      await exportNativePDFBilingual(failedReader, null, fallback, "stacked");
      assert.include(alerts.join("\n"), "上下对照导出成功");
      assert.lengthOf(requests, numberRequests, "Stacked export also reuses the MinerU result");
      const [stackedID] = parent.getAttachments().filter(id => !beforeStacked.includes(id));
      const stackedPath = await Zotero.Items.get(stackedID).getFilePathAsync() as string;
      const stackedFile = Zotero.File.pathToFile(stackedPath);
      const stackedPDF = await PDFDocument.load(await readPDFFile(stackedFile));
      assert.equal(stackedPDF.getPageCount(), 1);
      assert.isBelow(stackedPDF.getPage(0).getWidth(), 600);
      if (dir) stackedFile.copyTo(Zotero.File.pathToFile(dir), "mineru-stacked.pdf");

      await toggleBilingualReading(failedReader);
      assert.notExists(toolbar.querySelector(selector));
    } finally {
      if (toolbar.querySelector(selector)) await toggleBilingualReading(failedReader);
      mainWindow.fetch = originalFetch;
      Zotero.Prefs.get = originalPrefGet;
      Zotero.HTTP.request = originalRequest;
      Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  nativeTest("recovers a missing reading-mode figure from the original PDF when it comes into view", async () => {
    const figure = doc.querySelector<HTMLElement>("figure.sdt-source-crop")!;
    const originalImage = figure.querySelector("img")!;
    originalImage.removeAttribute("src");
    figure.dataset.sourceCropState = "unavailable";

    const originalLogError = Zotero.logError;
    const recoveryErrors: string[] = [];
    Zotero.logError = ((error: Error) => {
      recoveryErrors.push(String(error));
      originalLogError.call(Zotero, error);
    }) as typeof Zotero.logError;
    observeReadingLayout(view, doc, reader);
    try {
      figure.scrollIntoView({ block: "center" });
      for (let attempt = 0; attempt < 100 && figure.dataset.sourceCropState !== "loaded"; attempt++) {
        await Zotero.Promise.delay(50);
      }
      assert.equal(figure.dataset.sourceCropState, "loaded", recoveryErrors.join(" | "));
      const recovered = figure.querySelector("img")!;
      assert.match(recovered.src, /^data:image\/png;base64,/u);
      assert.closeTo(recovered.naturalWidth / recovered.naturalHeight, 1.9, 0.02);
      const canvas = doc.createElement("canvas");
      canvas.width = recovered.naturalWidth;
      canvas.height = recovered.naturalHeight;
      const context = canvas.getContext("2d")!;
      context.drawImage(recovered, 0, 0);
      const pixel = (fraction: number) => Array.from(context.getImageData(
        Math.floor(canvas.width * fraction), Math.floor(canvas.height / 2), 1, 1,
      ).data);
      assert.deepEqual(pixel(0.25), [255, 0, 0, 255]);
      assert.deepEqual(pixel(0.75), [0, 0, 255, 255]);
    } finally {
      Zotero.logError = originalLogError;
      cleanupReadingLayout(doc);
      doc.defaultView?.scrollTo(0, 0);
    }
  });

  nativeTest("pairs unpositioned translations with the original without repeating the original", async () => {
    const before = parent.getAttachments();
    const note = await saveSideBySidePDF(reader, attachment, [{
      pageIndex: 0,
      paragraphs: [{ text: "OVERFLOWANCHOR 位置不明的译文必须保留。", rects: [] }],
    }], null);
    assert.include(note, "译文续页");
    const [id] = parent.getAttachments().filter(id => !before.includes(id));
    const file = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
    const pdf = await PDFDocument.load(await readPDFFile(file));
    assert.equal(pdf.getPageCount(), 1);
    const env = Components.classes["@mozilla.org/process/environment;1"]
      .getService(Components.interfaces.nsIEnvironment);
    const dir = env.get("BR_PDF_REGRESSION_DIR");
    if (dir) file.copyTo(Zotero.File.pathToFile(dir), "in-place-continuation.pdf");
  });

  nativeTest("direct CJK continuation preserves every numbered line without repeating the source", async () => {
    const before = parent.getAttachments();
    const lines = Array.from({ length: 112 }, (_, i) => "BRDIRECT" + String(i).padStart(4, "0") + " 中文续页完整性");
    const note = await saveSideBySidePDF(reader, attachment, [{
      pageIndex: 0, paragraphs: [{ text: lines.join("\n"), rects: [] }],
    }], null, undefined, { renderer: "direct" });
    assert.include(note, "译文续页");
    assert.notInclude(note, "兼容打印");
    const [id] = parent.getAttachments().filter(id => !before.includes(id));
    assert.exists(id);
    const file = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
    const pdf = await PDFDocument.load(await readPDFFile(file));
    assert.isAtLeast(pdf.getPageCount(), 3);
    const env = Components.classes["@mozilla.org/process/environment;1"].getService(Components.interfaces.nsIEnvironment);
    const dir = env.get("BR_PDF_REGRESSION_DIR");
    if (dir) file.copyTo(Zotero.File.pathToFile(dir), "direct-continuation.pdf");
  });

  nativeTest("strict direct mode rejects missing glyphs; automatic mode falls back to actual browser printing", async () => {
    const before = parent.getAttachments();
    // Noto Sans CJK SC does not cover the DNA emoji; the ASCII and Chinese
    // anchors must survive the fallback independently of system emoji fonts.
    const pages = [{ pageIndex: 0, paragraphs: [{ text: "BRFALLBACK 兼容打印验证 🧬", rects: [] }] }];
    let rejected = false;
    try { await saveSideBySidePDF(reader, attachment, pages, null, undefined, { renderer: "direct" }); }
    catch (error) {
      assert.include(String(error), "does not cover every character");
      rejected = true;
    }
    assert.isTrue(rejected, "Strict direct mode must not silently print");
    assert.deepEqual(parent.getAttachments(), before);
    const note = await saveSideBySidePDF(reader, attachment, pages, null);
    assert.include(note, "1 页直接生成不可用，已使用兼容打印");
    const [id] = parent.getAttachments().filter(id => !before.includes(id));
    assert.exists(id);
    const file = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
    assert.equal((await PDFDocument.load(await readPDFFile(file))).getPageCount(), 1);
    const env = Components.classes["@mozilla.org/process/environment;1"].getService(Components.interfaces.nsIEnvironment);
    const dir = env.get("BR_PDF_REGRESSION_DIR");
    if (dir) file.copyTo(Zotero.File.pathToFile(dir), "direct-fallback.pdf");
    const existing = parent.getAttachments();
    const legacyNote = await saveSideBySidePDF(reader, attachment, [{
      pageIndex: 0, paragraphs: [{ text: "BRLEGACY 旧版打印验证", rects: [] }],
    }], null, undefined, { renderer: "browser" });
    assert.notInclude(legacyNote, "直接生成不可用");
    const [legacyID] = parent.getAttachments().filter(id => !existing.includes(id));
    assert.exists(legacyID);
    const legacy = Zotero.File.pathToFile((await Zotero.Items.get(legacyID).getFilePathAsync()) as string);
    assert.equal((await PDFDocument.load(await readPDFFile(legacy))).getPageCount(), 1);
    if (dir) legacy.copyTo(Zotero.File.pathToFile(dir), "direct-legacy.pdf");
  });

  nativeTest("exports an image-only PDF through MinerU geometry and the PaddleOCR provider", async () => {
    const scanDoc = Zotero.getMainWindow().document;
    const canvas = scanDoc.createElementNS("http://www.w3.org/1999/xhtml", "canvas") as HTMLCanvasElement;
    canvas.width = 600;
    canvas.height = 800;
    const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 600, 800);
    ctx.fillStyle = "#111";
    ctx.font = "16px sans-serif";
    ctx.fillText("English text in the scan", 60, 100);
    ctx.fillStyle = "#e00040";
    ctx.fillRect(60, 200, 100, 80);
    const source = await PDFDocument.create();
    const page = source.addPage([600, 800]);
    page.drawImage(await source.embedPng(canvas.toDataURL()), { x: 0, y: 0, width: 600, height: 800 });

    const imageOnly = new Zotero.Item("document");
    imageOnly.setField("title", "Image-only OCR validation");
    await imageOnly.saveTx();
    const file = Zotero.getTempDirectory();
    file.append("br-scan-" + Date.now() + ".pdf");
    await writePDFFile(file, await source.save());
    try {
      const scan = await Zotero.Attachments.importFromFile({ file, parentItemID: imageOnly.id });
      const active = await Zotero.Reader.open(scan.id);
      await active._initPromise;
      await active._internalReader._primaryView.initializedPromise;
      const physical = await parseNormalPDFWithPDFJS(getNormalPDFProxy(active)!);
      assert.isEmpty(physical.pages[0].blocks);
      const ocr = normalizeMinerU(physical, [{
        type: "text", page_idx: 0, text: "English text in the scan", bbox: [98, 103, 442, 131],
      }]);
      const note = await saveSideBySidePDF(active, scan, [{
        pageIndex: 0,
        paragraphs: [{ text: "OCRANCHOR 扫描件中文译文", rects: ocr.pages[0].blocks[0].lineRects! }],
      }], null);
      assert.isEmpty(note);
      const [id] = imageOnly.getAttachments().filter(itemID => itemID !== scan.id);
      const output = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
      const pdf = await PDFDocument.load(await readPDFFile(output));
      assert.equal(pdf.getPageCount(), 1);
      const env = Components.classes["@mozilla.org/process/environment;1"]
        .getService(Components.interfaces.nsIEnvironment);
      const dir = env.get("BR_PDF_REGRESSION_DIR");
      if (dir) output.copyTo(Zotero.File.pathToFile(dir), "in-place-scanned.pdf");
      const url = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";
      const resultURL = "https://paddleocr-store-4.bj.bcebos.com/synthetic.jsonl";
      const win = Zotero.getMainWindow();
      const previousGet = Zotero.Prefs.get;
      const previousRequest = Zotero.HTTP.request;
      const previousFetch = win.fetch;
      const preferences: Record<string,string> = {
        "native.backend":"pdfjs", "native.cloud.paddleocr.key":"synthetic-paddle-token",
        "native.cloud.paddleocr.model":"PP-StructureV3",
        "engine":"bing",
      };
      const calls: string[] = [];
      const alerts: string[] = [];
      const prompts: string[] = [];
      const cloudReader = {
        type: "pdf", itemID: scan.id, _internalReader: active._internalReader,
        _iframeWindow: {
          document: active._iframeWindow.document,
          confirm(message:string) {
            prompts.push(message);
            return false;
          },
          alert(message:string) { alerts.push(message); },
        },
      };
      try {
        Zotero.Prefs.get = ((key:string, global?:boolean) => {
          const name = key.replace(/^extensions\.zotero\.bilingualreader\./u,"");
          return preferences[name] ?? previousGet.call(Zotero.Prefs,key,global);
        }) as typeof previousGet;
        Zotero.HTTP.request = (async (method:string, destination:string, options:any) => {
          calls.push(method + " " + destination);
          if (destination.startsWith("https://edge.microsoft.com/")) {
            return {status:200,response:[{translations:[{text:"扫描文档中文译文。"}]}]};
          }
          assert.equal(options.headers.Authorization,"Bearer synthetic-paddle-token");
          if (method === "POST") {
            const form = new TextDecoder().decode(new Uint8Array(options.body));
            assert.include(form, "PaddleOCR-VL-1.6");
            assert.notInclude(form, "PP-StructureV3");
          }
          const data = destination === url && method === "POST" ? {jobId:"scan"}
            : destination === url + "/scan" && method === "GET"
              ? {state:"done",resultUrl:{jsonUrl:resultURL}} : assert.fail("Unexpected PaddleOCR request");
          return {status:200,response:{code:0,data}};
        }) as typeof previousRequest;
        win.fetch = (async (url:string, options:RequestInit) => {
          assert.equal(url,resultURL);
          assert.equal(options.credentials,"omit");
          assert.equal(options.redirect,"error");
          assert.isUndefined(options.headers);
          return new win.Response(JSON.stringify({result:{layoutParsingResults:[{
            markdown:{text:"English text in the scan"},
            prunedResult:{width:600,height:800,parsing_res_list:[
              {block_label:"text",block_content:"English text in the scan",block_bbox:[60,80,270,110]},
            ]},
          }]}}));
        }) as typeof previousFetch;
        const before = imageOnly.getAttachments();
        await waitForPrinter(printFromToolbar(alerts, cloudReader, () => "paddleocr"));
        assert.isEmpty(prompts);
        assert.equal(calls.filter(call=>call==="POST "+url).length,1);
        assert.isEmpty(alerts);
        const [newID] = imageOnly.getAttachments().filter(itemID=>!before.includes(itemID));
        assert.isOk(newID);
        const paired = Zotero.Items.get(newID);
        assert.equal(paired.parentID, imageOnly.id);
        assert.include(String(paired.getField("title")), "PaddleOCR 左右对照");
        const result = Zotero.File.pathToFile((await paired.getFilePathAsync()) as string);
        assert.equal((await PDFDocument.load(await readPDFFile(result))).getPageCount(),1);
        if (dir) result.copyTo(Zotero.File.pathToFile(dir), "paddleocr-scanned.pdf");

      } finally {
        Zotero.Prefs.get = previousGet;
        Zotero.HTTP.request = previousRequest;
        win.fetch = previousFetch;
      }

    } finally {
      if (file.exists()) file.remove(false);
      await imageOnly.eraseTx();
    }
  });

  nativeTest("shows Marfan paper translations after Zotero replaces pending and completed paragraph nodes", async () => {
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const servicePref = "extensions.zotero.ZoteroPDFTranslate.translateSource";
    const batchPref = "extensions.zotero.bilingualreader.maxBatchParagraphs";
    const rotationPref = "extensions.zotero.bilingualreader.freeRotation";
    const concurrencyPref = "extensions.zotero.bilingualreader.maxConcurrent";
    const keys = [enginePref, servicePref, batchPref, rotationPref, concurrencyPref];
    const previous = keys.map(key => Zotero.Prefs.get(key, true));
    const originalPlugin = (Zotero as any).PDFTranslate;
    const samples = [
      ["An excess of loss-of-cysteine variants was observed in the S group (63 vs 20%, p = 0.004).",
        "S 组的半胱氨酸缺失变异更多（63 对 20%，p = 0.004）。"],
      ["Rare coding variants", "罕见编码变异"],
      ["The preliminary WES simulation used 51 patients to detect 50 to 100% of the modifier genes (Figure S4).",
        "在初步 WES 模拟中，51 名患者可检出 50 至 100% 的修饰基因（图 S4）。"],
      ["WES identified 50,000 variants. SKAT-O yielded the lowest P-value (1.4 × 10−4) for TUBGCP2.",
        "WES 检出 50,000 个变异。SKAT-O 得到 TUBGCP2 最低 P 值（1.4 × 10−4）。"],
      ["The study compared two groups.", "研究比较了两组。"],
      ["The next section presents the results.", "下一节介绍结果。"],
    ];
    const root = doc.querySelector("#sdt-content")!;
    const container = doc.createElement("section");
    const sampleElements = samples.map(([text], i) => {
      const wrapper = doc.createElement("section");
      const source = doc.createElement(i === 1 ? "h2" : "p");
      source.dataset.refPath = String(901 + i);
      source.textContent = text;
      wrapper.append(source);
      container.append(wrapper);
      return wrapper;
    });
    root.prepend(container);
    let finish: (() => void) | undefined;
    let started: (() => void) | undefined;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const alerts: string[] = [];
    const workingReader = {
      itemID: attachment.id,
      _internalReader: reader._internalReader,
      _iframeWindow: { document: reader._iframeWindow.document, alert: (message: string) => alerts.push(message) },
    };
    let task: Promise<void> | undefined;
    function assertTranslations(): void {
      const blocks = [...container.querySelectorAll(".bilingual-reader-translation")];
      assert.deepEqual(blocks.map(block => block.textContent), samples.map(([, translated]) => translated));
      assert.isTrue(blocks.every(block => block.getAttribute("data-state") === "done"));
    }
    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "pdftranslate", true);
      Zotero.Prefs.set(servicePref, "bing", true);
      Zotero.Prefs.set(batchPref, 1, true);
      Zotero.Prefs.set(rotationPref, false, true);
      Zotero.Prefs.set(concurrencyPref, 4, true);
      (Zotero as any).PDFTranslate = { api: { translate: async (text: string) => {
        const sample = samples.find(([source]) => source === text);
        if (sample?.[0] === samples[0][0]) {
          started?.();
          await blocked;
        }
        return { status: "success", result: sample?.[1] || "合成测试译文。", service: "bing" };
      } } };
      task = toggleBilingualReading(workingReader);
      await Promise.race([entered, Zotero.Promise.delay(12000).then(() => { throw new Error("Source paragraph not requested"); })]);
      assert.isAtMost(container.querySelectorAll(".bilingual-reader-translation").length, 4,
        "Pending paragraphs should only create placeholders up to the worker limit");
      const replacement = sampleElements[0].cloneNode(true);
      sampleElements[0].replaceWith(replacement);
      finish?.();
      await task;
      assertTranslations();
      const newWrapper = replacement.cloneNode(true) as HTMLElement;
      newWrapper.querySelector(".bilingual-reader-translation")?.remove();
      (replacement as HTMLElement).replaceWith(newWrapper);
      for (let i = 0; i < 60 && !newWrapper.querySelector(".bilingual-reader-translation"); i++) {
        await Zotero.Promise.delay(20);
      }
      assertTranslations();
      assert.isEmpty(alerts);
    } finally {
      finish?.();
      await task;
      await toggleBilingualReading(workingReader);
      (Zotero as any).PDFTranslate = originalPlugin;
      keys.forEach((key, index) => {
        if (previous[index] === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, previous[index], true);
      });
      container.remove();
    }
  });

  it("keeps the two columns of a supplied original article at their source positions", async function () {
    const env = Components.classes["@mozilla.org/process/environment;1"]
      .getService(Components.interfaces.nsIEnvironment);
    const sourcePath = env.get("BR_INPLACE_SOURCE_PDF");
    const dir = env.get("BR_PDF_REGRESSION_DIR");
    if (!sourcePath || !dir) this.skip();

    const sample = new Zotero.Item("document");
    sample.setField("title", "In-place two-column validation");
    await sample.saveTx();
    const article = await Zotero.Attachments.importFromFile({
      file: Zotero.File.pathToFile(sourcePath), parentItemID: sample.id,
    });
    const active = await Zotero.Reader.open(article.id);
    await active._initPromise;
    await active._internalReader._primaryView.initializedPromise;
    try {
      const input = await parseNormalPDFWithPDFJS(getNormalPDFProxy(active)!, undefined, undefined, true);
      assert.isAtLeast(input.pages.length, 3);
      const title = input.pages[0].blocks.find(block => block.text === "IVF outcomes among the four PCOS subtypes");
      const legend = input.pages[1].blocks.find(block => /^Fig\. 2 \| Classification/u.test(block.text));
      assert.equal(title?.type, "heading", JSON.stringify(input.pages[0].blocks
        .filter(block => /IVF outcomes among/u.test(block.text)).map(block => [block.type, block.text.slice(0, 150)])));
      assert.equal(legend?.type, "caption");
      assert.isAtLeast(legend?.lineRects?.length || 0, 5);
      const reusable = input.pages[0].blocks.find(block =>
        block.type === "paragraph" && block.text.length > 100)!;
      const pages = input.pages.map(page => ({
        pageIndex: page.index,
        // Simulate a coarse SDT anchor claiming an entire page even though
        // the existing translation only covers one source block.
        paragraphs: page.index === 0 ? [{
          sourceText: reusable.text, text: "此段复用已经完成的译文",
          rects: [{ left: 0, bottom: 0, right: page.width, top: page.height }],
        }] : [],
      }));
      const engineKey = "extensions.zotero.bilingualreader.engine";
      const allKey = "extensions.zotero.bilingualreader.translateAllPages";
      const prevEngine = Zotero.Prefs.get(engineKey, true);
      const prevAll = Zotero.Prefs.get(allKey, true);
      const prevRequest = Zotero.HTTP.request;
      const legendRequests: string[] = [];
      const continuationRequests: string[] = [];
      const pregnancyRequests: string[] = [];
      const followUpRequests: string[] = [];
      const reusedRequests: string[] = [];
      Zotero.Prefs.set(engineKey, "bing", true);
      Zotero.Prefs.set(allKey, true, true);
      Zotero.HTTP.request = (async (_method: string, _url: string, options: any) => {
        const text = String(options.body || "");
        let translated = "这是覆盖检查使用的模拟中文译文。";
        if (text.includes(reusable.text.slice(0, 40))) reusedRequests.push(text);
        if (text.includes("The clinical pregnancy rates for the four subtypes")) {
          pregnancyRequests.push(text);
          translated = "HA-PCOS、OB-PCOS、SHBG-PCOS 和 LH-PCOS 的临床妊娠率分别为 66.0%、62.9%、67.4% 和 66.7%，均高于对照组的 60.6%。" +
            "四种亚型的总妊娠丢失率分别为 31.5%、32.5%、24.7% 和 27.7%，均显著高于对照组的 19.8%（表 1）。" +
            "HA-PCOS 的临床妊娠丢失率最高（23.3%），尤其是在妊娠中期（OR 7.32，95% CI 4.94–10.85，图 4 和补充表 4）。" +
            "OB-PCOS 结局最差，临床妊娠率最低（62.9%），总妊娠丢失率最高（32.5%）。" +
            "相反，SHBG-PCOS 的总妊娠丢失率最低（24.7%），这有助于解释该亚型的妊娠结局为何最好（表 1）。" +
            "BMI 是用于聚类的变量之一，因此目前仍无法排除 BMI 对生育结局的潜在混杂影响。";
        } else if (text.includes("To investigate the long-term complications")) {
          followUpRequests.push(text);
          translated = "为研究四种亚型的长期并发症及疾病缓解情况，我们开展了纵向随访，中位随访时长为 6.5 年。" +
            "发现队列中，2014 至 2018 年确诊 PCOS 的 4,542 名女性接受了电话随访（图 1 和扩展数据表 3），其中 523 人自愿接受了体格检查（图 3，";
        }
        if (text.includes("Longitudinal follow-up for the four PCOS subtypes")) {
          translated = "四种 PCOS 亚型的纵向随访";
        } else if (text.includes("IVF outcomes among the four PCOS subtypes")) {
          translated = "四种 PCOS 亚型的体外受精结局";
        }
        if (/Regarding maternal complications/u.test(text)) {
          assert.include(text, "PCOS exhibited an increased risk");
          continuationRequests.push(text);
          translated = "关于孕产妇并发症，所有 PCOS 女性发生中重度卵巢过度刺激的风险均有所增加";
        } else if (/syndrome \(OHSS\)/u.test(text)) {
          continuationRequests.push(text);
          translated = "综合征（OHSS）的风险（各组 OR 均大于 1）。详见图 4 和补充表 4。LH-PCOS 亚型的风险最高。";
        }
        if (/Classification and validation of PCOS subtypes/u.test(text)) {
          assert.include(text, "first two principal");
          legendRequests.push(text);
          translated = "图 2｜PCOS 亚型的分类与验证。a，定量性状的前两个主成分。b，中国发现队列病例分布。c，各亚型的特征及箱线图的中位数与四分位范围。";
        } else if (text.includes("25th and 75th percentiles")) {
          translated = "须线表示第 5 和第 95 百分位。d 至 h，各验证队列的病例分布。i 至 m，各验证队列四种亚型的 ROC 曲线。";
        }
        return { status: 200, response: [{ translations: [{ text: translated }] }] };
      }) as typeof prevRequest;
      try {
        const result = await supplementReadingPDFPages(active, article, pages, null);
        assert.equal(result.missing, "");
        assert.equal(legendRequests.length, 1);
        assert.isAtLeast(continuationRequests.length, 2);
        assert.equal(pregnancyRequests.length, 1);
        assert.include(pregnancyRequests[0], "fertility outcomes cannot be excluded at this time");
        assert.equal(followUpRequests.length, 1);
        assert.include(followUpRequests[0], "voluntarily underwent physical examinations");
        assert.equal(reusedRequests.length, 0);
        assert.isTrue(result.pages[0].paragraphs.some(item =>
          item.text.startsWith("HA-PCOS、OB-PCOS、SHBG-PCOS") && item.rects[0].left > input.pages[0].width / 2));
        assert.isTrue(result.pages[0].paragraphs.some(item =>
          item.text.startsWith("为研究四种亚型") && item.rects[0].left < input.pages[0].width / 2));
        assert.isTrue(result.pages[0].paragraphs.some(item => item.text.startsWith("关于孕产妇并发症")));
        assert.isTrue(result.pages[2].paragraphs.some(item => item.text.startsWith("综合征（OHSS）")));
        assert.isTrue(result.pages[0].paragraphs.some(item => item.heading &&
          item.text === "四种 PCOS 亚型的体外受精结局"));
        assert.isTrue(result.pages[1].paragraphs.some(item => item.text.startsWith("图 2｜PCOS 亚型的分类与验证")));
        await saveSideBySidePDF(active, article, result.pages, null);
      } catch (error) {
        assert.fail((error as Error).message);
      } finally {
        Zotero.HTTP.request = prevRequest;
        Zotero.Prefs.set(engineKey, prevEngine, true);
        Zotero.Prefs.set(allKey, prevAll, true);
      }
      const [id] = sample.getAttachments().filter(id => id !== article.id);
      assert.exists(id);
      const file = Zotero.File.pathToFile((await Zotero.Items.get(id).getFilePathAsync()) as string);
      file.copyTo(Zotero.File.pathToFile(dir), "in-place-article.pdf");
    } finally {
      await sample.eraseTx();
    }
  });

});
