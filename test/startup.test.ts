import { assert } from "chai";
import { config } from "../package.json";
import { refreshBilingualReading, toggleBilingualReading, translateTextLimited, translateTextRouted } from "../src/bilingualReader";
import {
  createTranslationRotation, getCacheMaxEntries, getEngine, getRouteEngines, getTranslationPageCount, migrateLegacyPreferences, setCacheMaxEntries,
  setTranslateAllPages,
} from "../src/settings";
import { renderReaderToolbar } from "../src/readerToolbar";
import { buildExportHTML, printHTMLToPDF } from "../src/readerUI";
import { composeSideBySidePDF, readPDFFile, writePDFFile } from "../src/pdfVectorExport";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { buildTranslatedPageHTML } from "../src/pdfNativeHtml";
import { freezePDFExportImages } from "../src/pdfExportAssets";
import {
  clearTranslationCache, enforceTranslationCacheLimit, getTranslationCacheStats,
  loadCachedTranslation, saveCachedTranslation,
} from "../src/translationCache";
import {
  SERVICE_CATALOG, getServiceSetting, updateServiceSettings,
} from "../src/serviceCatalog";
import { translateNativeParagraph } from "../src/nativeTranslation";
import {
  parseBingTranslation,
  translateBingBatch,
  parseGoogleTranslation,
} from "../src/builtInTranslationServices";
import { parseNormalPDFWithPDFJS, getNormalPDFProxy } from "../src/pdfNativeRuntime";
import { validateDoclingEndpoint } from "../src/pdfNativeDocling";
import { CancellationToken } from "../src/cancellationToken";
import { getTranslationAppearance, setTranslationAppearance } from "../src/translationAppearance";
import { clearTranslationCheckpoints } from "../src/zoteroCheckpoint";

