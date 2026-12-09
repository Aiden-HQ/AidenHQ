// An export nothing else in the repo mentions is dead: drop the `export` keyword when its file uses the name, delete the symbol
// when not. The SDKs (kernel/sdk/src, core/sdk/src) are the public surface third-party modules import, so an unused SDK export only warns.
// A mention is the name as a whole word in another tracked code or manifest file (tests and bin/ scripts count) that does not
// declare it itself, so the byte-identical shared copies (scripts/sync-shared.ts) never vouch for each other.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, assert, root } from "./lib.ts";
import { SHARED } from "../sync-shared.ts";
import { legacyPaths } from "../../.github/ci/legacy-tree.ts";

const CODE = /\.(ts|tsx|mts|mjs|js)$/;
// Manifests and pages name exports too (a handler in module.yaml, a module imported from a page); so do extensionless bin/ scripts.
const READ = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|json|ya?ml|html|sh)$|(^|\/)[^./]+$/;
const SKIP = /(^|\/)(vendor|dist|node_modules)\//;
// Kits that apps copy and import from: their exports are the surface, whatever this repo imports.
const KIT = /^(core\/)?modules\/apps-platform\/(starter|design-system)\/|\/fixtures\//;
// Imported by aidenhq-distro's upgrade test (.github/release/pin-as-installed.ts, review-as-installed.ts), which runs the new release's
// scripts inside an old release's checkout: dropping one breaks every release cut.
const DISTRO = new Set([
  "kernel/src/updates.ts:pinText", "kernel/src/updates.ts:followed", "kernel/src/updates.ts:KERNEL", "scripts/compiler/release.ts:resolveRelease",
  "kernel/src/env.ts:configDir", "kernel/src/env.ts:repo", "kernel/src/gateway/lib.ts:watched", "kernel/src/records.ts:openRecords",
  "kernel/src/records.ts:UPDATER", "kernel/src/writes.ts:createWrites", "kernel/src/review-loop.ts:createReviewLoop",
  "kernel/src/apply-tier.ts:hostPlanner", "kernel/src/kinds.ts:KERNEL_KINDS", "kernel/src/checks.ts:checksFile",
  "modules/codehost-local/src/host.ts:LOCAL_KINDS", "modules/codehost-local/src/apply.ts:localApply",
  "modules/ai-reviewer/service/src/review.ts:openRouterAsk", "modules/ai-reviewer/service/src/review.ts:review",
]);
const KIND = "(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|abstract class|const|let|var|type|interface|enum|namespace)";
const DECL = new RegExp(`^export\\s+${KIND}\\s+([A-Za-z_$][\\w$]*)([^\\n]*)`, "gm");
const LIST = /^export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/gm;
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

const dead: { file: string; name: string; usedInFile: boolean; sdk: boolean; split?: boolean }[] = [];
for (const [file, src] of text) {
  // The retired legacy tree is frozen: its files still vouch for the names they mention, but its own exports are not judged.
  if (!CODE.test(file) || copies.has(file) || KIT.test(file) || legacyPaths([file]).length) continue;
  const names = new Map<string, string[]>(); // name -> the others its keyword covers (`export const A = 1, B = 2`)
  for (const m of src.matchAll(DECL)) {
    const rest = /;\s*$/.test(m[0]) ? m[0] : m[0] + src.slice(m.index! + m[0].length).split(/;\n/, 1)[0].slice(0, 4000); // the whole statement, which may span lines
    names.set(m[1], /^export\s+(?:declare\s+)?(?:const|let|var)\b/.test(m[0]) && !/=>|function/.test(rest) ? [...rest.matchAll(/[,\n]\s*([A-Za-z_$][\w$]*)\s*(?::[^=,\n]+)?=\s/g)].map((x) => x[1]) : []);
  }
  for (const m of src.matchAll(LIST)) for (const part of m[1].split(",")) { const n = part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""); if (n) names.set(n, []); }
  for (const [first, same] of names) {
    for (const name of [first, ...same]) {
      if (DISTRO.has(`${file}:${name}`) || mentionedElsewhere(name, file)) continue;
      const split = [first, ...same].length > 1 && [first, ...same].some((n) => mentionedElsewhere(n, file)); // the keyword stays for a sibling
      dead.push({ file, name, usedInFile: src.match(word(name))!.length > 1, sdk: file.startsWith("kernel/sdk/src/") || file.startsWith("core/sdk/src/"), split });
    }
  }
}

const show = (d: typeof dead[number]) => `${d.file}: ${d.name}${d.split ? " (a sibling in the same declaration is imported: split it, then drop the keyword)" : d.usedInFile ? " (drop the export keyword)" : " (delete it)"}`;
const sdk = dead.filter((d) => d.sdk);
if (sdk.length) console.warn(`dead-exports: ${sdk.length} kernel/sdk export(s) with no importer in the repo (a third-party module may use them):\n${sdk.map((d) => `  ${show(d)}`).join("\n")}`);

check("every export outside the SDK has an importer", () => {
  const rest = dead.filter((d) => !d.sdk);
  assert.equal(rest.length, 0, `exports nothing imports:\n${rest.map(show).join("\n")}`);
});
