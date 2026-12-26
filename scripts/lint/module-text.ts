// A module is written for any owner: nothing a shipped module carries (its tests and eval cases aside) names the owner. The aria
// module is stricter: it is the assistant for one person, so it names no place or employer either. A licence names its copyright holder.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { check as test, assert, root } from "./lib.ts";

declare const Bun: { YAML: { parse(text: string): unknown } }; // this tool runs on Bun; the scripts package carries no Bun types

const modules = fileURLToPath(new URL("core/modules/", root));
const owner = new RegExp("mu" + "dit", "i");
const aria = new RegExp(["mu" + "dit", "du" + "bai", "poly" + "gon"].join("|"), "i");

test("nothing a module ships is written for one owner", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? (["node_modules", "test", "evals", "cases", "vendor", "dist"].includes(f) ? [] : walk(join(d, f))) : [join(d, f)]));
  const hits = walk(modules).filter((f) => {
    const rel = relative(modules, f);
    return !/\.test\.tsx?$|(^|\/)LICENSE/.test(rel) && (rel.startsWith("aria/") ? aria : owner).test(readFileSync(f, "utf8"));
  });
  assert.deepEqual(hits.map((f) => relative(modules, f)), []);
});

// What an agent reads of a module (handbooks, skills and their references, prompts, design and starter rules, what a manifest says)
// is read in any repository, so it names no path of this one and no rule id of its conventions. A README is for people.
test("agent text under core/modules names no product repo path or rule id", () => {
  const repo = fileURLToPath(root);
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (["node_modules", "test", "evals", "cases", "vendor", "dist"].includes(e.name) ? [] : walk(join(d, e.name))) : [join(d, e.name)]));
  const agentFile = /(^|\/)(manifest\.yaml|AGENTS\.md|agent-anatomy\.md)$|(^|\/)(agents|skills|prompts|design-system|templates)\/.*\.md$/;
  // A manifest's words to an agent or a person; its comments and file keys are not.
  const said = (v: unknown): string[] => (typeof v !== "object" || v === null ? [] : Object.entries(v).flatMap(([k, x]) => (typeof x === "string" && ["description", "guide", "text"].includes(k) ? [x] : said(x))));
  const hits = walk(modules).flatMap((f) => {
    const rel = relative(modules, f);
    if (!agentFile.test(rel) || rel.endsWith("README.md")) return [];
    const raw = readFileSync(f, "utf8");
    const text = f.endsWith(".yaml") ? said(Bun.YAML.parse(raw)).join("\n") : raw;
    const paths = [...text.matchAll(/(?<![\w./-])(?:core|docs|scripts|ops)\/[\w.-]+/g)].map((m) => m[0].replace(/\.+$/, "")).filter((p) => existsSync(join(repo, p)));
    const ids = text.match(/\bR:(?:code|design|safety|delivery|core|web)\.[a-z0-9-]+/g) ?? [];
    return [...new Set([...paths, ...ids])].map((hit) => `${relative(repo, f)}: ${hit}`);
  });
  assert.deepEqual(hits, []);
});
