// Theme presets are data (src/styles/presets.json); this writes src/styles/presets/<name>.css from it.
// vite.config.ts calls writePresets() on every start (dev, build, catalog); the generated files are not committed.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const dir = new URL("../src/styles/", import.meta.url);
export const readPresets = () => JSON.parse(readFileSync(new URL("presets.json", dir), "utf8"));

const decls = (vars, pad) => Object.entries(vars).map(([k, v]) => `${pad}--${k}: ${v};\n`).join("");

/** One preset's stylesheet: the light block, the pointer rule, and the dark block for the system and for data-theme. */
export function presetCss(name, p) {
  const root = `:root[data-palette="${name}"]`;
  return `/* AidenHQ design system preset "${name}". ${p.about}
   Use: import this file after shadcn.css (in the app's src/index.css or theme.css) and set <html data-palette="${name}">.
   Generated from src/styles/presets.json (scripts/presets.mjs): change the data, or copy the output into the app's theme.css. */

${root} {
${decls(p.light, "  ")}}
${p.coarse ? `\n@media (pointer: coarse) {\n  ${root} { --spacing: ${p.coarse}; }\n}\n` : ""}${p.light["font-heading"] ? `\n${root} :is(h1, h2, h3) { font-family: var(--font-heading); }\n` : ""}${p.light["accent-2"] ? `\n${root} { --accent-grad: linear-gradient(135deg, var(--accent-2) 0%, var(--accent) 100%); }\n` : ""}
@media (prefers-color-scheme: dark) {
  ${root}:not([data-theme="light"]) {
${decls(p.dark, "    ")}  }
}

${root}[data-theme="dark"] {
${decls(p.dark, "  ")}}
`;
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
