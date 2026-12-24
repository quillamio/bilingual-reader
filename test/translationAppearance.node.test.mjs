import test from 'node:test';
import assert from 'node:assert/strict';
import { appearanceCSS, normalizeAppearance, DEFAULT_APPEARANCE, APPEARANCE_PRESETS, registerAppearanceStyle, setTranslationAppearance, cleanupAppearanceStyles, getTranslationAppearance } from '../src/translationAppearance.ts';

test('default matches existing quote appearance', () => {
  assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE);
  const css = appearanceCSS('.translation', {});
  assert.match(css, /border-inline-start:4px solid #c7354a/);
  assert.match(css, /font-size:100%;line-height:1.75/);
  assert.match(css, /color:inherit/);
});
test('presets generate distinct styles without touching original text', () => {
  const rules = APPEARANCE_PRESETS.map(preset => appearanceCSS('.translation', { preset }));
  assert.equal(new Set(rules).size, APPEARANCE_PRESETS.length);
  for (const css of rules) assert.ok(css.startsWith('.translation{'));
  assert.doesNotMatch(rules[1], /border-(?:inline|block)|border:|text-decoration|background/);
});
test('invalid preferences cannot inject CSS and sizes are bounded', () => {
  const value = normalizeAppearance({ preset: 'evil', font: 'a;b', color: 'red;display:none', accent: '#bad', size: 9999, lineHeight: -2 });
  assert.deepEqual(value, { ...DEFAULT_APPEARANCE, size: 150, lineHeight: 120 });
  assert.match(appearanceCSS('.zh', { font: 'serif', customColor: true, color: '#123456', bold: true }), /color:#123456;font-weight:700/);
});
test('style changes update all connected views, persist, and skip detached views', () => {
  const prefs = new Map();
  globalThis.Zotero = { Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) } };
  const make = () => ({ isConnected: true, ownerDocument: { defaultView: null }, textContent: '', remove() { this.isConnected = false; } });
  const reader = make(), preview = make(), detached = make();
  let refresh = 0;
  try {
    registerAppearanceStyle(reader, '.translation', () => refresh++);
    registerAppearanceStyle(preview, '#preview');
    registerAppearanceStyle(detached, '.zh');
    detached.isConnected = false;
    setTranslationAppearance({ preset: 'card', size: 120 });
    assert.match(reader.textContent, /font-size:120%/);
    assert.match(preview.textContent, /border-radius:6px/);
    assert.match(detached.textContent, /border-inline-start/);
    assert.equal(refresh, 1);
    assert.equal(getTranslationAppearance().preset, 'card');
    setTranslationAppearance(DEFAULT_APPEARANCE);
    assert.match(reader.textContent, /border-inline-start/);
  } finally { cleanupAppearanceStyles(); delete globalThis.Zotero; }
});

test("custom local fonts, spacing and background are safe and backward compatible", () => {
  const css = appearanceCSS(".zh", {
    preset: "highlight", accent: "#123456", opacity: 40, font: "custom", localFont: "思源黑体",
    before: 90, after: 140, italic: true,
  });
  assert.match(css, /font-family:"思源黑体", system-ui/);
  assert.match(css, /margin-block:0.9em 1.4em/);
  assert.match(css, /font-style:italic/);
  assert.match(css, /#123456 40%/);
  assert.equal(normalizeAppearance({ localFont: 'Name";color:red' }).localFont, "");
});

test('stacked PDF follows current preferences on each export', async () => {
  const { buildNativeBilingualHTML } = await import('../src/pdfNativeHtml.ts');
  const prior = globalThis.Zotero;
  try {
    for (const preset of APPEARANCE_PRESETS) {
      const prefs = { preset, font: 'custom', localFont: 'Songti SC', size: 125, bold: true, italic: true, customColor: true, color: '#123456' };
      globalThis.Zotero = { Prefs: { get: () => JSON.stringify(prefs) } };
      const html = buildNativeBilingualHTML([], 'Test', 'pdfjs');
      assert.ok(html.includes(appearanceCSS('p.zh', prefs, true)));
      assert.match(html, /font-family:"Songti SC".*BRPrintCJK, sans-serif;font-size:125%/);
      assert.match(html, /color:#123456;font-weight:700;font-style:italic/);
      if (preset === 'plain') assert.doesNotMatch(html, /border-left|border-inline-start/);
    }
  } finally { globalThis.Zotero = prior; }
});
