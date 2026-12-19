/** Conservative scientific-token preservation for English-to-Chinese translation. */
export type ScientificSpan = { start: number; end: number; text: string };
const TERMS = "FBN1|NOTCH2NLC|SMCHD1|Smchd1|smchd1|LRIF1|Lrif1|lrif1|HOX|Hox|hox|DNMT3B|DUX4|DYSF|TP53|BRCA1|BRCA2|APOE|EGFR|KRAS|BRAF|PTEN|ACTB|GAPDH|SFTPC|AGER|CHRNA7|IL-6|TNF-α|NF-κB|C5b-9|mTOR|p53|iPSC|iPSCs|sgRNA|mRNA|miRNA|RNA|DNA|cDNA|PCR|qPCR|RT-PCR|CRISPR|Cas9|AAV9|NSAD|6MWT|10MRT|MMT|MRI|CT|ROC|AUC|HR|aHR|OR|RR|CI|SD|IQR|BMI|LDL-C|HDL-C|HbA1c|CRP|hs-CRP|eGFR|XunZi|FSHD|NIID|DMD|COPD|CVD|MFS|NIID-iPSC|ECU|ELISA|CHARLS|RCII|CoxPH|TGF-β|IFN-γ|IL-1β|CD4|CD8|CD20|ATP|NADH|IgG|IgM|IgA|SNP|GWAS|RNA-seq|CHK2|Chk2|IRAK4|Irak4|NSCLC|MACE|MI|PD|remnant-C|HRs|aHRs";
const NUMBER = "[+−-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?:[eE][+−-]?\\d+)?|[+−-]?\\.\\d+";
const UNIT = "(?:%|‰|°C|°F|mmHg|mg/dL|g/dL|mmol/L|μmol/L|µmol/L|ng/mL|pg/mL|mg/kg|mL/min|kg/m²|kg/m2|mg|μg|µg|ng|pg|kg|mL|μL|µL|mm|cm|μm|µm|nm|km|ms|Hz|kDa|bp|kb|Mb|mM|μM|µM|nM|pM|s|m|h|L|g)";
const EDGE_LEFT = "(?<![A-Za-z0-9_])";
const EDGE_RIGHT = "(?![A-Za-z0-9_])";
// PDF extraction can join a percentage to the following word. Keep the
// punctuation unit in the token without relaxing boundaries for units like m.
const UNIT_END = "(?:\\s?" + UNIT + ")?(?:" + EDGE_RIGHT + "|(?<=[%‰])(?=[A-Za-z]))";
const VALUE_OR_RANGE = "(?:" + NUMBER + ")(?:\\s*[-–−]\\s*(?:" + NUMBER + "))?";
// PDF extractors can flatten superscript citations into a preceding word.
const ATTACHED_REFERENCE_RANGE = /(?<=[a-z]{2})[1-9]\d{0,2}\s*[-–−]\s*[1-9]\d{0,2}(?=$|[\s.,;:!?)}\]])/gu;
const BRACKETED_REFERENCE_RANGE = /^(?:\[([1-9]\d{0,2}-[1-9]\d{0,2})\]|［([1-9]\d{0,2}-[1-9]\d{0,2})］)$/u;

export function normalizeTranslationSource(text: string): string {
  const clean = text.replace(/[\uFB00-\uFB06]/gu, ligature => ligature.normalize("NFKC"))
    .replace(/(?<=[A-Za-z])`(ff|fi|fl|ffi|ffl|st)`(?=[A-Za-z])/gu, "$1")
    .replace(/\u00AD/gu, "");
  // Leave the original attachment and cache key alone. Separate only a range
  // recognized as a token, so an identifier ending in a digit stays intact.
  let tokens: ScientificSpan[] | undefined;
  return clean.replace(ATTACHED_REFERENCE_RANGE, (range, offset: number) => {
    tokens ??= scientificSpans(clean);
    return tokens.some(token => token.start === offset && token.text === range) ? " " + range : range;
  });
}

