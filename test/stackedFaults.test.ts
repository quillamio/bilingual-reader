import { assert } from "chai";
import { PDFExportTask } from "../src/pdfExportTask";
import { PDF_DEADLINES, PDFOperationTimeoutError } from "../src/pdfOperationDeadline";
import { freezePDFExportImages } from "../src/pdfExportAssets";
import { snapshotPDFPage } from "../src/pdfNativeRuntime";
import { printHTMLToPDF, exportBilingualPDF } from "../src/readerUI";
import { getPDFDiagnosticReport, PDFTrace } from "../src/pdfDiagnostics";
import { saveCachedTranslation } from "../src/translationCache";
import { getCacheEngineTag } from "../src/settings";

describe("stacked export recovery", function () {
  this.timeout(60000);
  const never = () => new Promise(() => {});
  const document = () =>
    Zotero.getMainWindow().document.implementation.createHTMLDocument("regression");
  it("cancels a permanently pending PDF.js render and frees its canvas", async () => {
    const deadlines = PDF_DEADLINES as any,
      old = deadlines.render;
    let cancelled = 0,
      cleaned = 0;
    const page = {
      getViewport: () => ({ width: 16, height: 16 }),
      render: () => ({ promise: never(), cancel: () => cancelled++ }),
      cleanup: () => cleaned++,
    };
    try {
      deadlines.render = 15;
      await snapshotPDFPage({ getPage: async () => page }, 0, document(), null);
      assert.fail("deadline expected");
    } catch (e) {
      assert.instanceOf(e, PDFOperationTimeoutError);
    } finally {
      deadlines.render = old;
    }
    assert.equal(cancelled, 1);
    assert.equal(cleaned, 1);
  });
  it("retries one broken canvas once and leaves a visible marker beside intact text", async () => {
    const root = document().body;
    const canvas = root.ownerDocument!.createElement("canvas");
    let count = 0;
    Object.defineProperty(canvas, "toDataURL", {
      value: () => {
        count++;
        throw Error("private");
      },
    });
    root.append("正文", canvas, "译文");
    const clone = root.cloneNode(true) as HTMLElement;
    const report = await freezePDFExportImages(root, clone, new PDFExportTask());
    assert.equal(count, 2);
    assert.equal(report.failed, 1);
    assert.include(clone.textContent, "正文【图表未能载入，请对照原始 PDF】译文");
    assert.isTrue(canvas.isConnected);
  });
  it("rejects unwritable temp files, destroys stalled HiddenBrowser and redacts stack", async () => {
    const task = new PDFExportTask();
    task.trace = new PDFTrace();
    const dest = Zotero.getTempDirectory();
    dest.append("unused-stacked-test.pdf");
    const file = Zotero.File as any,
      put = file.putContentsAsync;
    const { HiddenBrowser } = ChromeUtils.importESModule(
      "chrome://zotero/content/HiddenBrowser.mjs",
    );
    const proto = HiddenBrowser.prototype,
      load = proto.load,
      destroy = proto.destroy;
    const deadlines = PDF_DEADLINES as any,
      old = deadlines.browserLoad;
    let destroyed = 0,
      path = "";
    try {
      file.putContentsAsync = async () => {
        throw Error("C:\\Users\\privateuser\\secret.pdf APIKEY manuscript");
      };
      try {
        await printHTMLToPDF("<p>test</p>", dest, undefined, task);
        assert.fail();
      } catch (e) {
        assert.include(String(e), "privateuser");
      }
      file.putContentsAsync = put;
      proto.load = function (value: string) {
        path = value;
        return never();
      };
      proto.destroy = function () {
        destroyed++;
        return destroy.call(this);
      };
      deadlines.browserLoad = 100;
      try {
        await printHTMLToPDF("<p>test</p>", dest, undefined, task);
        assert.fail();
      } catch (e) {
        assert.instanceOf(e, PDFOperationTimeoutError);
      }
      assert.equal(destroyed, 1);
      assert.isFalse(Zotero.File.pathToFile(path).exists());
      const report = getPDFDiagnosticReport();
      assert.include(report, "timeout");
      assert.notMatch(report, /privateuser|APIKEY|manuscript/);
    } finally {
      file.putContentsAsync = put;
      proto.load = load;
      proto.destroy = destroy;
      deadlines.browserLoad = old;
    }
  });
  it("exports two documents concurrently from v4 cache despite stale loading state without transport", async () => {
    const parents: any[] = [],
      readers: any[] = [],
      tasks: PDFExportTask[] = [];
    const http = Zotero.HTTP as any,
      previous = http.request;
    let calls = 0;
    try {
      for (let i = 0; i < 2; i++) {
        const parent = new Zotero.Item("document");
        parent.setField("title", "Cache regression " + i);
        await parent.saveTx();
        parents.push(parent);
        const source = new Zotero.Item("attachment") as any;
        source.attachmentLinkMode = Zotero.Attachments.LINK_MODE_LINKED_URL;
        source.setField("url", "https://example.invalid/fixture.pdf");
        source.parentID = parent.id;
        await source.saveTx();
        const doc = document();
        const text = "This sentence describes the scientific findings.";
        saveCachedTranslation(
          source.key,
          text,
          "这句话描述了科学研究结果。",
          getCacheEngineTag(),
          () => false,
        );
        doc.body.innerHTML =
          '<div id="sdt-content"><p data-ref-path="0">' +
          text +
          '</p><div data-source-ref-path="0" class="bilingual-reader-translation" data-state="loading">pending</div></div>';
        doc.documentElement.dataset.bilingualReaderTranslationTotal = "1";
        doc.documentElement.dataset.bilingualReaderRunning = "true";
        readers.push({ itemID: source.id, _primarySDTView: { _iframeDocument: doc } });
        tasks.push(new PDFExportTask());
      }
      http.request = (...args: any[]) => {
        calls++;
        return previous.apply(http, args);
      };
      await Promise.all(
        readers.map((reader, i) => exportBilingualPDF(reader, "stacked", null, tasks[i])),
      );
      assert.equal(calls, 0);
      tasks.forEach((task, i) => {
        assert.equal(task.trace?.result, "success");
        assert.deepEqual(task.trace?.coverage, { done: 1, hits: 1, pending: 1, unfinished: 0 });
        assert.lengthOf(parents[i].getAttachments(), 2);
      });
    } finally {
      http.request = previous;
      for (const parent of parents) await parent.eraseTx();
    }
  });
});
