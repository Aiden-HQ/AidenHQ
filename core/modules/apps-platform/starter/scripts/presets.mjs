// Theme presets are data (src/styles/presets.json); this writes src/styles/presets/<name>.css from it.
// vite.config.ts calls writePresets() on every start (dev, build, catalog); the generated files are not committed.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const dir = new URL("../src/styles/", import.meta.url);
export const readPresets = () => JSON.parse(readFileSync(new URL("presets.json", dir), "utf8"));

/** Top-level `sep`-separated parts of `s` (parentheses nest). */
const split = (s, sep) => {
  const out = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ""; } else cur += ch;
  }
  return [...out, cur].map((x) => x.trim()).filter(Boolean);
};
const isColor = (t) => /^(#[0-9a-f]{3,8}|(rgb|hsl|oklch)a?\()/i.test(t);

/** One value for both modes: the value itself when they match, else each colour in it as `light-dark(light, dark)` (a shadow keeps its geometry). */
export function lightDark(light, dark) {
  if (light === dark) return light;
  const layers = (v) => split(v, ",").map((l) => split(l, " "));
  const [a, b] = [layers(light), layers(dark)];
  if (a.length !== b.length) throw new Error(`"${light}" and "${dark}" differ in more than colour`);
  if (a.some((layer, i) => layer.length !== b[i].length)) throw new Error(`"${light}" and "${dark}" differ in more than colour`);
  return a.map((layer, i) => layer.map((t, j) => {
    const u = b[i][j];
    if (t === u) return t;
    if (!isColor(t) || !isColor(u)) throw new Error(`"${light}" and "${dark}" differ in more than colour`);
    return `light-dark(${t}, ${u})`;
  }).join(" ")).join(", ");
}

/** A preset's custom properties as written once: `dark` keys are the dark value of a key `light` also sets (a key only in `light` is the same in both modes). */
export function presetVars(name, p) {
  for (const k of Object.keys(p.dark)) if (!(k in p.light)) throw new Error(`preset ${name}: --${k} is in dark but not in light`);
  return Object.entries(p.light).map(([k, v]) => [k, lightDark(v, p.dark[k] ?? v)]);
}

const decls = (vars, pad) => vars.map(([k, v]) => `${pad}--${k}: ${v};\n`).join("");

/** One preset's stylesheet: its differences from tokens.css, each colour written once as light-dark(). */
export function presetCss(name, p) {
  const root = `:root[data-palette="${name}"]`;
  return `/* AidenHQ design system preset "${name}". ${p.about}
   Use: import this file after shadcn.css (in the app's src/index.css or theme.css) and set <html data-palette="${name}">.
   Generated from src/styles/presets.json (scripts/presets.mjs): change the data, or copy the output into the app's theme.css. */

${root} {
${decls(presetVars(name, p), "  ")}}
${p.coarse ? `\n@media (pointer: coarse) {\n  ${root} {\n${decls(Object.entries(p.coarse), "    ")}  }\n}\n` : ""}${p.light["font-heading"] ? `\n${root} :is(h1, h2, h3) { font-family: var(--font-heading); }\n` : ""}${p.light["accent-2"] ? `\n${root} { --accent-grad: linear-gradient(135deg, var(--accent-2) 0%, var(--accent) 100%); }\n` : ""}`;
}

export function writePresets() {
  const out = new URL("presets/", dir);
  const presets = readPresets();
  mkdirSync(out, { recursive: true });
  // A preset renamed or removed in the data leaves no sheet behind.
  for (const f of readdirSync(out)) if (f.endsWith(".css") && !Object.hasOwn(presets, f.slice(0, -4))) rmSync(new URL(f, out));
  // Every preset in one import, for the catalog.
  writeFileSync(new URL("../presets.css", out), Object.keys(presets).map((n) => `@import "./presets/${n}.css";\n`).join(""));
  for (const [name, p] of Object.entries(presets)) writeFileSync(new URL(`${name}.css`, out), presetCss(name, p));
}