describe("startup", function () {
  beforeEach(() => { clearTranslationCheckpoints(); });
  afterEach(() => { clearTranslationCheckpoints(); });
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
  });

  it("should register the preferences pane", function () {
    const pane = Zotero.PreferencePanes.pluginPanes.find(
      (entry) => entry.id === "bilingual-reader-preferences",
    );

    assert.exists(pane);
    assert.equal(pane?.pluginID, config.addonID);
    assert.match(pane?.src || "", /content\/preferences\.xhtml$/u);
  });

  it("should load the preferences controls", async function () {
    this.timeout(10000);
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    (Zotero as any).PDFTranslate = { api: { translate: () => undefined, getVersion: () => "2.4.8" } };
    const win = Zotero.Utilities.Internal.openPreferences("bilingual-reader-preferences");
    assert.exists(win);

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("bilingualreader-engine")) break;
        await Zotero.Promise.delay(50);
      }

      assert.exists(win?.document.getElementById("bilingualreader-engine"));
      const engine = win?.document.getElementById(
        "bilingualreader-engine",
      ) as HTMLSelectElement | null;
      const skipLastPages = win?.document.getElementById(
        "bilingualreader-skip-last-pages",
      ) as HTMLInputElement | null;

      const available = Array.from(engine?.options || []).map((option) => option.value);
      assert.equal(available.length, SERVICE_CATALOG.length + 2);
      for (const required of ["google", "bing", "deeplfree", "gemini", "claude",
        "qwenmt", "libretranslate", "mtranserver", "pdftranslate", "ollama"]) {
        assert.include(available, required);
      }
      assert.exists(win?.document.getElementById("bilingualreader-service-config-section"));
      assert.equal(engine?.value, "pdftranslate");
      assert.equal(engine?.selectedOptions[0].textContent, "Translate for Zotero（默认）");
      assert.notInclude(Array.from(engine!.options).find((option) => option.value === "google")?.label, "默认");
      assert.equal(skipLastPages?.value, "1");
      const input = (id: string) => win!.document.getElementById("bilingualreader-" + id) as HTMLInputElement;
      assert.isFalse(input("translate-all-pages").checked);
      assert.isTrue(input("translate-non-references").checked);
      assert.equal(input("translate-non-references").name, input("translate-all-pages").name);
      assert.equal(input("cache-max-entries").value, "1500");
      assert.notExists(win?.document.getElementById("bilingualreader-builtin-section"));
      assert.notExists(win?.document.getElementById("bilingualreader-pdftranslate-service"));
      assert.notExists(win?.document.getElementById("bilingualreader-pdftranslate-policy"));
      assert.equal(win?.document.getElementById("bilingualreader-pdftranslate-status")?.textContent,
        "使用 Translate for Zotero 2.4.8 的默认服务。");
      assert.equal(input("max-concurrent").value, "4");
      assert.equal(input("max-concurrent").max, "6");
      assert.equal(input("request-gap").value, "100");
      const speed = win!.document.getElementById("bilingualreader-speed-section")!;
      const speedRow = speed.querySelector("hbox")!;
      for (let attempt = 0; attempt < 50 && win!.getComputedStyle(speedRow).marginBlockEnd === "0px"; attempt++) {
        await Zotero.Promise.delay(30);
      }
      assert.equal(win!.getComputedStyle(speedRow).marginBlockEnd, "4px");
      assert.equal(win!.getComputedStyle(speed.querySelector("h3")!).marginBlockStart, "0px");
      assert.notExists(win?.document.getElementById("bilingualreader-export-layout"));
      assert.equal(Array.from(engine!.options).find((option) => option.value === "glm47flash")?.label,
        "智谱 GLM-4.7-Flash");
      const rotation = input("free-rotation");
      assert.isTrue(rotation.checked);
      assert.isTrue(rotation.closest("groupbox")?.contains(engine));
      assert.isTrue((win?.document.getElementById("bilingualreader-advanced-settings") as HTMLDetailsElement).open);
      assert.notExists(win?.document.getElementById("bilingualreader-pdf-layout"));
      assert.notExists(win?.document.getElementById("bilingualreader-pdf2zh-url"));
      assert.notExists(win?.document.getElementById("bilingualreader-pdf-troubleshooting"));
      assert.notExists(win?.document.getElementById("bilingualreader-export-original-appendix"));
      assert.notExists(win?.document.getElementById("bilingualreader-use-original-export"));
      assert.notExists(win?.document.getElementById("bilingualreader-save"));
      assert.equal(
        (win?.document.getElementById("bilingualreader-github-link") as HTMLAnchorElement | null)
          ?.href,
        "https://github.com/quillamio/bilingual-reader",
      );
      assert.equal(win?.document.getElementById("bilingualreader-github-link")?.textContent?.trim(),
        "项目与使用说明");
    } finally {
      (Zotero as any).PDFTranslate = previousPDFTranslate;
      win?.close();
    }
  });

  it("should reflow the printed clone without cutting off negative-offset English/Chinese", function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("export-layout-test");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    root.setAttribute("style", "width: 1300px; transform: translateX(-180px); position: relative;");
    const source = doc.createElement("p");
    source.dataset.refPath = "0";
    source.setAttribute("style", "position: relative; left: -120px; margin-left: -80px; width: 1220px; text-indent: -18px;");
    source.textContent = "The left part of this English paragraph must be visible.";
    const translation = doc.createElement("div");
    translation.className = "bilingual-reader-translation";
    translation.dataset.state = "done";
    translation.style.transform = "translateX(-100px)";
    translation.style.marginLeft = "-70px";
    translation.textContent = "中文段落开头必须完整显示。";
    const figure = doc.createElement("figure");
    const image = doc.createElement("img");
    image.setAttribute("style", "width: 500px; transform: translateX(-20px);");
    image.setAttribute("alt", "Figure artwork");
    figure.append(image);
    root.append(source, translation, figure);
    doc.body.append(root);

    const html = buildExportHTML(doc, "Bilingual export layout");
    assert.include(html, "The left part of this English paragraph must be visible.");
    assert.include(html, "中文段落开头必须完整显示。");
    assert.notInclude(html, "translateX(-180px)");
    assert.notInclude(html, "translateX(-100px)");
    assert.notInclude(html, "left: -120px");
    assert.notInclude(html, "margin-left: -80px");
    assert.include(html, "max-width: 100% !important");
    assert.include(html, "overflow-wrap: anywhere");
    // Artwork is not modified by the text normalization pass.
    assert.include(html, "translateX(-20px)");
    // The exported HTML is normalized, but the live reader remains untouched.
    assert.include(source.style.cssText, "left: -120px");
    assert.include(translation.style.cssText, "translateX(-100px)");
  });

  it("should allow long bilingual paragraphs to flow across PDF pages", function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("page-break-test");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.textContent = "Long paragraph. ".repeat(2500);
    const translated = doc.createElement("div");
    translated.className = "bilingual-reader-translation";
    translated.dataset.state = "done";
    translated.textContent = "很长的中文译文。".repeat(1500);
    root.append(paragraph, translated);
    doc.body.append(root);
    const html = buildExportHTML(doc, "Pagination regression");
    assert.include(html, "page-break-inside: auto !important");
    assert.include(html, "figure, table, pre {\n    break-inside: auto !important");
    assert.include(html, "tr { break-inside: avoid-page");
    assert.notInclude(html, "figure, table, pre {\n    break-inside: avoid-page");
  });

  it("prints a real PDF with all numbered lines and an embedded red-blue figure", async function () {
    this.timeout(120000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("print-regression");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    root.style.cssText = "height:100vh;max-height:100vh;overflow:hidden;contain:strict;";
    for (let i = 0; i < 144; i++) {
      const text = doc.createElement("p");
      text.textContent = "BRLINE" + String(i).padStart(4, "0") + " Original English text must remain visible.";
      if (i % 12 === 11) {
        text.style.cssText = "height:7px;max-height:7px;overflow:hidden;clip-path:inset(0 0 90% 0);";
      }
      root.append(text);
      if (i === 72) {
        const figure = doc.createElement("figure");
        const img = doc.createElement("img");
        img.setAttribute("src", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAYCAIAAAAzn+mLAAAAP0lEQVR4nO3OMRUAIAzEUIqGztWBepQgBglZbswXkJd6PSvhzI10dqQS5BBxiDhEHCIOEYeIQ8Qh4hBxiDhEPgIeAlIwVp1jAAAAAElFTkSuQmCC");
        img.setAttribute("loading", "eager");
        img.setAttribute("width", "240");
        img.setAttribute("height", "120");
        const caption = doc.createElement("figcaption");
        caption.textContent = "BRFIGURE visible red-blue fixture";
        figure.append(img, caption);
        root.append(figure);
      }
    }
    doc.body.append(root);
    const temp = Zotero.getTempDirectory();
    temp.append("br-actual-print-" + Date.now() + ".pdf");
    try {
      await printHTMLToPDF(buildExportHTML(doc, "Printed PDF regression"), temp);
      const parsed = await PDFDocument.load(await readPDFFile(temp), { updateMetadata: false });
      assert.isAtLeast(parsed.getPageCount(), 3);
      // In CI the independent Python renderer verifies text and ink on every page.
      // Locally the real-print smoke test still executes without a workspace path.
      const c = (globalThis as any).Components;
      const env = c.classes["@mozilla.org/process/environment;1"].getService(c.interfaces.nsIEnvironment);
      const fixtureDir = env.get("BR_PDF_REGRESSION_DIR");
      if (fixtureDir) {
        const target = (Zotero.File as any).pathToFile(fixtureDir);
        temp.copyTo(target, "legacy-reflow.pdf");
      }
    } finally {
      if (temp.exists()) temp.remove(false);
    }
  });

  it("exports real side-by-side PDF with continuation sheets", async function () {
    this.timeout(120000);
    const original = await PDFDocument.create();
    const source = original.addPage([595.28, 841.89]);
    const font = await original.embedFont(StandardFonts.Helvetica);
    source.drawText("BRORIGINAL", { x: 60, y: 760, font, size: 18 });
    source.drawRectangle({ x: 50, y: 100, width: 120, height: 100, color: rgb(0, 0, 1) });
    const second = original.addPage([842, 595]);
    second.setCropBox(25, 30, 780, 520);
    second.setRotation(degrees(90));
    second.drawText("BRROTATED", { x: 60, y: 400, font, size: 18 });
    second.drawRectangle({ x: 100, y: 100, width: 100, height: 100, color: rgb(1, 0, 0) });
    const temp = Zotero.getTempDirectory();
    temp.append("br-side-by-side-" + Date.now() + ".pdf");
    const output = Zotero.getTempDirectory();
    output.append("br-side-final-" + Date.now() + ".pdf");
    async function* transcripts() {
      for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
        const paragraphs = Array.from({ length: pageIndex === 0 ? 96 : 1 }, (_, i) => ({
          text: "BRRIGHT" + pageIndex + String(i).padStart(3, "0") + " 中文译文必须完整显示。",
        }));
        try {
          await printHTMLToPDF(buildTranslatedPageHTML({ pageIndex, paragraphs }), temp);
          yield {pageIndex, bytes: await readPDFFile(temp)};
        } finally { if (temp.exists()) temp.remove(false); }
      }
    }
    try {
      const bytes = await composeSideBySidePDF(await original.save(), transcripts(), 2);
      const paired = await PDFDocument.load(bytes);
      assert.isAbove(paired.getPageCount(), 2);
      assert.isAbove(paired.getPage(0).getWidth(), 1190);
      await writePDFFile(output, bytes);
      const c = (globalThis as any).Components;
      const env = c.classes["@mozilla.org/process/environment;1"].getService(c.interfaces.nsIEnvironment);
      const dir = env.get("BR_PDF_REGRESSION_DIR");
      if (dir) output.copyTo((Zotero.File as any).pathToFile(dir), "side-by-side.pdf");
    } finally {
      for (const file of [temp, output]) if (file.exists()) file.remove(false);
    }
  });

  it("should preserve existing data-url images in PDF export clones", async function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("image-export-test");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    const figure = doc.createElement("figure");
    const picture = doc.createElement("picture");
    const source = doc.createElement("source");
    source.srcset = "blob:broken-on-print";
    const img = doc.createElement("img");
    const dataURL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    img.src = dataURL;
    picture.append(source, img);
    figure.append(picture);
    root.append(figure);
    doc.body.append(root);
    const clone = root.cloneNode(true) as HTMLElement;
    const report = await freezePDFExportImages(root, clone);
    assert.equal(report.imageElements, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.preserved, 1);
    const output = buildExportHTML(doc, "Image export", clone);
    assert.include(output, dataURL);
    assert.notInclude(output, 'srcset="blob:broken-on-print"');
    assert.include(root.querySelector("source")?.srcset || "", "blob:broken-on-print");
  });

  it("should replace cloned Canvas with its original PNG pixels", async function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("canvas-export-test");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    const canvas = doc.createElement("canvas");
    canvas.width = 600;
    canvas.height = 300;
    canvas.setAttribute("aria-label", "Scientific figure");
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAAAA";
    Object.defineProperty(canvas, "toDataURL", { value: () => png });
    root.append(canvas);
    doc.body.append(root);
    const clone = root.cloneNode(true) as HTMLElement;
    const report = await freezePDFExportImages(root, clone);
    assert.equal(report.canvasElements, 1);
    assert.equal(report.embedded, 1);
    assert.equal(report.failed, 0);
    const exportedImage = clone.querySelector("img");
    assert.equal(exportedImage?.getAttribute("src"), png);
    assert.equal(exportedImage?.getAttribute("width"), "600");
    assert.equal(exportedImage?.getAttribute("height"), "300");
    assert.equal(exportedImage?.getAttribute("alt"), "Scientific figure");
    assert.exists(root.querySelector("canvas"));
    assert.notExists(root.querySelector("img"));
  });

  it("should parse PDF.js normal-view text without SDT reading-mode data", async function () {
    const stubPage = {
      view: [0, 0, 595, 842],
      getTextContent: async () => ({ items: [
        { str: "Figure 1. Original chart", transform: [10,0,0,10,30,700],
          width: 180, height: 10 },
        { str: "This is the original PDF.", transform: [10,0,0,10,30,650],
          width: 260, height: 10 },
      ] }),
      cleanup: () => undefined,
    };
    const fakePDF = { numPages: 1, getPage: async () => stubPage };
    const reader = { _iframeWindow: {
      PDFViewerApplication: { pdfDocument: fakePDF },
    } };
    const handle = getNormalPDFProxy(reader);
    assert.equal(handle?.pdf, fakePDF);
    const result = await parseNormalPDFWithPDFJS(handle!);
    assert.equal(result.source, "pdfjs");
    assert.equal(result.pages.length, 1);
    assert.equal(result.pages[0].width, 595);
    assert.equal(result.pages[0].height, 842);
    assert.equal(result.pages[0].blocks[0].type, "caption");
    assert.include(result.pages[0].blocks[1].text, "original PDF");
  });

  it("should prevent Docling external network access", function () {
    assert.equal(validateDoclingEndpoint("http://127.0.0.1:8786"),
      "http://127.0.0.1:8786");
    for (const invalid of [
      "https://127.0.0.1:8786",
      "http://evil.example.com:8786",
      "http://localhost:8786/parse",
    ]) {
      assert.throws(() => validateDoclingEndpoint(invalid), /Docling/u);
    }
  });

  it("renders only the three original toolbar controls by default", function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("toolbar-test");
    const reader = { type: "pdf", itemID: 2147483644 };
    const append = (...elements: HTMLElement[]) => doc.body.append(...elements);

    renderReaderToolbar({ reader, doc, append });
    renderReaderToolbar({ reader, doc, append });

    assert.equal(doc.querySelectorAll(".bilingual-reader-toolbar-button").length, 1);
    assert.equal(doc.querySelectorAll(".bilingual-reader-refresh-button").length, 1);
    assert.equal(doc.querySelectorAll(".bilingual-reader-export-button").length, 1);
    assert.notExists(doc.querySelector(".bilingual-reader-native-pdf-button"));
    assert.notExists(doc.querySelector(".bilingual-reader-native-reading-button"));
    assert.notExists(doc.querySelector(".bilingual-reader-side-by-side-button"));
    assert.equal(doc.querySelector(".bilingual-reader-toolbar-button")?.textContent, "🀄");
    assert.equal(doc.querySelector(".bilingual-reader-export-button")?.textContent, "🖨️");
    assert.notExists(doc.querySelector(".bilingual-reader-settings-button"));
    assert.notExists(doc.querySelector(".bilingual-reader-wordwise-button"));
  });

  it("automatically saves valid edits and restores them when preferences reopen", async function () {
    this.timeout(10000);
    const prefix = "extensions.zotero.bilingualreader.";
    const keys = ["engine", "skipLastPages", "ollama.model",
      "translateAllPages", "cacheMaxEntries"];
    const previous = keys.map((key) => Zotero.Prefs.get(prefix + key, true));

    async function openSettings() {
      const win = Zotero.Utilities.Internal.openPreferences("bilingual-reader-preferences")!;
      assert.exists(win);
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win.document.getElementById("bilingualreader-settings-root")?.dataset.initialized === "true") return win;
        await Zotero.Promise.delay(50);
      }
      throw new Error("Preferences did not load");
    }

    let win = await openSettings();
    try {
      const control = (name: string) => win.document.getElementById("bilingualreader-" + name) as HTMLInputElement;
      const edit = (name: string, value: string, event: string) => {
        const field = control(name);
        field.value = value;
        field.dispatchEvent(new win.Event(event));
      };

      edit("engine", "ollama", "change");
      assert.equal(Zotero.Prefs.get(prefix + "engine", true), "ollama");

      edit("skip-last-pages", "2", "input");
      edit("skip-last-pages", "", "input");
      assert.equal(Zotero.Prefs.get(prefix + "skipLastPages", true), 2);
      edit("skip-last-pages", "3", "input");
      assert.isNull(control("skip-last-pages").getAttribute("aria-invalid"));
      control("translate-all-pages").click();
      assert.isFalse(control("translate-non-references").checked);
      assert.isTrue(control("skip-last-pages").disabled);
      assert.equal(getTranslationPageCount(8), 8);
      assert.equal(Zotero.Prefs.get(prefix + "skipLastPages", true), 3);
      assert.isTrue(Zotero.Prefs.get(prefix + "translateAllPages", true));
      edit("cache-max-entries", "2500", "input");
      assert.equal(getCacheMaxEntries(), 1500);
      edit("cache-max-entries", "2500", "change");
      assert.equal(getCacheMaxEntries(), 2500);
      control("ollama-model").focus();
      edit("ollama-model", "autosave-test-model", "input");

      win.close();
      win = await openSettings();
      assert.equal(control("engine").value, "ollama");
      assert.equal(control("skip-last-pages").value, "3");
      assert.equal(control("ollama-model").value, "autosave-test-model");
      assert.isTrue(control("translate-all-pages").checked);
      assert.isFalse(control("translate-non-references").checked);
      assert.isTrue(control("skip-last-pages").disabled);
      assert.equal(control("cache-max-entries").value, "2500");
      control("translate-non-references").click();
      assert.isFalse(control("translate-all-pages").checked);
      assert.isFalse(control("skip-last-pages").disabled);
      assert.equal(getTranslationPageCount(8), 5);
    } finally {
      win.close();
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) Zotero.Prefs.clear(prefix + key, true);
        else Zotero.Prefs.set(prefix + key, previous[index], true);
      }
    }
  });

  it("saves and tests the cloud credentials without submitting a PDF", async function () {
    this.timeout(10000);
    const prefix = "extensions.zotero.bilingualreader.";
    const keys = ["belindoc.key", "native.cloud.paddleocr.key"];
    const originalRequest = Zotero.HTTP.request;
    const requests: { method: string; url: string; options: any }[] = [];
    const previous = keys.map(key => Zotero.Prefs.get(prefix + key, true));
    const win = Zotero.Utilities.Internal.openPreferences("bilingual-reader-preferences")!;
    const control = (id: string) => win.document.getElementById("bilingualreader-" + id) as HTMLInputElement;
    try {
      for (let i = 0; i < 100 && control("settings-root")?.dataset.initialized !== "true"; i++) {
        await Zotero.Promise.delay(50);
      }
      assert.equal(control("engine").value, "pdftranslate");
      Zotero.HTTP.request = (async (method: string, url: string, options: any) => {
        requests.push({ method, url, options });
        assert.isFalse(options.followRedirects);
        if (url.startsWith("https://belindoc.com/")) return {
          status: 200, response: options.headers["X-Api-Key"] === "ft_synthetic"
            ? { code: "200", data: { userId: 1, translateQuota: 0 } } : { code: "30306" },
        };
        assert.match(url, /^https:\/\/paddleocr\.aistudio-app\.com\/api\/v2\/ocr\/jobs\/[\da-f-]{36}$/u);
        const token = options.headers.Authorization;
        if (token === "Bearer synthetic-paddle") return { status: 404, response: { code: 11001 } };
        if (token === "Bearer generic-404") return { status: 404, response: { code: 404 } };
        return { status: 401, response: { code: 401 } };
      }) as typeof originalRequest;
      const waitFor = async (service: string, state: string) => {
        const status = control(service + "-status");
        for (let i = 0; i < 50 && status.dataset.state !== state; i++) await Zotero.Promise.delay(20);
        assert.equal(status.dataset.state, state, status.textContent || "");
        return status.textContent;
      };
      const cases = [
        ["belin", "belin-key", "ft_synthetic", "ft_invalid"],
        ["paddleocr", "cloud-paddleocr-key", "synthetic-paddle", "invalid-paddle"],
      ];
      for (const [i, [service, id, valid, invalid]] of cases.entries()) {
        const input = control(id);
        assert.equal(input.type, "password");
        assert.isAbove(input.getBoundingClientRect().height, 0);
        input.value = valid;
        input.dispatchEvent(new win.Event("input"));
        assert.equal(Zotero.Prefs.get(prefix + keys[i], true), previous[i]);
        control(service + "-test").click();
        assert.include(await waitFor(service, "success"), "点击保存");
        assert.equal(Zotero.Prefs.get(prefix + keys[i], true), previous[i]);
        control(service + "-save").click();
        assert.equal(Zotero.Prefs.get(prefix + keys[i], true), valid);
        input.value = invalid;
        input.dispatchEvent(new win.Event("input"));
        control(service + "-test").click();
        assert.include(await waitFor(service, "error"), service === "belin" ? "API Key 无效" : "未接受");
        assert.equal(Zotero.Prefs.get(prefix + keys[i], true), valid);
      }
      control("cloud-paddleocr-key").value = "generic-404";
      control("paddleocr-test").click();
      assert.include(await waitFor("paddleocr", "error"), "暂时无法确认");
      assert.equal(requests[0].method, "POST");
      assert.equal(requests[0].url, "https://belindoc.com/api/external/user/getMyWalletInfo");
      assert.equal(requests[0].options.body, "{}");
      assert.equal(requests[2].method, "GET");
      assert.isUndefined(requests[2].options.body);
      for (const id of [
        "export-layout", "export-provider", "localpdf-section", "stacked-help", "fallback-enabled",
        "fallback-order", "side-renderer", "native-backend", "diagnostic-report", "clear-cache",
        "belin-model", "belin-ocr", "cloud-paddleocr-model",
      ]) assert.isNull(control(id), id);
    } finally {
      win.close();
      Zotero.HTTP.request = originalRequest;
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) Zotero.Prefs.clear(prefix + key, true);
        else Zotero.Prefs.set(prefix + key, previous[index], true);
      }
    }
  });

  it("shows inline results for GLM", async function () {
    this.timeout(10000);
    const prefix = "extensions.zotero.bilingualreader.";
    const keys = ["engine", "services.glm47flash.secret", "services.glm47flash.revision"];
    const previous = keys.map((key) => Zotero.Prefs.get(prefix + key, true));
    const originalRequest = Zotero.HTTP.request;
    const requests: Array<{method: string; url: string; options: any}> = [];
    const win = Zotero.Utilities.Internal.openPreferences("bilingual-reader-preferences")!;
    const control = (id: string) => win.document.getElementById("bilingualreader-" + id) as HTMLElement;
    const edit = (id: string, value: string, event: string) => {
      const field = control(id) as HTMLInputElement;
      field.value = value;
      field.dispatchEvent(new win.Event(event));
    };
    const waitFor = async (status: HTMLElement, state: string) => {
      for (let i = 0; i < 80 && status.dataset.state !== state; i++) await Zotero.Promise.delay(25);
      assert.equal(status.dataset.state, state, status.textContent || "");
    };
    try {
      for (let i = 0; i < 100 && control("settings-root")?.dataset.initialized !== "true"; i++) {
        await Zotero.Promise.delay(50);
      }
      Zotero.HTTP.request = (async (method: string, url: string, options: any) => {
        requests.push({ method, url, options });
        if (url.startsWith("https://open.bigmodel.cn/")) {
          return { status: 200, response: { choices: [{ message: { content: "患者接受了治疗。" } }] } };
        }
        assert.fail("Unexpected GLM test endpoint");
      }) as typeof originalRequest;

      const engine = control("engine") as HTMLSelectElement;
      for (const id of ["cnki", "iciba", "mymemory"]) {
        assert.notInclude(Array.from(engine.options).find((option) => option.value === id)?.textContent, "不推荐");
      }
      const apiGroup = [...engine.querySelectorAll("optgroup")].find(group => group.label.startsWith("需 API Key"));
      assert.exists(apiGroup);
      assert.notInclude(apiGroup?.textContent, "不推荐");
      assert.include(control("github-link").closest("groupbox")?.textContent, "欢迎STAR⭐️");
      assert.include(control("dictionary-note").textContent, "Cambridge Dictionary");
      assert.notInclude(control("dictionary-note").textContent, "不推荐");
      edit("engine", "glm47flash", "change");
      assert.equal(control("service-fields").children.length, 1);
      edit("service-field-secret", "synthetic-glm", "input");
      control("test-service").click();
      const status = control("engine-status");
      await waitFor(status, "success");
      assert.equal(engine.nextElementSibling, status);
      assert.include(status.textContent, "连接成功");
      assert.equal(status.style.backgroundColor, "rgb(220, 252, 231)");
      assert.equal(requests[0].options.headers.Authorization, "Bearer synthetic-glm");
      assert.equal(JSON.parse(requests[0].options.body).model, "glm-4.7-flash");

    } catch (error: any) {
      assert.fail(`${String(error)}
${error?.stack || ""}`);
    } finally {
      win.close();
      Zotero.HTTP.request = originalRequest;
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) Zotero.Prefs.clear(prefix + key, true);
        else Zotero.Prefs.set(prefix + key, previous[index], true);
      }
    }
  });

  it("automatically falls back for free translation and ignores retired preferences", function () {
    const keys = [
      "extensions.zotero.bilingualreader.fallback.enabled",
      "extensions.zotero.bilingualreader.fallback.order",
      "extensions.zotero.ZoteroPDFTranslate.translateSource",
    ];
    const original = Zotero.Prefs.get;
    const values = new Map<string, string | boolean>([
      [keys[0], false], [keys[1], "cnki"], [keys[2], "google"],
    ]);
    try {
      Zotero.Prefs.get = ((name: string, global?: boolean) =>
        values.get(name) ?? original.call(Zotero.Prefs, name, global)) as typeof original;
      assert.deepEqual(getRouteEngines("google"),
        ["google", "bing", "tencenttransmart", "youdao", "huoshanweb", "mymemory"]);
      assert.deepEqual(getRouteEngines("pdftranslate"),
        ["pdftranslate", "bing", "google", "tencenttransmart", "youdao", "huoshanweb", "mymemory"]);
      assert.deepEqual(getRouteEngines("bing").slice(0, 2), ["bing", "google"]);
      assert.deepEqual(getRouteEngines("ollama"), ["ollama"]);
      for (const service of ["glm47flash", "custom-local", ""]) {
        values.set(keys[2], service);
        assert.deepEqual(getRouteEngines("pdftranslate"), ["pdftranslate"]);
      }
    } finally {
      Zotero.Prefs.get = original;
    }
  });

  it("rotates free providers without double-counting Google or touching paid services", function () {
    const original = Zotero.Prefs.get;
    let rotation: boolean | undefined = false;
    let selected = "google";
    try {
      Zotero.Prefs.get = ((name: string, global?: boolean) => {
        if (name === "extensions.zotero.bilingualreader.freeRotation") return rotation;
        if (name === "extensions.zotero.ZoteroPDFTranslate.translateSource") return selected;
        return original.call(Zotero.Prefs, name, global);
      }) as typeof original;
      assert.isUndefined(createTranslationRotation("pdftranslate"));
      rotation = undefined;
      const choose = createTranslationRotation("pdftranslate")!;
      const freeIDs = SERVICE_CATALOG.filter(service => service.group === "free").map(service => service.id);
      const expected = freeIDs.map(id => id === "google" ? "pdftranslate" : id);
      const count = freeIDs.length - 1;
      const firstRound = Array.from({ length: count }, choose);
      const secondRound = Array.from({ length: count }, choose);
      assert.equal(firstRound[0], "pdftranslate");
      assert.equal(secondRound[0], "googleapi");
      assert.notInclude(firstRound, "googleapi");
      assert.notInclude(secondRound, "pdftranslate");
      assert.sameMembers([...new Set([...firstRound, ...secondRound])], expected);
      assert.isUndefined(createTranslationRotation("ollama"));
      selected = "glm47flash";
      assert.isUndefined(createTranslationRotation("pdftranslate"));
    } finally {
      Zotero.Prefs.get = original;
    }
  });

  it("uses Translate for Zotero by default and retains saved engine values on legacy migration", function () {
    const key = "extensions.zotero.bilingualreader.engine";
    const legacy = "extensions.zotero." + key;
    const branch = Zotero.Prefs.rootBranch;
    const previous = [key, legacy].map((name) =>
      branch.prefHasUserValue(name) ? branch.getStringPref(name) : undefined);
    try {
      Zotero.Prefs.clear(key, true);
      assert.equal(getEngine(), "pdftranslate");
      for (const engine of ["google", "ollama", "pdftranslate"]) {
        Zotero.Prefs.set(key, engine, true);
        migrateLegacyPreferences();
        assert.equal(getEngine(), engine);
      }
      Zotero.Prefs.clear(key, true);
      Zotero.Prefs.set(legacy, "ollama", true);
      migrateLegacyPreferences();
      assert.equal(getEngine(), "ollama");
      assert.isFalse(branch.prefHasUserValue(legacy));
      Zotero.Prefs.set(key, "unknown-provider", true);
      assert.equal(getEngine(), "pdftranslate");
    } finally {
      for (const [index, name] of [key, legacy].entries()) {
        if (previous[index] === undefined) Zotero.Prefs.clear(name, true);
        else Zotero.Prefs.set(name, previous[index], true);
      }
    }
  });

  it("should translate through the default Translate for Zotero without overriding its service", async function () {
    this.timeout(10000);
    const prefKey = "extensions.zotero.bilingualreader.engine";
    const obsoleteServicePref = "extensions.zotero.bilingualreader.pdftranslate.service";
    const previousEngine = Zotero.Prefs.get(prefKey, true);
    const previousObsoleteService = Zotero.Prefs.get(obsoleteServicePref, true);
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    let shownError = "";
    let requestedOptions: Record<string, any> | undefined;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("reader-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    const stamp = String(Date.now());
    paragraph.textContent = `A synthetic paragraph for translation ${stamp}.`;
    const expectedTranslation = "集成测试译文 " + stamp + "。";
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483647,
      _iframeWindow: {
        alert(message: string) {
          shownError = message;
        },
      },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.clear(prefKey, true);
      assert.equal(getEngine(), "pdftranslate");
      // A service saved by an older Bilingual Reader must no longer override
      // Translate for Zotero's current default.
      Zotero.Prefs.set(obsoleteServicePref, "legacy-service", true);
      (Zotero as any).PDFTranslate = {
        api: {
          translate: async (_text: string, options: Record<string, any>) => {
            requestedOptions = options;
            return {
              status: "success",
              result: expectedTranslation,
              service: "integration-test",
            };
          },
        },
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".bilingual-reader-translation");
      assert.equal(shownError, "");
      assert.equal(translated?.textContent, expectedTranslation);
      assert.equal(translated?.getAttribute("data-state"), "done");
      assert.notProperty(requestedOptions, "service");
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero as any).PDFTranslate = previousPDFTranslate;
      if (previousEngine === undefined) {
        Zotero.Prefs.clear(prefKey, true);
      } else {
        Zotero.Prefs.set(prefKey, previousEngine, true);
      }
      if (previousObsoleteService === undefined) {
        Zotero.Prefs.clear(obsoleteServicePref, true);
      } else {
        Zotero.Prefs.set(obsoleteServicePref, previousObsoleteService, true);
      }
    }
  });

  for (const preserveBoundaries of [true, false]) {
    it(preserveBoundaries
      ? "translates eight reading paragraphs in three requests through Translate for Zotero"
      : "uses individual requests when Translate for Zotero drops batch markers", async function () {
      this.timeout(18000);
      const enginePref = "extensions.zotero.bilingualreader.engine";
      const selectedPref = "extensions.zotero.ZoteroPDFTranslate.translateSource";
      const batchPref = "extensions.zotero.bilingualreader.maxBatchParagraphs";
      const rotationPref = "extensions.zotero.bilingualreader.freeRotation";
      const keys = [enginePref, selectedPref, batchPref, rotationPref];
      const previous = keys.map(key => Zotero.Prefs.get(key, true));
      const previousPDFTranslate = (Zotero as any).PDFTranslate;
      const requests: string[] = [];
      const sources = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"]
        .map(word => `An original ${word} passage for translation ${preserveBoundaries ? "rapid" : "fallback"}.`);
      const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("batched-reading");
      const root = doc.createElement("div");
      root.id = "sdt-content";
      [...sources, sources[0]].forEach((text, index) => {
        const paragraph = doc.createElement("p");
        paragraph.dataset.refPath = String(index);
        paragraph.textContent = text;
        root.append(paragraph);
      });
      doc.body.append(root);
      const reader = {
        itemID: 2147483644,
        _iframeWindow: { alert: () => undefined },
        _internalReader: { _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) } },
      };
      const translations = ["首段译文。", "第二段译文。", "第三段译文。", "第四段译文。", "第五段译文。", "第六段译文。", "末段译文。"];
      try {
        clearTranslationCache();
        Zotero.Prefs.set(enginePref, "pdftranslate", true);
        Zotero.Prefs.set(selectedPref, "bing", true);
        Zotero.Prefs.set(batchPref, 4, true);
        Zotero.Prefs.set(rotationPref, false, true);
        (Zotero as any).PDFTranslate = {
          api: { translate: async (text: string) => {
            requests.push(text);
            const markerBatch = text.includes("[[BRSEG_");
            const result = markerBatch && !preserveBoundaries ? "标记被丢弃。"
              : sources.reduce((value, source, index) => value.replace(source, translations[index]), text);
            return { status: "success", result, service: "bing" };
          } },
        };
        await toggleBilingualReading(reader);
        const completed = [...doc.querySelectorAll('.bilingual-reader-translation[data-state="done"]')];
        assert.deepEqual(completed.map(element => element.textContent), [...translations, translations[0]]);
        assert.equal(requests[0], sources[0], "First visible paragraph has its own request");
        assert.lengthOf(requests, preserveBoundaries ? 3 : 8);
        assert.lengthOf(requests.filter(text => text.includes("[[BRSEG_")), preserveBoundaries ? 2 : 1);
      } finally {
        await toggleBilingualReading(reader);
        (Zotero as any).PDFTranslate = previousPDFTranslate;
        keys.forEach((key, index) => {
          if (previous[index] === undefined) Zotero.Prefs.clear(key, true);
          else Zotero.Prefs.set(key, previous[index], true);
        });
      }
    });
  }

  it("retries a failed reading paragraph with a PDF citation without retranslating completed text", async function () {
    this.timeout(12000);
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const servicePref = "extensions.zotero.ZoteroPDFTranslate.translateSource";
    const keys = [enginePref, servicePref];
    const previous = keys.map(key => Zotero.Prefs.get(key, true));
    const original = (Zotero as any).PDFTranslate;
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("citation-retry");
    const root = doc.createElement("div");
    root.id = "sdt-content";
    const sources = ["A stable reading paragraph for the citation test.",
      "SMCHD1 expression is found in humans9–12. Studying maternal smchd1 in zebraﬁsh is dif`fi`cult."];
    sources.forEach((source, index) => {
      const p = doc.createElement("p");
      p.dataset.refPath = String(index);
      p.textContent = source;
      root.append(p);
    });
    doc.body.append(root);
    const reader = { itemID: 2147483556, _iframeWindow: { alert: () => undefined },
      _internalReader: { _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) } } };
    const requests: string[] = [];
    let repaired = false;
    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "pdftranslate", true);
      Zotero.Prefs.set(servicePref, "glm47flash", true);
      (Zotero as any).PDFTranslate = { api: { translate: async (text: string) => {
        requests.push(text);
        return { status: "success", service: "glm47flash", result: text === sources[0]
          ? "这是一段测试译文。" : repaired
            ? "在人类（9-12）中发现 SMCHD1 的表达。在斑马鱼中研究母源 smchd1 有困难。"
            : "译文缺少引文。" };
      } } };
      await toggleBilingualReading(reader);
      assert.equal(root.querySelectorAll('[data-state="done"]').length, 1);
      assert.equal(root.querySelectorAll('[data-state="error"]').length, 1);
      repaired = true;
      requests.length = 0;
      const retryButton = root.querySelector<HTMLButtonElement>('[data-state="error"] button');
      assert.exists(retryButton);
      retryButton?.click();
      for (let i = 0; i < 75 && root.querySelectorAll('[data-state="done"]').length < 2; i++) {
        await Zotero.Promise.delay(50);
      }
      assert.equal(root.querySelectorAll('[data-state="done"]').length, 2);
      assert.lengthOf(requests, 1);
      assert.include(requests[0], "humans 9–12");
      assert.include(requests[0], "zebrafish is difficult");
      await refreshBilingualReading(reader);
      assert.equal(root.querySelectorAll('[data-state="done"]').length, 2);
      assert.lengthOf(requests, 1);

    } finally {
      await toggleBilingualReading(reader);
      (Zotero as any).PDFTranslate = original;
      keys.forEach((key, index) => {
        if (previous[index] === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, previous[index], true);
      });
    }
  });

  it("prioritizes the new viewport without cancelling the in-flight paragraph", async function () {
    this.timeout(12000);
    const win = Zotero.getMainWindow();
    const frame = win.document.createElementNS("http://www.w3.org/1999/xhtml", "iframe") as HTMLIFrameElement;
    win.document.documentElement!.append(frame);
    const doc = frame.contentDocument!;
    const view = frame.contentWindow!;
    const root = doc.createElement("div");
    root.id = "sdt-content";
    doc.body.append(root);
    const selected = ["Initial", "Nearby", "Distant"].map(label => label + " reading paragraph for viewport priority.");
    let visible = 0;
    selected.forEach((text, index) => {
      const element = doc.createElement("p");
      element.dataset.refPath = String(index);
      element.textContent = text;
      element.getBoundingClientRect = () => {
        const top = index === visible ? 0 : (index + 2) * (view.innerHeight + 30);
        return { top, bottom: top + 15 } as DOMRect;
      };
      root.append(element);
    });
    const reader = { itemID: 2147483512, _iframeWindow: { alert: () => undefined },
      _internalReader: { _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) } } };
    const prefs = new Map(Object.entries({
      "extensions.zotero.bilingualreader.engine": "pdftranslate",
      "extensions.zotero.ZoteroPDFTranslate.translateSource": "glm47flash",
      "extensions.zotero.bilingualreader.maxConcurrent": 1,
    }).map(([key, value]) => [key, { value, previous: Zotero.Prefs.get(key, true) }]));
    const previous = (Zotero as any).PDFTranslate;
    const calls: string[] = [];
    let release: (() => void) | undefined;
    let job: Promise<void> | undefined;
    try {
      for (const [key, { value }] of prefs) Zotero.Prefs.set(key, value, true);
      (Zotero as any).PDFTranslate = { api: { translate: async (text: string) => {
        calls.push(text);
        if (calls.length === 1) await new Promise<void>(resolve => { release = resolve; });
        return { status: "success", service: "glm47flash", result: "测试译文。" };
      } } };
      job = toggleBilingualReading(reader);
      for (let i = 0; i < 100 && !release; i++) await Zotero.Promise.delay(25);
      assert.deepEqual(calls, [selected[0]]);
      visible = 2;
      view.dispatchEvent(new (view as any).Event("scroll"));
      release?.();
      await job;
      assert.deepEqual(calls, [selected[0], selected[2], selected[1]]);
      assert.equal(root.querySelectorAll('[data-state="done"]').length, 3);
    } finally {
      release?.();
      await job;
      await toggleBilingualReading(reader);
      frame.remove();
      (Zotero as any).PDFTranslate = previous;
      for (const [key, { previous }] of prefs) {
        if (previous === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, previous, true);
      }
    }
  });

  it("reuses validated chunks after a different chunk fails", async function () {
    const key = "chunk-cache-regression";
    const pref = "extensions.zotero.bilingualreader.maxCharsPerRequest";
    const previous = Zotero.Prefs.get(pref, true);
    const originals = ["Intervention", "Adherence", "Assessment"].map(word =>
      (word + " improved the reliability of the measurements in the clinical evaluation. ").repeat(6).trim());
    const text = originals.join(" ");
    const completed = new Set<string>();
    try {
      clearTranslationCache();
      Zotero.Prefs.set(pref, 500, true);
      let fail = true;
      const request = async (chunk: string, index: number, total: number) => {
        assert.isAbove(total, 1);
        if (fail && index === 1) throw new Error("故意失败");
        assert.isFalse(completed.has(chunk), "A validated chunk should be read from its cache");
        completed.add(chunk);
        return { text: "科研译文。" + ["甲", "乙", "丙", "丁", "戊"][index], engineTag: "builtin:bing:en:zh-CN" };
      };
      let failed = false;
      try { await translateTextLimited(text, request, "bing", key, true); }
      catch (error) { failed = (error as Error).message === "故意失败"; }
      assert.isTrue(failed);
      assert.isAbove(completed.size, 0);
      fail = false;
      const recovered = await translateTextLimited(text, request, "bing", key, true);
      assert.match(recovered.text, /甲.*乙/u);
    } finally {
      clearTranslationCache();
      if (previous === undefined) Zotero.Prefs.clear(pref, true);
      else Zotero.Prefs.set(pref, previous, true);
    }
  });

  it("changes styles in both open readers without making a translation request", async function () {
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const servicePref = "extensions.zotero.ZoteroPDFTranslate.translateSource";
    const keys = [enginePref, servicePref];
    const prefs = keys.map(key => Zotero.Prefs.get(key, true));
    const appearance = getTranslationAppearance();
    const original = (Zotero as any).PDFTranslate;
    const readers = ["first", "second"].map((label, index) => {
      const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(label);
      const root = doc.createElement("div");
      root.id = "sdt-content";
      const p = doc.createElement("p");
      p.dataset.refPath = "0";
      p.textContent = "An original " + label + " reader example.";
      root.append(p);
      doc.body.append(root);
      return {
        itemID: 2147483530 + index, _iframeWindow: { alert: () => undefined },
        _internalReader: { _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) } },
      };
    });
    let requests = 0;
    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "pdftranslate", true);
      Zotero.Prefs.set(servicePref, "glm47flash", true);
      (Zotero as any).PDFTranslate = { api: { translate: async () => {
        requests++;
        return { status: "success", service: "glm47flash", result: "测试译文。" };
      } } };
      await Promise.all(readers.map(reader => toggleBilingualReading(reader)));
      const docs = readers.map(reader => reader._internalReader._primarySDTView._iframeDocument);
      const originalBlocks = docs.map(doc => doc.querySelector('.bilingual-reader-translation[data-state="done"]'));
      assert.isTrue(originalBlocks.every(Boolean));
      setTranslationAppearance({ preset: "wavy", size: 125 });
      docs.forEach((doc, index) => {
        assert.equal(doc.querySelector(".bilingual-reader-translation"), originalBlocks[index]);
        assert.include([...doc.querySelectorAll("style")].map(style => style.textContent).join(""), "underline wavy");
      });
      assert.equal(requests, 2);
    } finally {
      setTranslationAppearance(appearance);
      await Promise.all(readers.map(reader => toggleBilingualReading(reader)));
      (Zotero as any).PDFTranslate = original;
      keys.forEach((key, index) => {
        if (prefs[index] === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, prefs[index], true);
      });
    }
  });

  it("retains the available Bing batch rows and rejects ambiguous response lengths", async function () {
    const previous = Zotero.HTTP.request;
    const bodies: string[][] = [];
    const control = { deadline: Date.now() + 5000, cancellation: new CancellationToken() };
    const rows = [{ translations: [{ text: "正常译文。" }] }, {}];
    try {
      (Zotero.HTTP as any).request = async (_method: string, _url: string, options: any) => {
        bodies.push(JSON.parse(options.body));
        return { status: 200, response: rows };
      };
      assert.deepEqual(await translateBingBatch(["First", "Second"], control), ["正常译文。", undefined]);
      assert.deepEqual(bodies, [["First", "Second"]]);
      let ambiguous = false;
      try { await translateBingBatch(["First", "Second", "Third"], control); }
      catch (error) { ambiguous = (error as Error).message.includes("无法对应原段落"); }
      assert.isTrue(ambiguous);
    } finally {
      Zotero.HTTP.request = previous;
    }
  });

  it("should parse built-in translation responses without accepting empty results", function () {
    assert.equal(parseGoogleTranslation([[["译文一", "first"], ["译文二", "second"]]]), "译文一译文二");
    assert.equal(
      parseBingTranslation([{ translations: [{ text: "必应译文" }] }]),
      "必应译文",
    );
    assert.throws(() => parseGoogleTranslation({ error: "changed" }), /Google/u);
    assert.throws(() => parseBingTranslation([]), /Bing/u);
  });

  it("should translate directly via Google without Translate for Zotero", async function () {
    this.timeout(10000);
    const prefKey = "extensions.zotero.bilingualreader.engine";
    const previousEngine = Zotero.Prefs.get(prefKey, true);
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    const previousRequest = Zotero.HTTP.request;
    let requestURL = "";
    let shownError = "";

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("google-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    const stamp = String(Date.now());
    paragraph.textContent = `A synthetic Google paragraph ${stamp}.`;
    const expectedTranslation = "内置 Google 翻译成功 " + stamp + "。";
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483632,
      _iframeWindow: { alert: (message: string) => { shownError = message; } },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(prefKey, "google", true);
      (Zotero as any).PDFTranslate = undefined;
      (Zotero.HTTP as any).request = async (method: string, url: string) => {
        assert.equal(method, "GET");
        requestURL = url;
        return {
          status: 200,
          response: [[[expectedTranslation, "source text"]]],
        };
      };

      await toggleBilingualReading(reader);
      assert.include(requestURL, "https://translate.google.com/translate_a/single?");
      assert.include(requestURL, "client=gtx");
      assert.include(requestURL, "tl=zh-CN");
      assert.equal(shownError, "");
      assert.equal(
        doc.querySelector(".bilingual-reader-translation")?.textContent,
        expectedTranslation,
      );
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      (Zotero as any).PDFTranslate = previousPDFTranslate;
      if (previousEngine === undefined) Zotero.Prefs.clear(prefKey, true);
      else Zotero.Prefs.set(prefKey, previousEngine, true);
    }
  });

  it("uses Bing when the selected Google engine returns an unusable translation", async function () {
    this.timeout(10000);
    const original = Zotero.HTTP.request;
    const hosts: string[] = [];
    try {
      Zotero.HTTP.request = (async (_method: string, url: string) => {
        const host = new URL(url).hostname;
        hosts.push(host);
        if (host === "translate.google.com") return { status: 200, response: [] };
        if (host === "edge.microsoft.com") {
          return { status: 200, response: [{ translations: [{ text: "这是一句备用译文。" }] }] };
        }
        assert.fail("Unexpected fallback service");
      }) as typeof original;
      const translated = await translateTextRouted("This is a fallback sentence.", 0, "google", undefined, true);
      assert.equal(translated.text, "这是一句备用译文。");
      assert.deepEqual(hosts, ["translate.google.com", "edge.microsoft.com"]);
    } finally {
      Zotero.HTTP.request = original;
    }
  });

  it("recovers a scientific value on Translate for Zotero before calling backup services", async function () {
    this.timeout(10000);
    const originalPlugin = (Zotero as any).PDFTranslate;
    const originalRequest = Zotero.HTTP.request;
    const calls: string[] = [];
    try {
      let fallbackRequests = 0;
      Zotero.HTTP.request = (async () => {
        fallbackRequests++;
        return { status: 200, response: [{ translations: [{ text: "备用测试译文。" }] }] };
      }) as unknown as typeof originalRequest;
      (Zotero as any).PDFTranslate = { api: { translate: async (text: string) => {
        calls.push(text);
        return { status: "success", service: "google", result: text.includes("BRSCI")
          ? "两组的结果不同（[[ BRSCI_0000 ]]）。" : "两组的结果不同。" };
      } } };
      const response = await translateTextRouted("The groups differ (p = 0.004).", 0, "pdftranslate");
      assert.include(response.text, "p = 0.004");
      assert.lengthOf(calls, 2);
      assert.equal(fallbackRequests, 0);
    } finally {
      (Zotero as any).PDFTranslate = originalPlugin;
      Zotero.HTTP.request = originalRequest;
    }
  });

  it("treats DeepL's response-text update banner as a service error", async function () {
    const original = Zotero.HTTP.request;
    try {
      Zotero.HTTP.request = (async () => ({
        status: 200,
        response: { result: { texts: [{ text: "您正在使用旧版本的 DeepL。 如需继续使用该应用程序，请更新至最新版本。" }] } },
      })) as unknown as typeof original;
      let failure: unknown;
      try { await translateNativeParagraph("A regular English sentence.", "deeplx"); }
      catch (error) { failure = error; }
      assert.equal((failure as Error)?.message, "翻译服务要求更新客户端。");
    } finally {
      Zotero.HTTP.request = original;
    }
  });

  it("should isolate per-provider credentials and detect missing API keys", async function () {
    const id = "customgpt3";
    const otherId = "customgpt2";
    const keyPref = "extensions.zotero.bilingualreader.services." + id + ".secret";
    const versionPref = "extensions.zotero.bilingualreader.services." + id + ".revision";
    const oldKey = Zotero.Prefs.get(keyPref, true);
    const oldVersion = Zotero.Prefs.get(versionPref, true);
    try {
      const previousOther = getServiceSetting(otherId, "secret");
      updateServiceSettings(id, { secret: "mock-credential-for-test" });
      assert.equal(getServiceSetting(id, "secret"), "mock-credential-for-test");
      assert.equal(getServiceSetting(otherId, "secret"), previousOther);
      assert.isAbove(Number(Zotero.Prefs.get(versionPref, true)), Number(oldVersion || 0));
    } finally {
      if (oldKey === undefined) Zotero.Prefs.clear(keyPref, true);
      else Zotero.Prefs.set(keyPref, oldKey, true);
      if (oldVersion === undefined) Zotero.Prefs.clear(versionPref, true);
      else Zotero.Prefs.set(versionPref, oldVersion, true);
    }
  });

  it("should call Youdao without another translation plugin", async function () {
    const priorRequest = Zotero.HTTP.request;
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    let url = "";
    let requestBody = "";
    try {
      (Zotero as any).PDFTranslate = undefined;
      (Zotero.HTTP as any).request = async (method: string, endpoint: string, options: any) => {
        assert.equal(method, "POST");
        url = endpoint;
        requestBody = options.body;
        return { status: 200, response: { errorCode: "0", translation: ["测试译文。"] } };
      };
      const translated = await translateNativeParagraph("The patient was treated.", "youdao");
      assert.equal(translated, "测试译文。");
      assert.equal(url, "https://aidemo.youdao.com/trans");
      assert.include(requestBody, "from=en");
      assert.include(requestBody, "to=zh-CHS");
    } finally {
      (Zotero.HTTP as any).request = priorRequest;
      (Zotero as any).PDFTranslate = previousPDFTranslate;
    }
  });

  it("should parse an independently configured OpenAI-compatible provider", async function () {
    const id = "customgpt1";
    const names = ["secret", "endpoint", "model", "revision"];
    const oldPrefs = names.map((name) =>
      Zotero.Prefs.get("extensions.zotero.bilingualreader.services." + id + "." + name, true),
    );
    const priorRequest = Zotero.HTTP.request;
    let authorization = "";
    let requestedModel = "";
    try {
      updateServiceSettings(id, {
        secret: "mock-secret-not-real",
        endpoint: "https://example.invalid/v1/chat/completions",
        model: "mock-model",
      });
      (Zotero.HTTP as any).request = async (method: string, url: string, options: any) => {
        assert.equal(method, "POST");
        assert.equal(url, "https://example.invalid/v1/chat/completions");
        authorization = options.headers.Authorization;
        requestedModel = JSON.parse(options.body).model;
        return {
          status: 200,
          response: { choices: [{ message: { content: "模拟翻译成功" } }] },
        };
      };
      assert.equal(await translateNativeParagraph("A sample.", id), "模拟翻译成功");
      assert.equal(authorization, "Bearer mock-secret-not-real");
      assert.equal(requestedModel, "mock-model");
    } finally {
      (Zotero.HTTP as any).request = priorRequest;
      names.forEach((name, index) => {
        const pref = "extensions.zotero.bilingualreader.services." + id + "." + name;
        if (oldPrefs[index] === undefined) Zotero.Prefs.clear(pref, true);
        else Zotero.Prefs.set(pref, oldPrefs[index], true);
      });
    }
  });

  for (const [id, endpoint] of [
    ["siliconflow", "https://api.siliconflow.cn/v1/chat/completions"],
    ["openrouter", "https://openrouter.ai/api/v1/chat/completions"],
    ["googlecloud", "https://translation.googleapis.com/language/translate/v2"],
  ]) {
    it("uses fixed official endpoint and independent credential for " + id, async function () {
      const names = ["secret", "model", "revision"];
      const prefix = "extensions.zotero.bilingualreader.services." + id + ".";
      const old = names.map(name => Zotero.Prefs.get(prefix + name, true));
      const request = Zotero.HTTP.request;
      try {
        updateServiceSettings(id, { secret: "mock-only", model: "mock-model" });
        (Zotero.HTTP as any).request = async (method: string, url: string, options: any) => {
          assert.equal(method, "POST"); assert.equal(url, endpoint);
          const body = JSON.parse(options.body);
          if (id === "googlecloud") {
            assert.equal(options.headers["X-Goog-Api-Key"], "mock-only");
            assert.equal(body.q, "Sample text"); assert.equal(body.target, "zh-CN");
            return { status: 200, response: { data: { translations: [{ translatedText: "测试译文" }] } } };
          }
          assert.equal(options.headers.Authorization, "Bearer mock-only");
          assert.equal(body.model, "mock-model");
          assert.equal(body.messages[1].content, "Sample text");
          return { status: 200, response: { choices: [{ message: { content: "测试译文" } }] } };
        };
        assert.equal(await translateNativeParagraph("Sample text", id), "测试译文");
      } finally {
        (Zotero.HTTP as any).request = request;
        names.forEach((name, index) => {
          if (old[index] === undefined) Zotero.Prefs.clear(prefix + name, true);
          else Zotero.Prefs.set(prefix + name, old[index], true);
        });
      }
    });
  }

  it("should render independent per-service input fields on selection", async function () {
    this.timeout(10000);
    const prefix = "extensions.zotero.bilingualreader.";
    const keys = ["engine", "services.gemini.secret", "services.gemini.revision"];
    const previous = keys.map((key) => Zotero.Prefs.get(prefix + key, true));
    const win = Zotero.Utilities.Internal.openPreferences("bilingual-reader-preferences");
    assert.exists(win);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("bilingualreader-engine")) break;
        await Zotero.Promise.delay(50);
      }
      const selector = win!.document.getElementById("bilingualreader-engine") as HTMLSelectElement;
      selector.value = "gemini";
      selector.dispatchEvent(new win!.Event("change"));
      const secret = win!.document.getElementById(
        "bilingualreader-service-field-secret",
      ) as HTMLInputElement;
      const endpoint = win!.document.getElementById(
        "bilingualreader-service-field-endpoint",
      ) as HTMLInputElement;
      assert.equal(secret.type, "password");
      secret.value = "synthetic-test-key";
      secret.dispatchEvent(new win!.Event("input"));
      assert.equal(getServiceSetting("gemini", "secret"), "synthetic-test-key");
      assert.include(endpoint.value, "generativelanguage.googleapis.com");
      selector.value = "libretranslate";
      selector.dispatchEvent(new win!.Event("change"));
      assert.equal(
        (win!.document.getElementById(
          "bilingualreader-service-field-endpoint",
        ) as HTMLInputElement).value,
        "http://127.0.0.1:5000",
      );
      selector.value = "gemini";
      selector.dispatchEvent(new win!.Event("change"));
      const restored = win!.document.getElementById("bilingualreader-service-field-secret") as HTMLInputElement;
      assert.equal(restored.value, "synthetic-test-key");
      restored.value = "";
      restored.dispatchEvent(new win!.Event("input"));
      assert.equal(getServiceSetting("gemini", "secret"), "");
      selector.value = "youdao";
      selector.dispatchEvent(new win!.Event("change"));
      assert.equal(
        win!.document.getElementById("bilingualreader-service-fields")?.children.length,
        0,
      );
    } finally {
      win?.close();
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) Zotero.Prefs.clear(prefix + key, true);
        else Zotero.Prefs.set(prefix + key, previous[index], true);
      }
    }
  });

  it("should perform CNKI encryption and token exchange without PDFTranslate", async function () {
    this.timeout(10000);
    const previousRequest = Zotero.HTTP.request;
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    const requests: string[] = [];
    try {
      (Zotero as any).PDFTranslate = undefined;
      (Zotero.HTTP as any).request = async (method: string, url: string, options: any) => {
        requests.push(url);
        if (url.includes("/getToken")) {
          assert.equal(method, "GET");
          return { status: 200, response: { code: 200, data: "mock-cnki-token" } };
        }
        assert.equal(options.headers.Token, "mock-cnki-token");
        const requestBody = JSON.parse(options.body);
        assert.isString(requestBody.words);
        assert.notInclude(requestBody.words, "Clinical outcome");
        return { status: 200, response: { data: { mResult: "临床结局。" } } };
      };
      assert.equal(await translateNativeParagraph("Clinical outcome", "cnki"), "临床结局。");
      assert.equal(requests.length, 2);
    } finally {
      (Zotero.HTTP as any).request = previousRequest;
      (Zotero as any).PDFTranslate = previousPDFTranslate;
    }
  });

  it("should parse Youdao LLM SSE after signing its request", async function () {
    this.timeout(10000);
    const id = "youdaozhiyunllm";
    const secretPref = "extensions.zotero.bilingualreader.services." + id + ".secret";
    const revisionPref = "extensions.zotero.bilingualreader.services." + id + ".revision";
    const previousSecret = Zotero.Prefs.get(secretPref, true);
    const previousRevision = Zotero.Prefs.get(revisionPref, true);
    const previousRequest = Zotero.HTTP.request;
    try {
      updateServiceSettings(id, { secret: "mock-appid#mock-secret" });
      (Zotero.HTTP as any).request = async (_method: string, url: string) => {
        assert.include(url, "openapi.youdao.com/llm_trans?");
        return {
          status: 200,
          response: "event: message\ndata: {\"transFull\":\"有道模拟译文。\"}\n\n",
        };
      };
      assert.equal(
        await translateNativeParagraph("A medical paper paragraph.", id),
        "有道模拟译文。",
      );
    } finally {
      (Zotero.HTTP as any).request = previousRequest;
      if (previousSecret === undefined) Zotero.Prefs.clear(secretPref, true);
      else Zotero.Prefs.set(secretPref, previousSecret, true);
      if (previousRevision === undefined) Zotero.Prefs.clear(revisionPref, true);
      else Zotero.Prefs.set(revisionPref, previousRevision, true);
    }
  });

  it("should translate through the selected Ollama engine", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    let requestedURL = "";

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("ollama-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    const stamp = String(Date.now());
    paragraph.textContent = `A synthetic Ollama paragraph ${stamp}.`;
    const expectedTranslation = "Ollama 集成测试译文 " + stamp + "。";
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483645,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "ollama", true);
      (Zotero.HTTP as any).request = async (_method: string, url: string) => {
        requestedURL = url;
        return {
          status: 200,
          response: { message: { content: expectedTranslation } },
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".bilingual-reader-translation");
      assert.match(requestedURL, /\/api\/chat$/u);
      assert.equal(translated?.textContent, expectedTranslation);
      assert.equal(translated?.getAttribute("data-state"), "done");
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("switches between skipping references and the final page or translating everything", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.bilingualreader.engine";
    const skipPref = "extensions.zotero.bilingualreader.skipLastPages";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousSkip = Zotero.Prefs.get(skipPref, true);
    const allPref = "extensions.zotero.bilingualreader.translateAllPages";
    const previousAll = Zotero.Prefs.get(allPref, true);
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    let requestCount = 0;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("range-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    for (const [refPath, text] of [
      ["0", "Paragraph on the first page."],
      ["1", "Reference on the first page."],
      ["2", "Paragraph on the final page."],
      ["3", "Reference on the final page."],
    ]) {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = refPath;
      paragraph.textContent = text;
      if (refPath === "1") paragraph.classList.add("sdt-reference");
      if (refPath === "3") {
        const reference = doc.createElement("section");
        reference.classList.add("sdt-reference");
        reference.append(paragraph);
        content.append(reference);
      } else {
        content.append(paragraph);
      }
    }
    doc.body.append(content);

    const structure = {
      catalog: {
        pages: [{ contentRange: [[0], [2]] }, { contentRange: [[2], [4]] }],
      },
    };
    const reader = {
      itemID: 2147483646,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "pdftranslate", true);
      Zotero.Prefs.set(skipPref, 1, true);
      setTranslateAllPages(false);
      (Zotero as any).PDFTranslate = {
        api: {
          translate: async () => {
            requestCount += 1;
            return {
              status: "success",
              result: "第一页译文。",
              service: "integration-test",
            };
          },
        },
      };

      await toggleBilingualReading(reader);

      const translatedRefs = () => Array.from(doc.querySelectorAll(
        '.bilingual-reader-translation[data-state="done"]',
      ), (block) => block.getAttribute("data-source-ref-path"));
      assert.equal(requestCount, 1);
      assert.deepEqual(translatedRefs(), ["0"]);
      assert.equal(getTranslationPageCount(1), 1);

      setTranslateAllPages(true);
      await refreshBilingualReading(reader);
      assert.deepEqual(translatedRefs(), ["0", "1", "2", "3"]);

      setTranslateAllPages(false);
      await refreshBilingualReading(reader);
      assert.deepEqual(translatedRefs(), ["0"]);

      Zotero.Prefs.set(skipPref, 0, true);
      assert.equal(getTranslationPageCount(3), 3, "Keep the existing page count");
      await refreshBilingualReading(reader);
      assert.deepEqual(translatedRefs(), ["0", "2"], "The legacy page count must not enable reference translation");
      setTranslateAllPages(false);
      assert.equal(getTranslationPageCount(3), 2);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero as any).PDFTranslate = previousPDFTranslate;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousSkip === undefined) Zotero.Prefs.clear(skipPref, true);
      else Zotero.Prefs.set(skipPref, previousSkip, true);
      if (previousAll === undefined) Zotero.Prefs.clear(allPref, true);
      else Zotero.Prefs.set(allPref, previousAll, true);
    }
  });

  it("supports more than 1500 cached paragraphs, evicts older entries and can disable caching", async function () {
    const previous = getCacheMaxEntries();
    const save = (i: number) => saveCachedTranslation("cache-test", "Source " + i, "译文 " + i, "mock", () => false);
    const load = (i: number) => loadCachedTranslation("cache-test", "Source " + i, "mock", () => false);
    clearTranslationCache();
    try {
      setCacheMaxEntries(1502);
      for (let i = 0; i <= 1500; i++) save(i);
      assert.equal(getTranslationCacheStats().entries, 1501);
      await Zotero.Promise.delay(5);
      assert.equal(load(0), "译文 0");
      setCacheMaxEntries(2);
      enforceTranslationCacheLimit();
      assert.equal(getTranslationCacheStats().entries, 2);
      assert.isUndefined(load(1));
      assert.equal(load(0), "译文 0");
      assert.equal(load(1500), "译文 1500");
      setCacheMaxEntries(0);
      enforceTranslationCacheLimit();
      save(1501);
      assert.equal(getTranslationCacheStats().entries, 0);
      assert.isUndefined(load(1501));
    } finally {
      clearTranslationCache();
      setCacheMaxEntries(previous);
    }
  });
});
