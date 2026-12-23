import { version } from "../package.json";

// Keep call sites and line numbers only. Error messages, arguments and URLs
// can contain article text, credentials or profile paths.
function exception(error: any) {
  let name = "",
    raw = "";
  try {
    name = String(error?.name);
    raw = String(error?.stack || "");
  } catch (_) {
    /* Access to foreign error properties may itself be denied. */
  }
  const kind =
    /^(?:Error|TypeError|SecurityError|AbortError|PDF(?:OperationTimeout|PrintTimeout|ExportCancelled)Error)$/.test(
      name,
    )
      ? name
      : "Error";
  const stack = raw.split("\n").map((line) => {
    const fn = line.match(/^([\w.$<>]+)@/)?.[1] || "?";
    const loc =
      line.match(
        /(bilingualreader\.js|reader\.js|HiddenBrowser\.mjs|pdf\.mjs)?(:\d+(?::\d+)?)$/,
      )?.[0] || "";
    return (loc ? fn : "?") + "@" + loc;
  });
  return { kind, stack };
}
type Step = {
  page?: number;
  figure?: number;
  stage: string;
  start: number;
  ms?: number;
  result?: string;
  error?: ReturnType<typeof exception>;
};
const recent: PDFTrace[] = [];
export class PDFTrace {
  readonly steps: Step[] = [];
  readonly files: Record<string, string[]> = { html: [], pdf: [] };
  readonly platform = {
    plugin: version,
    zotero: Zotero.version,
    os: Zotero.isWin ? "Windows" : Zotero.isMac ? "macOS" : "Linux",
  };
  mode = "stacked";
  assets?: import("./pdfExportAssets").ExportAssetReport & { unresolved: number };
  pages?: number;
  pdfjs = "unknown";
  coverage?: { done: number; unfinished: number; pending: number; hits: number };
  page?: number;
  figure?: number;
  reason?: string;
  result = "running";
  constructor() {
    recent.push(this);
    if (recent.length > 8) recent.shift();
  }
  start(stage: string) {
    const step: Step = { stage, start: Date.now(), page: this.page, figure: this.figure };
    this.steps.push(step);
    if (this.steps.length > 2000) this.steps.shift();
    return (error?: unknown) => {
      step.ms = Date.now() - step.start;
      if (error) {
        step.error = exception(error);
        if (step.error.kind.includes("Timeout")) this.reason ??= stage + " timeout";
      }
      step.result = !error
        ? "ok"
        : step.error?.kind.includes("Timeout")
          ? "timeout"
          : step.error?.kind === "PDFExportCancelledError"
            ? "cancelled"
            : "failed";
    };
  }
  async run<T>(stage: string, operation: () => Promise<T>): Promise<T> {
    const end = this.start(stage);
    try {
      const result = await operation();
      end();
      return result;
    } catch (error) {
      end(error);
      throw error;
    }
  }
}
export function getPDFDiagnosticReport() {
  return JSON.stringify(
    recent.map((trace) => ({
      ...trace,
      current:
        trace.steps
          .slice()
          .reverse()
          .find((step) => !step.result)?.stage || trace.result,
    })),
    null,
    2,
  );
}
