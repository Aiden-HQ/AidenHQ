// Every theme preset, as generated from src/styles/presets.json, meets WCAG AA in light and dark over the tokens it doesn't set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { presetCss, readPresets } from "../scripts/presets.mjs";

const lum = (h) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/** Every rule block's hex custom properties, keyed by selector (media-wrapped blocks included). */
function blocks(css) {
  const out = {};
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim().split("\n").pop().trim();
    for (const [, k, v] of m[2].matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/g)) (out[sel] ??= {})[k] = v;
  }
  return out;
}

const base = blocks(readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8"));
const presets = Object.entries(readPresets());

test("there are presets, each generates a stylesheet, and every colour is a six-digit hex the check can read", () => {
  assert.ok(presets.length >= 8);
  const colour = /^(bg|surface(-[a-z0-9]+)?|line(-strong)?|text|text-muted|accent(-[a-z0-9]+)?|focus|chart-\d|(ok|warn|danger|info)(-[a-z]+)*|sidebar-[a-z-]+)$/;
  for (const [name, p] of presets) {
    assert.match(presetCss(name, p), new RegExp(`^:root\\[data-palette="${name}"\\] \\{`, "m"));
    for (const [k, v] of [...Object.entries(p.light), ...Object.entries(p.dark)])
      if (colour.test(k) && !k.endsWith("-grad")) assert.match(v, /^#[0-9a-f]{6}$/, `${name}: --${k} is ${v}`);
  }
});

test("every preset passes AA in light and dark, over the tokens it doesn't set", () => {
  for (const [name, p] of presets) {
    const b = blocks(presetCss(name, p));
    const sel = `:root[data-palette="${name}"]`;
    // Loaded after tokens.css: the preset's light block overrides the base dark one, and its dark blocks override both.
    for (const [mode, t] of [
      ["light", { ...base[":root"], ...b[sel] }],
      ["dark", { ...base[":root"], ...base[':root[data-theme="dark"]'], ...b[sel], ...b[`${sel}[data-theme="dark"]`] }],
      ["dark (system)", { ...base[":root"], ...base[':root:not([data-theme="light"])'], ...b[sel], ...b[`${sel}:not([data-theme="light"])`] }],
    ]) {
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
