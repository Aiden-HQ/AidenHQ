// An export nothing else in the repo mentions is dead (a module entry's export is judged by files outside the module that import it,
// not by core/test: tests use the public surface, they don't define it; a `// test seam: <why>` marker on the entry's export keeps one): drop the `export` keyword when its file uses the name, delete the symbol
// when not. The SDK (core/sdk/src) is the public surface third-party modules import, so an unused SDK export only warns.
// A mention is the name as a whole word in another tracked code or manifest file (tests and bin/ scripts count) that does not
// declare it itself, so the byte-identical shared copies (scripts/sync-shared.ts) never vouch for each other.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, assert, root } from "./lib.ts";
import { SHARED } from "../sync-shared.ts";

const CODE = /\.(ts|tsx|mts|mjs|js)$/;
// Manifests and pages name exports too (a handler in module.yaml, a module imported from a page); so do extensionless bin/ scripts.
const READ = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|json|ya?ml|html|sh)$|(^|\/)[^./]+$/;
const SKIP = /(^|\/)(vendor|dist|node_modules)\//;
// Kits that apps copy and import from (the app starter, the design system, the app CI template): their exports are the surface,
// whatever this repo imports.
const KIT = /^core\/modules\/(apps-platform\/(starter|design-system)|ci\/template)\/|\/fixtures\//;
const KIND = "(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|abstract class|const|let|var|type|interface|enum|namespace)";
const DECL = new RegExp(`^export\\s+${KIND}\\s+([A-Za-z_$][\\w$]*)([^\\n]*)`, "gm");
const LIST = /^export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/gm;
// What a module's entry (core/src/<mod>/index.ts) re-exports is its public surface: judged too, so a re-export nothing imports goes.
// A re-export statement that ends in `// test seam: <why>` declares its names a seam only tests reach (a real-Docker e2e that needs a
// custom compose project, a clock production does not inject): they stay on the entry, the reason beside the code.
const RELIST = /^export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(?:\/\*[^*]*\*\/\s*)?["'][^"']+["'];?[ \t]*(\/\/ test seam: \S[^\n]*)?/gm;
const ENTRY = /^core\/src\/[^/]+\/index\.ts$/;
const word = (name: string) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`, "g");

const dir = fileURLToPath(root);
const files = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 }).stdout.split("\0").filter((f) => READ.test(f) && !SKIP.test(f) && existsSync(dir + f)); // a file deleted before staging is still listed
const text = new Map(files.map((f) => [f, readFileSync(dir + f, "utf8")]));
const copies = new Set(Object.values(SHARED).flat()); // a copy declares what its canonical declares: only the canonical is judged

const filesWith = new Map<string, Set<string>>();
// This file's own keep-list names exports and must not vouch for them.
for (const [f, src] of text) if (f !== "scripts/lint/dead-exports.ts") for (const w of new Set(src.match(/[A-Za-z_$][\w$]*/g))) (filesWith.get(w) ?? filesWith.set(w, new Set()).get(w)!).add(f);
const mentionedElsewhere = (name: string, file: string) =>
  [...(filesWith.get(name) ?? [])].some((f) => f !== file && !new RegExp(`^export\\s+${KIND}\\s+${name.replace(/\$/g, "\\$")}\\b`, "m").test(text.get(f)!));

// What a module's entry gives out is judged by what a file outside the module imports from it (a name in a comment, or a sibling
// reaching the implementation file, keeps nothing public alive). A namespace or default import takes every name.
const IMPORT = /\b(?:import|export)\s+(?:type\s+)?(\*\s+as\s+\w+|\w+|\{[^}]*\})(?:\s*,\s*\{([^}]*)\})?\s+from\s+["']([^"']+)["']/g;
const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const importsOf = new Map<string, Set<string> | "all">(); // entry path -> the names files outside its module import from it
const dirOf = (f: string) => f.slice(0, f.lastIndexOf("/"));
const resolveSpec = (from: string, spec: string) => {
  const out: string[] = [];
  for (const part of `${dirOf(from)}/${spec}`.split("/")) part === ".." ? out.pop() : part !== "." && out.push(part);
  return out.join("/");
};
const entryOf = (f: string, spec: string) => {
  if (!spec.startsWith(".")) return undefined;
  const target = resolveSpec(f, spec);
  const entry = /\/index\.ts$/.test(target) ? target : /\/index$/.test(target) ? `${target}.ts` : /\.[cm]?[jt]sx?$/.test(target) ? undefined : `${target}/index.ts`;
  return entry && ENTRY.test(entry) && !f.startsWith(entry.replace(/index\.ts$/, "")) ? entry : undefined;
};
const noComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/[^\n]*/g, "");
for (const [f, raw] of text) {
  if (!CODE.test(f) || /^core\/test\//.test(f)) continue; // a test importing an entry's name keeps nothing public alive: tests use the public surface, they don't define it
  const src = noComments(raw);
  for (const m of src.matchAll(DYNAMIC)) { const e = entryOf(f, m[1]!); if (e) importsOf.set(e, "all"); }
  for (const m of src.matchAll(IMPORT)) {
    const entry = entryOf(f, m[3]!);
    if (!entry) continue;
    if (!m[1]!.startsWith("{") && !m[2]) { importsOf.set(entry, "all"); continue; }
    const have = importsOf.get(entry) ?? new Set<string>();
    if (have === "all") continue;
    for (const part of `${m[1]!.startsWith("{") ? m[1]!.slice(1, -1) : ""},${m[2] ?? ""}`.split(",")) {
      const n = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (n) have.add(n);
    }
    importsOf.set(entry, have);
  }
}
const mentionedOutside = (name: string, file: string, _moduleDir: string) => {
  const got = importsOf.get(file);
  return got === "all" || got?.has(name) === true;
};

const dead: { file: string; name: string; usedInFile: boolean; sdk: boolean; split?: boolean; reexport?: boolean; star?: boolean }[] = [];
for (const [file, src] of text) {
  if (!CODE.test(file) || copies.has(file) || KIT.test(file)) continue;
  const names = new Map<string, string[]>(); // name -> the others its keyword covers (`export const A = 1, B = 2`)
  for (const m of src.matchAll(DECL)) {
    const rest = /;\s*$/.test(m[0]) ? m[0] : m[0] + src.slice(m.index! + m[0].length).split(/;\n/, 1)[0]!.slice(0, 4000); // the whole statement, which may span lines
    names.set(m[1]!, /^export\s+(?:declare\s+)?(?:const|let|var)\b/.test(m[0]) && !/=>|function/.test(rest) ? [...rest.matchAll(/[,\n]\s*([A-Za-z_$][\w$]*)\s*(?::[^=,\n]+)?=\s/g)].map((x) => x[1]!) : []);
  }
  for (const m of src.matchAll(LIST)) for (const part of m[1]!.split(",")) { const n = part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""); if (n) names.set(n, []); }
  // An entry's re-exports are public surface: a file inside the module that imports from the implementation file is no consumer of it.
  const reexported = new Set<string>();
  if (ENTRY.test(file)) {
    for (const m of src.matchAll(RELIST)) {
      for (const part of m[1]!.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").split(",")) {
        const n = part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, "");
        if (/^[A-Za-z_$][\w$]*$/.test(n) && !m[2]) { names.set(n, []); reexported.add(n); }
      }
    }
  }
  if (ENTRY.test(file) && /^export\s+\*\s+from/m.test(src)) dead.push({ file, name: "export *", usedInFile: false, sdk: false, star: true });
  const moduleDir = file.replace(/index\.ts$/, "");
  for (const [first, same] of names) {
    for (const name of [first, ...same]) {
      if (reexported.has(name) ? mentionedOutside(name, file, moduleDir) : mentionedElsewhere(name, file)) continue;
      if (reexported.has(name)) { dead.push({ file, name, usedInFile: false, sdk: false, reexport: true }); continue; }
      const split = [first, ...same].length > 1 && [first, ...same].some((n) => mentionedElsewhere(n, file)); // the keyword stays for a sibling
      dead.push({ file, name, usedInFile: src.match(word(name))!.length > 1, sdk: file.startsWith("core/sdk/src/"), split });
    }
  }
}

const show = (d: typeof dead[number]) => `${d.file}: ${d.name}${d.star ? " (list the names: an entry's public surface is explicit, so each export can be judged)" : d.reexport ? " (remove it from the entry's export list)" : d.split ? " (a sibling in the same declaration is imported: split it, then drop the keyword)" : d.usedInFile ? " (drop the export keyword)" : " (delete it)"}`;
const sdk = dead.filter((d) => d.sdk);
if (sdk.length) console.warn(`dead-exports: ${sdk.length} SDK export(s) with no importer in the repo (a third-party module may use them):\n${sdk.map((d) => `  ${show(d)}`).join("\n")}`);

check("every export outside the SDK has an importer", () => {
  const rest = dead.filter((d) => !d.sdk);
  assert.equal(rest.length, 0, `exports nothing imports:\n${rest.map(show).join("\n")}`);
});
