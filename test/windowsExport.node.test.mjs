import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { indexed } from "../src/pdfDOM.ts";
import { PDFExportTask } from "../src/pdfExportTask.ts";
import { TranslationRouter, TranslationHTTPError } from "../src/translationRouter.ts";

test("SDT indexed access never asks the security wrapper for Symbol.iterator", () => {
  const foreign = new Proxy(
    { 0: "first", 1: "last", length: 2 },
    {
      get(target, key) {
        if (key === Symbol.iterator)
          throw Error("Permission denied to access property Symbol.iterator");
        return target[key];
      },
    },
  );
  assert.throws(() => Array.from(foreign), /Symbol.iterator/);
  assert.deepEqual(indexed(foreign), ["first", "last"]);
});

test("Huoshan 500 then successful retry stays on the configured route", async () => {
  const calls = [];
  const value = await new TranslationRouter(5, 50, 20).translate({
    engines: [{ id: "huoshan", group: "huoshan", gapMs: 0 }],
    timeoutMs: 500,
    request: async (id) => {
      calls.push(id);
      if (calls.length === 1) throw new TranslationHTTPError(500);
      return "译文";
    },
    validate: Boolean,
  });
  assert.equal(value, "译文");
  assert.deepEqual(calls, ["huoshan", "huoshan"]);
});

// Exercise the released code and the candidate with the same throwing WebIDL boundary.
function toolbar(code, throwStyle = false) {
  let click,
    started = 0;
  const button = {
    setAttribute(k, v) {
      this[k] = v;
    },
    replaceChildren() {},
    title: "print",
  };
  const doc = {
    defaultView: { matchMedia: () => ({ matches: false }) },
    querySelector: () => null,
    createElement: () => ({
      append() {},
      isConnected: true,
      setAttribute() {},
      style: {
        set background(v) {
          if (throwStyle) throw Error("capture");
        },
      },
      animate() {
        throw Error("Permission denied to access property Symbol.iterator");
      },
    }),
  };
  const reader = { type: "pdf" },
    exportTasks = new WeakMap();
  const run = runInNewContext(code + "\nrenderReaderExportButton", {
    PDFExportTask,
    exportTasks,
    EXPORT_BUTTON_CLASS: "print",
    PRINTER_EMOJI: "print",
    createToolbarEmojiButton: (_d, _c, _e, _t, fn) => {
      click = () => fn(button);
      return button;
    },
    recordDiagnostic() {},
    exportBilingualPDF: async () => {
      started++;
    },
  });
  run({ doc, reader, append() {} }, () => "stacked");
  return { click, button, count: () => started, busy: () => exportTasks.has(reader) };
}
const release = process.env.BR_RELEASE_JS;
test("0.6.3 release reproduces stranded busy task before export", { skip: !release }, () => {
  const js = readFileSync(release, "utf8");
  const old = toolbar(
    js.slice(
      js.indexOf("function createPDFExportProgress("),
      js.indexOf("function cleanupReaderUI("),
    ),
  );
  assert.throws(old.click, /Symbol.iterator/);
  assert.equal(old.count(), 0);
  assert.ok(old.busy());
  assert.equal(old.button["aria-busy"], "true");
});
test("denied animation or broken progress paint still permits repeated exports", async () => {
  const source = readFileSync(new URL("../src/readerUI.ts", import.meta.url), "utf8");
  const js = transformSync(
    source
      .slice(
        source.indexOf("function createPDFExportProgress("),
        source.indexOf("export function cleanupReaderUI("),
      )
      .replace("export function render", "function render"),
    { loader: "ts" },
  ).code;
  for (const broken of [true, false]) {
    const fixed = toolbar(js, broken);
    for (let n = 1; n <= 2; n++) {
      fixed.click();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fixed.count(), n);
      assert.equal(fixed.busy(), false);
      assert.equal(fixed.button["aria-busy"], "false");
    }
  }
});

test("identical checkpoint results do not rewrite the document preference", async () => {
  const { TranslationCheckpoint } = await import("../src/translationCheckpoint.ts");
  let writes = 0,
    raw;
  const checkpoint = new TranslationCheckpoint(
    {
      read: () => raw,
      write: (_, v) => {
        writes++;
        raw = v;
      },
    },
    "1:ABC",
    "scope",
  );
  for (let i = 0; i < 4; i++) checkpoint.record("text", { text: "译文", tag: "huoshan" });
  assert.equal(writes, 1);
});
