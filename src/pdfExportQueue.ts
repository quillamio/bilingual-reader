import { PDFExportCancelledError, type PDFExportTask } from "./pdfExportTask.ts";

interface WaitingExport {
  limit: number;
  start(): void;
}

// Each provider has its own queue. Entries that are waiting hold no permits.
export class PDFExportQueue {
  private active = 0;
  private readonly waiting: WaitingExport[] = [];

  async run<T>(limit: number, task: PDFExportTask | undefined, onWait: () => void,
    work: () => Promise<T>): Promise<T> {
    task?.throwIfCancelled();
    if (this.waiting.length || this.active >= limit) onWait();
    await new Promise<void>((resolve, reject) => {
      const entry = { limit, start: () => { unsubscribe?.(); resolve(); } };
      this.waiting.push(entry);
      const unsubscribe = task?.onCancel(() => {
        const index = this.waiting.indexOf(entry);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        reject(new PDFExportCancelledError());
        this.drain();
      });
      this.drain();
    });
    try {
      task?.throwIfCancelled();
      return await work();
    } finally {
      this.active--;
      this.drain();
    }
  }

  private drain(): void {
    while (this.waiting.length && this.active < this.waiting[0].limit) {
      this.active++;
      this.waiting.shift()!.start();
    }
  }
}
