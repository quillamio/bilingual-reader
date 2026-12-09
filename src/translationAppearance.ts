/** Reader-only appearance; never affects translation requests or cache keys. */
export const APPEARANCE_PRESETS = ["quote", "plain", "highlight", "dashed", "underline", "card"] as const;
export const APPEARANCE_FONTS = ["inherit", "sans", "serif", "mono"] as const;
export interface TranslationAppearance {
  preset: typeof APPEARANCE_PRESETS[number];
  font: typeof APPEARANCE_FONTS[number];
  size: number;
  lineHeight: number;
  color: string;
  accent: string;
  customColor: boolean;
  bold: boolean;
}
export const DEFAULT_APPEARANCE: Readonly<TranslationAppearance> = {
  preset: "quote", font: "inherit", size: 100, lineHeight: 175,
  color: "#374151", accent: "#c7354a", customColor: false, bold: false,
};
const PREF = "extensions.zotero.bilingualreader.translationAppearance";
function hex(value: unknown, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value) ? value : fallback;
}
function number(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}
export function normalizeAppearance(value: unknown): TranslationAppearance {
  const v = (value && typeof value === "object" ? value : {}) as Partial<TranslationAppearance>;
  return {
    preset: v.preset && APPEARANCE_PRESETS.includes(v.preset) ? v.preset : DEFAULT_APPEARANCE.preset,
    font: v.font && APPEARANCE_FONTS.includes(v.font) ? v.font : DEFAULT_APPEARANCE.font,
    size: number(v.size, DEFAULT_APPEARANCE.size, 70, 150),
    lineHeight: number(v.lineHeight, DEFAULT_APPEARANCE.lineHeight, 120, 220),
    color: hex(v.color, DEFAULT_APPEARANCE.color),
    accent: hex(v.accent, DEFAULT_APPEARANCE.accent),
    customColor: v.customColor === true, bold: v.bold === true,
  };
}
export function getTranslationAppearance(): TranslationAppearance {
  try { return normalizeAppearance(JSON.parse(String(Zotero.Prefs.get(PREF, true) || "{}"))); }
  catch (_) { return normalizeAppearance(undefined); }
}
const fonts = {
  inherit: "inherit",
  sans: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
  serif: '"Noto Serif CJK SC", "Songti SC", SimSun, serif',
  mono: 'ui-monospace, "Noto Sans Mono CJK SC", monospace',
};
export function appearanceCSS(selector: string, value: unknown): string {
  const v = normalizeAppearance(value);
  const tint = "color-mix(in srgb, " + v.accent + " 9%, transparent)";
  const decorations = {
    quote: "border-inline-start:4px solid " + v.accent + ";padding:0.45em 0.95em;",
    plain: "padding:0;",
    highlight: "background:" + tint + ";padding:0.45em 0.7em;border-radius:4px;",
    dashed: "border-block-start:1px dashed " + v.accent + ";padding-block-start:0.45em;",
    underline: "text-decoration:underline dotted " + v.accent + ";text-underline-offset:0.22em;",
    card: "border:1px solid " + v.accent + ";border-radius:6px;padding:0.45em 0.7em;",
  };
  return selector + "{box-sizing:border-box;margin:0.65em 0 1.25em;white-space:pre-wrap;overflow-wrap:anywhere;" +
    "font-family:" + fonts[v.font] + ";font-size:" + v.size + "%;line-height:" + v.lineHeight / 100 + ";" +
    "color:" + (v.customColor ? v.color : "inherit") + ";font-weight:" + (v.bold ? "700" : "inherit") + ";" +
    decorations[v.preset] + "}";
}
interface StyleRegistration {
  node: HTMLStyleElement;
  selector: string;
  refresh?: () => void;
  dispose: () => void;
}
const registrations = new Set<StyleRegistration>();
/** Each document/shadow root owns one stylesheet; updating it does not rerender text. */
export function registerAppearanceStyle(node: HTMLStyleElement, selector: string, refresh?: () => void): void {
  for (const entry of registrations) if (entry.node === node) {
    node.textContent = appearanceCSS(selector, getTranslationAppearance());
    return;
  }
  const win = node.ownerDocument.defaultView;
  const entry: StyleRegistration = { node, selector, refresh, dispose: () => {
    registrations.delete(entry);
    try { win?.removeEventListener("pagehide", entry.dispose); } catch (_) { /* destroyed view */ }
  } };
  node.textContent = appearanceCSS(selector, getTranslationAppearance());
  registrations.add(entry);
  win?.addEventListener("pagehide", entry.dispose);
}
export function setTranslationAppearance(value: unknown): void {
  const next = normalizeAppearance(value);
  Zotero.Prefs.set(PREF, JSON.stringify(next), true);
  for (const entry of registrations) {
    try {
      if (!entry.node.isConnected) { entry.dispose(); continue; }
      entry.node.textContent = appearanceCSS(entry.selector, next);
      entry.refresh?.();
    } catch (_) { entry.dispose(); }
  }
}
export function cleanupAppearanceStyles(): void {
  for (const entry of registrations) {
    try { entry.node.remove(); } catch (_) { /* destroyed view */ }
    entry.dispose();
  }
}