const PATTERNS = [
  /\\\([^\n]{1,300}?\\\)|\\\[[^\n]{1,300}?\\\]|\$(?=[^$\n]{1,200}\$)(?=[^$\n]*[=^_\\])[^$\n]+\$/gu,
  /https?:\/\/[^\s<>[\]{}"“”]+/gu,
  /\b10\.\d{4,9}\/[A-Za-z0-9._;()/:-]+/gu,
  /\[(?:\s*\d+(?:\s*[-–−]\s*\d+)?\s*[,;，]?)+\]/gu,
  /［(?:\s*\d+(?:\s*[-–−]\s*\d+)?\s*[,;，]?)+］/gu,
  /\([A-Z][A-Za-z'-]+(?:\s+et\s+al\.|\s*&\s*[A-Z][A-Za-z'-]+),?\s+\d{4}[a-z]?\)/gu,
  /(?<![A-Za-z0-9_])(?:[cgnmpr]\.\d+(?:[+−-]\d+)?[ACGT]>[ACGT]|p\.[A-Z][a-z]{2}\d+[A-Z][a-z]{2}|rs\d+|HLA-[A-Z]+\*\d+(?::\d+)+)(?![A-Za-z0-9_])/gu,
  new RegExp(EDGE_LEFT + "(?:(?:[PpNn]|HR|aHR|OR|RR|[rR]²|[rR]2|[rR]|[α-ωΑ-Ω])\\s*(?:<=|>=|[=<>≤≥≈])\\s*(?:" + NUMBER + "))" + EDGE_RIGHT, "gu"),
  // Comparators before bare numbers; preserve the direction of clinical thresholds.
  new RegExp("(?:<=|>=|[<>≤≥＝＜＞])\\s*(?:" + NUMBER + ")" + UNIT_END, "gu"),
  new RegExp(EDGE_LEFT + "(?:" + TERMS + ")" + EDGE_RIGHT, "gu"),
  // Keep supplementary figure labels such as S3–12 as a single reference.
  /(?<![A-Za-z0-9_])S\d+[A-Z]?(?:\s*[-–−]\s*S?\d+[A-Z]?)?(?![A-Za-z0-9_])/gu,
  /(?<![A-Za-z0-9_])[A-Z][A-Z0-9-]{1,11}\d[A-Z0-9-]*(?![A-Za-z0-9_])/gu,
  ATTACHED_REFERENCE_RANGE,
  // A missing leading space in e.g. "of15–30%and" would lose the first endpoint.
  new RegExp("(?<=[a-z]{2})" + VALUE_OR_RANGE + "\\s?[%‰](?![0-9_])", "gu"),
  new RegExp(EDGE_LEFT + VALUE_OR_RANGE + UNIT_END + "(?!\\.\\d)", "gu"),
  /[α-ωΑ-Ω]+(?:[-–][A-Za-z0-9]+)?/gu,
];
function tidySpan(value: string): string { return value.replace(/[.,;:!?。；，]+$/u, ""); }
export function scientificSpans(text: string): ScientificSpan[] {
  const spans: ScientificSpan[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      const value = tidySpan(match[0]);
      const end = start + value.length;
      if (!value || spans.some(span => start < span.end && end > span.start)) continue;
      spans.push({ start, end, text: value });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}
function withoutSpans(text: string, spans = scientificSpans(text)): string {
  let result = "", cursor = 0;
  for (const span of spans) { result += text.slice(cursor, span.start) + " "; cursor = span.end; }
  return result + text.slice(cursor);
}
function formulaOnly(text: string): boolean {
  // A whole formula with a short variable lhs, no sentence words on the rhs.
  return /^[A-Za-zα-ωΑ-Ω](?:[₀-₉0-9])?\s*[=<>≤≥≈]\s*[A-Za-z0-9α-ωΑ-Ω\s+−\-*/×÷^²³⁰¹⁴-⁹₀-₉().,=<>≤≥√∑∫]+$/u.test(text.trim()) &&
    !/[A-Za-z]{3,}/u.test(text.trim());
}
export function isScientificPreserveOnly(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (formulaOnly(value)) return true;
  const residual = withoutSpans(value);
  // Do not classify normal headings, drug names or prose as protected identifiers.
  return !/\p{L}/u.test(residual) && (/\d|[α-ωΑ-Ω]|[=+−×÷∑∫√]/u.test(value) || scientificSpans(value).length > 0);
}
function comparable(text: string): string { return text.normalize("NFC").replace(/\s+/gu, "").replace(/−/gu, "-").replace(/(?<=\d)–(?=[+-]?\d)/gu, "-").replace(/[＜]/gu, "<").replace(/[＞]/gu, ">").replace(/[≤]/gu, "<=").replace(/[≥]/gu, ">=").replace(/µ/gu, "μ").replace(/(?<=[^0-9.]|^)\.(?=\d)/gu, "0."); }
export function isDeepLVersionNotice(text: unknown): boolean {
  return typeof text === "string" && /^(?:(?:您|你)(?:正在|正)?(?:使用|运行|運行)(?:的)?(?:是)?(?:过时|過時|较旧|較舊|旧|舊)(?:的)?版本(?:的)?\s*DeepL\b|You(?: are|'re) (?:using|running) an? (?:old|older|outdated) version of DeepL\b)/iu.test(text.trim());
}
export type TranslationQuality = "valid" | "preserved" | "service-error" | "untranslated" | "missing-scientific-token" | "unresolved-marker";
export function translationQuality(source: string, result: string): TranslationQuality {
  const value = result.trim();
  if (isDeepLVersionNotice(value) || !value || /^(?:\[请求错误\]|HTTP\s+[45]\d\d\b|此翻译服务不可用|翻译失败[：:]|(?:request|service|parse) error\s*:)/iu.test(value) || /HTTP\s+(?:GET|POST)[^\n]*failed with status code/iu.test(value)) return "service-error";
  if (/\[\[\s*BRSCI\d*[_\s-]/iu.test(value)) return "unresolved-marker";
  if (isScientificPreserveOnly(source) && comparable(source) === comparable(value)) return "preserved";
  const sourceWords = withoutSpans(source).match(/[A-Za-z]{2,}/gu) || [];
  if (sourceWords.length && (!/\p{Script=Han}/u.test(value) || comparable(source) === comparable(value))) return "untranslated";
  const tokenKey = (text: string) => {
    const key = comparable(text);
    const range = BRACKETED_REFERENCE_RANGE.exec(key);
    return range ? range[1] || range[2] : key;
  };
  const counts = new Map<string, number>();
  for (const span of scientificSpans(source)) {
    const key = tokenKey(span.text);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const span of scientificSpans(value)) {
    const key = tokenKey(span.text);
    if (counts.has(key)) counts.set(key, counts.get(key)! - 1);
  }
  if ([...counts.values()].some(count => count > 0)) return "missing-scientific-token";
  if (isScientificPreserveOnly(source)) return "missing-scientific-token";
  const remainingWords = withoutSpans(value).match(/[A-Za-z]{2,}/gu) || [];
  const han = value.match(/\p{Script=Han}/gu)?.length || 0;
  if (sourceWords.length >= 8 && han < 3 && remainingWords.length >= sourceWords.length / 2) return "untranslated";
  return "valid";
}
export function validScientificTranslation(source: string, result: string): boolean {
  const quality = translationQuality(source, result);
  return quality === "valid" || quality === "preserved";
}
/** Use placeholders only as a recovery path; literal preservation is validated first. */
export function protectScientificText(source: string): { text: string; restore: (value: string) => string | undefined } {
  const spans = scientificSpans(source);
  let prefix = "BRSCI";
  while (source.toUpperCase().includes(prefix)) prefix += "0";
  const markers = spans.map((span, i) => ({ ...span, marker: `[[${prefix}_${String(i).padStart(4, "0")}]]` }));
  let text = "", cursor = 0;
  for (const span of markers) { text += source.slice(cursor, span.start) + span.marker; cursor = span.end; }
  text += source.slice(cursor);
  return { text, restore(value: string) {
    const markerPattern = new RegExp(`\\[\\[\\s*${prefix}[_\\s-]*(\\d{4})\\s*\\]\\]`, "giu");
    const seen = new Set<number>();
    let invalid = false;
    const output = value.replace(markerPattern, (_match, digits) => {
      const index = Number(digits);
      if (index >= markers.length || seen.has(index)) {
        invalid = true;
        return "";
      }
      seen.add(index);
      return markers[index].text;
    });
    return invalid || seen.size !== markers.length ? undefined : output;
  } };
}
/** Split only outside protected spans; never insert spaces inside decimals, identifiers or citations. */
export function splitScientificText(text: string, maxChars: number): string[] {
  const source = text.trim();
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error("无效的翻译字符上限。");
  if (source.length <= maxChars) return [source];
  const spans = scientificSpans(source);
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    let end = Math.min(cursor + maxChars, source.length);
    if (end < source.length) {
      const crossing = spans.find(span => span.start < end && span.end > end);
      if (crossing) end = crossing.start;
      if (end <= cursor) throw new Error("单个科学标识超过翻译字符上限，请提高字符限制。");
      // Prefer whitespace after a sentence or word, not punctuation within a number.
      const candidate = source.slice(cursor, end);
      for (let i = candidate.length - 1; i >= Math.floor(candidate.length * 0.55); i--) {
        if (/\s/u.test(candidate[i]) && !spans.some(span => span.start < cursor + i && span.end > cursor + i)) { end = cursor + i; break; }
      }
      if (end <= cursor) end = Math.min(cursor + maxChars, source.length);
      // Do not split surrogate pairs.
      if (/[\uD800-\uDBFF]/u.test(source[end - 1]) && end < source.length) end--;
      if (end <= cursor) throw new Error("无法在字符上限内安全分段。");
    }
    const chunk = source.slice(cursor, end).trim();
    if (chunk) chunks.push(chunk);
    cursor = end;
    while (/\s/u.test(source[cursor] || "")) cursor++;
  }
  return chunks;
}

export interface ScientificResponse { text: string; engineTag: string; }
export type ScientificRequest = (text: string, accept: (result: string) => string | undefined) => Promise<ScientificResponse>;
/** Validate raw output first. Only a detected token-loss failure warrants a masked retry. */
export async function translateScientificRequest(
  source: string, request: ScientificRequest, maxChars: number, isCancelled?: () => boolean,
): Promise<ScientificResponse> {
  if (isCancelled?.()) throw new Error("翻译任务已取消。");
  source = normalizeTranslationSource(source);
  if (isScientificPreserveOnly(source)) return { text: source.trim(), engineTag: "scientific:preserved" };
  let needsRecovery = false;
  try {
    return await request(source, result => {
      const quality = translationQuality(source, result);
      if (quality === "missing-scientific-token") needsRecovery = true;
      return quality === "valid" ? result : undefined;
    });
  } catch (error) {
    // No masked retries on plain network failures, cancellation or quota exhaustion.
    if (isCancelled?.() || !needsRecovery) throw error;
    const protectedText = protectScientificText(source);
    if (protectedText.text === source || protectedText.text.length > maxChars) throw error;
    return request(protectedText.text, result => {
      const restored = protectedText.restore(result);
      return restored !== undefined && validScientificTranslation(source, restored) ? restored : undefined;
    });
  }
}
