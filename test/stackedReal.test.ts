import { getPDFDiagnosticReport } from "../src/pdfDiagnostics";
import { assert } from "chai";
import { renderReaderExportButton } from "../src/readerUI";

describe("A mode real PDF in an isolated Zotero profile", function () {
  it("prints the actual SDT document and saves a searchable attachment", async function () {
    this.timeout(360000);
    const env = Components.classes["@mozilla.org/process/environment;1"].getService(
      Components.interfaces.nsIEnvironment,
    );
    const path = env.get("BR_REAL_PDF"),
      out = env.get("BR_REAL_OUTPUT");
    if (!path || !out) return this.skip();
    const parent = new Zotero.Item("document");
    parent.setField("title", "Stacked regression");
    await parent.saveTx();
    let reader: any;
    const win = Zotero.getMainWindow();
    const confirm = win.confirm;
    const prompts: string[] = [];
    win.confirm = (message) => {
      prompts.push(String(message));
      return true;
    };
    const save = async (name: string, data: unknown) => {
      const file = Zotero.File.pathToFile(out);
      file.append(name);
      await Zotero.File.putContentsAsync(file, JSON.stringify(data));
    };
    try {
      const source = await Zotero.Attachments.importFromFile({
        file: Zotero.File.pathToFile(path),
        parentItemID: parent.id,
      });
      reader = await Zotero.Reader.open(source.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;
      await (Zotero as any).SDT.ensure(source.id, { isPriority: true });
      await internal._setReadingMode(true, true);
      const view = internal._primarySDTView;
      await view.initializedPromise;
      const doc: Document = view._iframeDocument;
      await save("version.json", [
        internal._primaryView?._iframeWindow?.pdfjsLib?.version,
        internal._primaryView?._iframeWindow?.PDFViewerApplication?.pdfjsVersion,
        internal._primaryView?._pdfDocument?.numPages,
      ]);
      const root = doc.querySelector("#sdt-content")!;
      const text = root.textContent;
      const blocks = root.querySelectorAll(
        "p[data-ref-path], h1[data-ref-path], h2[data-ref-path], h3[data-ref-path], figcaption[data-ref-path]",
      );
      assert.isAbove(blocks.length, 20);
      await save(
        "blocks.json",
        Array.from(blocks, (block) => ({
          text: block.textContent,
          tag: block.tagName,
          table: !!block.closest("table,figure"),
        })),
      );
      for (let i = 0; i < blocks.length; i++) {
        const block = doc.createElement("div");
        block.className = "bilingual-reader-translation";
        block.dataset.state = "done";
        block.dataset.sourceRefPath = blocks[i].getAttribute("data-ref-path")!;
        block.textContent = "中文译文测试 BRZH" + String(i).padStart(5, "0");
        blocks[i].after(block);
      }
      doc.documentElement.dataset.bilingualReaderTranslationTotal = String(blocks.length);
      await save("input.json", {
        text,
        count: blocks.length,
        figures: root.querySelectorAll("figure.sdt-source-crop").length,
      });
      const toolbar = reader._iframeWindow.document;
      const button = toolbar.querySelector(".bilingual-reader-export-button");
      const packaged = env.get("BR_PACKAGED") === "1";
      let printer!: HTMLButtonElement;
      if (packaged) {
        assert.exists(button);
        printer = button;
      } else {
        button?.remove();

        renderReaderExportButton(
          {
            reader,
            doc: toolbar,
            append: (b: HTMLButtonElement) => {
              printer = b;
              const host = toolbar.createElement("div");
              toolbar.body.append(host);
              host.append(b);
            },
          },
          () => "stacked",
        );
      }
      const start = () => {
        if (!packaged) return printer.click();
        const accept = (subject: any) => {
          const dialog = subject.document.querySelector("dialog");
          const list = subject.document.getElementById("list");
          if (!dialog || list?.selectedIndex !== 0) {
            subject.close();
            return;
          }
          dialog.acceptDialog();
        };
        Services.obs.addObserver(accept, "select-dialog-loaded");
        try {
          printer.click();
        } finally {
          Services.obs.removeObserver(accept, "select-dialog-loaded");
        }
        assert.equal(printer.getAttribute("aria-busy"), "true");
      };
      start();
      assert.isTrue(!!toolbar.querySelector('[role="status"]'));
      printer.click();
      for (let i = 0; i < 50 && printer.getAttribute("aria-busy") === "true"; i++)
        await Zotero.Promise.delay(50);
      assert.equal(printer.getAttribute("aria-busy"), "false");
      assert.lengthOf(parent.getAttachments(), 1);
      start();
      for (let n = 0; n < 1400 && printer.getAttribute("aria-busy") === "true"; n++) {
        if (!(n % 12)) await save("progress.json", printer.title);
        await Zotero.Promise.delay(200);
      }
      if (!packaged) await save("trace.json", JSON.parse(getPDFDiagnosticReport()));
      await save("assets.json", {
        prompts,
        images: Array.from(root.querySelectorAll("img"), (img) => [
          img.complete,
          img.naturalWidth,
          img.src.slice(0, 18),
        ]),
        captions: Array.from(root.querySelectorAll("figcaption,.sdt-caption"), (c) => [
          c.textContent?.slice(0, 14),
          c.parentElement?.tagName,
          c.previousElementSibling?.className,
          c.parentElement?.previousElementSibling?.className,
          c.getAttribute("data-ref-path"),
        ]),
      });
      assert.isEmpty(prompts);
      assert.equal(printer.getAttribute("aria-busy"), "false");
      const ids = parent.getAttachments().filter((id) => id !== source.id);
      assert.lengthOf(ids, 1);
      const result = Zotero.Items.get(ids[0]);
      assert.equal(result.parentID, parent.id);
      const file = Zotero.File.pathToFile((await result.getFilePathAsync()) as string);
      file.copyTo(Zotero.File.pathToFile(out), "real.pdf");
    } catch (e: any) {
      await save("failure.json", String(e) + " " + e.stack);
      assert.fail(String(e));
    } finally {
      win.confirm = confirm;
      reader?.close();
      await parent.eraseTx();
    }
  });
});
