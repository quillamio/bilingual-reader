import { withPDFOperationDeadline } from "./pdfOperationDeadline";
import type { PDFExportTask } from "./pdfExportTask";
import { indexed } from "./pdfDOM.ts";
import { renderPDFRegion } from "./pdfNativeRuntime";

const CROP_SELECTOR = "figure.sdt-source-crop[data-ref-path]";
const pending = new WeakMap<HTMLElement, Promise<void>>();
const attempted = new WeakSet<HTMLElement>();
const queues = new WeakMap<Document, Promise<void>>();

export function sourceRegions(view: any, figure: HTMLElement): Map<number, number[]> {
  const path = figure.dataset.refPath || "";
  const regions = new Map<number, number[]>();
  if (!/^\d+(?:\.\d+)*$/u.test(path)) return regions;

  let block = view?.getData?.()?.structure || view?._structure;
  for (const part of path.split(".")) block = block?.content?.[Number(part)];
  for (const anchor of indexed<number[]>(block?.anchor?.pageRects || [])) {
    if (anchor?.length !== 5 || !indexed(anchor).every(Number.isFinite)) continue;
    const [page, x1, y1, x2, y2] = indexed(anchor);
    if (!Number.isInteger(page) || page < 0 || x2 <= x1 || y2 <= y1) continue;
    const old = regions.get(page);
    regions.set(page, old ? [
      Math.min(old[0], x1), Math.min(old[1], y1), Math.max(old[2], x2), Math.max(old[3], y2),
    ] : [x1, y1, x2, y2]);
  }
  return regions;
}

interface GraphicalCrop {
  pageIndex: number;
  rect: number[];
  fragments: HTMLElement[];
}
const graphicalCrops = new WeakMap<HTMLElement, GraphicalCrop>();

/** Repair a composite graphical abstract that SDT divided into overlapping crops. */
export function registerGraphicalAbstractCrops(view: any, root: Element): void {
  const structure = view?.getData?.()?.structure || view?._structure;
  const blocks = structure?.content;
  if (!Array.isArray(blocks)) return;
  const sources = indexed(root.querySelectorAll("[data-ref-path]")) as HTMLElement[];
  const elements = new Map(sources.map(element => [element.dataset.refPath, element] as const));
  for (const [index, heading] of indexed<any>(blocks).entries()) {
    if (heading?.type !== "heading" || !/^(?:structured\s+)?graphical abstract\b/iu.test(
      indexed<any>(heading.content || []).map((part: { text?: string }) => part.text || "").join("").trim(),
    )) continue;
    const anchor = heading.anchor?.pageRects?.[0];
    const pageIndex = anchor?.[0];
    const page = structure.catalog?.pages?.[pageIndex]?.viewRect;
    if (!Number.isInteger(pageIndex) || !page || page.length !== 4) continue;
    const [left, bottom, right, top] = indexed<number>(page);
    const width = right - left;

    // The damaged vertical strip and the main graphic occur in an auxiliary
    // run on the same page. Do not merge normal, independent figures.
    for (let i = index + 1; i < Math.min(blocks.length, index + 20); i++) {
      const block = blocks[i];
      const rect = indexed<number[]>(block?.anchor?.pageRects || []).find((entry: number[]) => entry[0] === pageIndex);
      if (!rect || (block.type === "heading" && !/^key\s+(?:question|finding)\b/iu.test(
        indexed<any>(block.content || []).map((part: { text?: string }) => part.text || "").join("").trim(),
      ))) break;
      if (block.type !== "image" || block.flowClass !== "auxiliary") continue;
      const figure = elements.get(String(i));
      if (!figure?.matches(CROP_SELECTOR) || graphicalCrops.has(figure)) break;
      const [, x1, y1, x2, y2] = indexed<number>(rect);
      if (!((x1 < left - 1 || x2 > right + 1) && x2 - x1 < 0.45 * width)) break;

      const fragments: HTMLElement[] = [];
      let graphicBottom: number | undefined;
      let graphicRight: number | undefined;
      for (let j = i + 1; j < blocks.length && blocks[j]?.flowClass === "auxiliary"; j++) {
        const entry = indexed<number[]>(blocks[j].anchor?.pageRects || []).find((r: number[]) => r[0] === pageIndex);
        if (!entry) break;
        const [, l, b, r, t] = indexed<number>(entry);
        if (blocks[j].type === "image" && r - l >= 0.55 * width && l < x2 && r > x1 && b > y1 && t < y2) {
          graphicBottom = b;
          graphicRight = r;
        } else if (graphicBottom !== undefined && l >= left && r <= right && t <= graphicBottom && graphicBottom - t <= 26) {
          graphicBottom = b;
        } else if (graphicBottom !== undefined || blocks[j].type !== "caption") break;
        const fragment = elements.get(String(j));
        if (fragment) fragments.push(fragment);
      }
      if (graphicBottom !== undefined && graphicRight !== undefined) {
        const margin = Math.max(0, Math.min(anchor[1] - left, width / 10));
        const region = [left + margin, Math.max(bottom, graphicBottom - 12),
          Math.min(right, Math.max(right - margin, graphicRight + 12)), Math.min(top, y2 + 9)];
        graphicalCrops.set(figure, { pageIndex, rect: region, fragments });
        for (const fragment of fragments) fragment.dataset.bilingualGraphicFragment = "true";
      }
      break;
    }
  }
}

