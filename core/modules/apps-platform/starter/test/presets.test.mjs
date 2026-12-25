// Every palette (the neutral default and each preset, generated from src/styles/presets.json) meets WCAG AA in light and dark,
// over the tokens it doesn't set. Colours are written once as light-dark(light, dark), so one pass reads both modes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { presetCss, readPresets } from "../scripts/presets.mjs";

const lum = (h) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** Each rule block's hex colours as `[light, dark]` per custom property, keyed by selector. */
function blocks(css) {
  const out = {};
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim().split("\n").map((l) => l.trim()).join(" ");
    for (const [, k, v] of m[2].matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
      const pair = /^light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)$/.exec(v.trim()) ?? /^(#[0-9a-f]{6})$/.exec(v.trim());
      if (pair) (out[sel] ??= {})[k] = [pair[1], pair[2] ?? pair[1]];
    }
  }
  return out;
}

const base = blocks(readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8"));
const neutralOnly = base[':root:not([data-palette]), :root[data-palette="neutral"]'];
const palettes = [["neutral", { ...base[":root"], ...neutralOnly }]];
for (const [name, p] of Object.entries(readPresets())) palettes.push([name, { ...base[":root"], ...blocks(presetCss(name, p))[`:root[data-palette="${name}"]`] }]);

test("the data holds every palette: neutral and the thirteen presets", () => {
  assert.equal(palettes.length, 14);
});

test("every palette passes AA in light and dark, over the tokens it doesn't set", () => {
  for (const [name, pairs] of palettes) {
    for (const [mode, i] of [["light", 0], ["dark", 1]]) {
      const t = Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, v[i]]));
      const need = (fg, bg, min) => {
        assert.ok(t[fg] && t[bg], `${name} ${mode}: ${fg} or ${bg} is missing`);
        const r = ratio(t[fg], t[bg]);
        assert.ok(r >= min, `${name} ${mode}: ${fg} on ${bg} is ${r.toFixed(2)}:1, needs ${min}`);
      };
      for (const bg of ["--bg", "--surface", "--surface-2"]) for (const fg of ["--text", "--text-muted", "--accent-ink", "--ok", "--warn", "--danger", "--info"]) need(fg, bg, 4.5);
      for (const k of ["accent", "ok", "warn", "danger", "info"]) need(k === "accent" ? "--accent-ink" : `--${k}`, `--${k}-soft`, 4.5);
      need("--accent-text", "--accent", 4.5);
      need("--accent-text", "--accent-hover", 4.5);
      for (const k of ["ok", "warn", "danger", "info"]) need(`--${k}-solid-text`, `--${k}-solid`, 4.5);
      for (const bg of ["--bg", "--surface"]) { need("--line-strong", bg, 3); need("--focus", bg, 3); }
      for (let i = 1; i <= 6; i++) if (t[`--chart-${i}`]) need(`--chart-${i}`, "--surface", 3);
      if (t["--accent-2"]) need("--accent-text", "--accent-2", 4.5);
      if (t["--sidebar-bg"]) for (const [fg, bg] of [["--sidebar-text", "--sidebar-bg"], ["--sidebar-muted", "--sidebar-bg"], ["--sidebar-text-strong", "--sidebar-hover"]]) need(fg, bg, 4.5);
    }
  }
});
