import { CancellationToken } from "./cancellationToken.ts";

export class PDFExportCancelledError extends Error {
  constructor() {
    super("PDF 导出已取消。");
    this.name = "PDFExportCancelledError";
  }
}

export type PDFExportProgress = (label: string, done?: number, total?: number) => void;

/** One task per reader. Import is a commit boundary, not a cancellable wait. */
export class PDFExportTask extends CancellationToken {
  trace?: import("./pdfDiagnostics").PDFTrace;
  private importing = false;
  private readonly onImport?: () => void;

  private readonly onProgress?: PDFExportProgress;

  constructor(onImport?: () => void, onProgress?: PDFExportProgress) {
    super();
    this.onImport = onImport;
    this.onProgress = onProgress;
  }

  public get canCancel(): boolean {
    return !this.cancelled && !this.importing;
  }

  public override cancel(): void {
    if (this.canCancel) super.cancel();
  }

  public throwIfCancelled(): void {
    if (this.cancelled) throw new PDFExportCancelledError();
  }

  public reportProgress(label: string, done?: number, total?: number): void {
    if (this.cancelled || this.importing) return;
    try { this.onProgress?.(label, done, total); } catch (_) { /* The reader may have closed. */ }
  }

  public beginImport(): void {
    this.throwIfCancelled();
    if (this.importing) throw new Error("PDF 导出已经进入附件导入阶段。");
    this.reportProgress("正在添加 Zotero 附件…");
    this.importing = true;
    try { this.onImport?.(); } catch (_) { /* A closed reader must not interrupt an import. */ }
  }
}