function needsRecovery(figure: HTMLElement): boolean {
  if (figure.dataset.bilingualGraphicFragment === "true") return false;
  if (graphicalCrops.has(figure) && figure.dataset.bilingualGraphicalAbstract !== "true") {
    return ["loaded", "unavailable"].includes(figure.dataset.sourceCropState || "");
  }
  if (figure.dataset.sourceCropState === "unavailable") return true;
  if (figure.dataset.sourceCropState !== "loaded") return false;
  const images = indexed(figure.querySelectorAll(".sdt-source-crop-pages img")) as HTMLImageElement[];
  return !images.length || images.some(image =>
    !image.getAttribute("src") || (image.complete && !image.naturalWidth));
}

/** Recreate failed SDT crops locally, without the native shared render batch. */
export function recoverReadingFigure(
  reader: any, view: any, figure: HTMLElement, cancelled = () => false, exportTask?: PDFExportTask,
): Promise<void> {
  const existing = pending.get(figure);
  if (existing && !exportTask) return existing;
  const doc = figure.ownerDocument;
  if (!doc || (!exportTask && attempted.has(figure)) || !needsRecovery(figure)) return Promise.resolve();

  const task = ((!exportTask && queues.get(doc)) || Promise.resolve()).then(async () => {
    const live = () => !cancelled() && !view?._destroyed && figure.isConnected;
    if (!live() || !needsRecovery(figure)) return;
    const container = figure.querySelector(".sdt-source-crop-pages");
    if (!container) return;
    if (!exportTask) attempted.add(figure);
    const composite = graphicalCrops.get(figure);
    const regions = composite ? new Map([[composite.pageIndex, composite.rect]]) : sourceRegions(view, figure);
    if (!regions.size) return;

    const crops = [];
    for (const [pageIndex, rect] of [...regions].sort((a, b) => a[0] - b[0])) {
      if (!live()) return;
      if (exportTask?.trace) exportTask.trace.page = pageIndex+1;
      const src = await renderPDFRegion(reader, pageIndex, rect,exportTask);
      if (!live()) return;
      if (!src) continue;
      const image = doc.createElement("img");
      image.alt = composite ? "Graphical abstract" : "";
      image.src = src;
      await withPDFOperationDeadline("图表解码",10000,()=>image.decode(),
        ()=>image.removeAttribute("src"),exportTask);
      const page = doc.createElement("div");
      page.className = "sdt-source-crop-page";
      page.style.width = Math.min(800, image.naturalWidth) + "px";
      page.style.aspectRatio = image.naturalWidth + " / " + image.naturalHeight;
      page.append(image);
      crops.push(page);
    }
    // Keep the native DOM if only a subset of a multi-page figure could be recovered.
    if (live() && needsRecovery(figure) && crops.length === regions.size) {
      container.replaceChildren(...crops);
      figure.classList.add("sdt-source-crop-reserved");
      figure.dataset.sourceCropState = "loaded";
      if (composite) {
        figure.dataset.bilingualGraphicalAbstract = "true";
        for (const fragment of composite.fragments) fragment.hidden = true;
      }
    }
  }).catch(error => {
    if (exportTask) throw error;
    if (!cancelled() && !view?._destroyed) Zotero.logError(error as Error);
  }).finally(() => {
    if (pending.get(figure)===task) pending.delete(figure);
    if (queues.get(doc) === task) queues.delete(doc);
  });
  if (exportTask) return task;
  pending.set(figure, task);
  queues.set(doc, task);
  return task;
}

/** Recover failed figures only as they approach the visible reading area. */
export function observeReadingFigures(reader: any, view: any, root: Element, win: Window): () => void {
  registerGraphicalAbstractCrops(view, root);
  const mainWindow = Zotero.getMainWindow() as any;
  let disposed = false;
  const candidates = new Set<HTMLElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (disposed || !candidates.size || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (const figure of candidates) {
        if (!root.contains(figure) || !needsRecovery(figure) || attempted.has(figure)) {
          candidates.delete(figure);
          continue;
        }
        const { top, bottom } = figure.getBoundingClientRect();
        if (bottom < -160 || top > win.innerHeight + 160) continue;
        candidates.delete(figure);
        void recoverReadingFigure(reader, view, figure, () => disposed);
      }
    }, 50);
  };
  const watch = (figure: HTMLElement) => {
    if (root.contains(figure) && needsRecovery(figure) && !attempted.has(figure)) {
      candidates.add(figure);
      schedule();
    }
  };
  const mutations = new mainWindow.MutationObserver((records: MutationRecord[]) => {
    for (const { target } of indexed(records)) {
      if ((target as Element).matches(CROP_SELECTOR)) watch(target as HTMLElement);
    }
  }) as MutationObserver;
  mutations.observe(root, { subtree: true, attributes: true, attributeFilter: ["data-source-crop-state"] });
  const onError = (event: Event) => {
    const figure = (event.target as Element)?.closest?.(CROP_SELECTOR);
    if (figure) watch(figure as HTMLElement);
  };
  root.addEventListener("error", onError, true);
  win.addEventListener("scroll", schedule, true);
  win.addEventListener("resize", schedule);
  for (const figure of indexed(root.querySelectorAll(CROP_SELECTOR)) as HTMLElement[]) watch(figure);
  return () => {
    disposed = true;
    mutations.disconnect();
    if (timer !== undefined) clearTimeout(timer);
    candidates.clear();
    win.removeEventListener("scroll", schedule, true);
    win.removeEventListener("resize", schedule);
    root.removeEventListener("error", onError, true);
  };
}
