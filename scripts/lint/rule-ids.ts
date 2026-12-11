// Rule ids (docs/conventions-*.md): every cited [R:id] exists, no id is defined twice or malformed, and no file restates a rule's
// text instead of citing its id. Run by `bun run lint`; `bun scripts/lint/rule-ids.ts` prints the same failures alone.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SHARED } from "../sync-shared.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, failures, root } from "./lib.ts";

const AREAS = ["code", "design", "safety", "delivery", "core"];
const ID = new RegExp(`^(${AREAS.join("|")})\\.[a-z0-9-]+$`);
const WINDOW = 12;
const TEXT = /\.(md|ts|tsx|mjs|yaml)$/;

const dir = fileURLToPath(root);
const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
const read = (f: string) => readFileSync(join(dir, f), "utf8");
// The files as they are on disk now: tracked and new, never a path deleted or renamed since it was staged.
const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((f) => f && existsSync(join(dir, f)));
// Markdown is scanned only where CI runs the lint suite for a Markdown-only change (areas.json: a `markdown` entry that is also a lint path), so a failure here is a failure there.
// as: areas.json is this repo's own CI map
const areas = JSON.parse(read(".github/ci/areas.json")) as { markdown: string[]; suites: { name: string; paths: string[] }[] };
const underAny = (f: string, ps: string[]) => ps.some((p) => f === p || f.startsWith(`${p}/`));
const lintPaths = areas.suites.find((s) => s.name === "lint")!.paths;
const gatedMarkdown = (f: string) => underAny(f, areas.markdown) && underAny(f, lintPaths);
const docs = files.filter((f) => /^docs\/conventions-[^/]+\.md$/.test(f));
// A synced copy of a conventions doc is the same text on purpose: sync-shared.ts is the one list of them.
const copies = new Set(Object.entries(SHARED).filter(([from]) => docs.includes(from)).flatMap(([, to]) => to));
// The retired legacy skill's copies of the rules are frozen (sync-shared.ts writes the core skill's): not checked.
const skipCites = (f: string) => /^core\/modules\/engineering\/skills\/[^/]+\/references\/conventions-/.test(f) || !TEXT.test(f) || (f.endsWith(".md") && !gatedMarkdown(f)) || f.startsWith("scripts/lint/") || /^docs\/superpowers\//.test(f) || /(^|\/)(test|fixtures)\//.test(f) || copies.has(f);
const skipCopies = (f: string) => skipCites(f) || docs.includes(f) || f.startsWith("docs/adr/");

const defined: string[] = [];
const ruleIds = new Map<string, string>();

check("rule-ids: every definition is well formed and unique", () => {
  const bad: string[] = [];
  for (const f of docs) {
    let current: string | undefined;
    read(f).split("\n").forEach((line, i) => {
      const m = /^- (\*\*)?\[R:([^\]]*)\](\*\*)?\s*(.*)$/.exec(line);
      if (m) {
        const id = m[2]!;
        if (!m[1] || !m[3]) bad.push(`${f}:${i + 1} defines [R:${id}] without the bold markers; write it as - **[R:${id}]** <rule>`);
        current = id;
        if (!ID.test(id)) bad.push(`${f}:${i + 1} defines [R:${id}], which does not match <${AREAS.join("|")}>.<lowercase-slug>`);
        else if (ruleIds.has(id)) bad.push(`${f}:${i + 1} defines [R:${id}] a second time; ids are unique, rename one and update its citations`);
        else ruleIds.set(id, m[4]!);
        defined.push(id);
      } else if (/^- /.test(line)) current = undefined;
      else if (current && /^\s+\S/.test(line) && ruleIds.has(current)) ruleIds.set(current, `${ruleIds.get(current)} ${line.trim()}`);
    });
  }
  if (bad.length) throw new Error(bad.join("\n"));
});

const distance = (a: string, b: string) => {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
};

check("rule-ids: every cited id is defined", () => {
  const bad: string[] = [];
  for (const f of files.filter((f) => !skipCites(f))) {
    read(f).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/\[R:([^\]\s<>]+)\]/g)) {
        const id = m[1]!;
        if (ruleIds.has(id)) continue;
        const closest = [...ruleIds.keys()].sort((a, b) => distance(id, a) - distance(id, b))[0];
        bad.push(`${f}:${i + 1} cites [R:${id}], which no conventions doc defines${closest ? ` (closest: [R:${closest}])` : ""}`);
      }
    });
  }
  if (bad.length) throw new Error(bad.join("\n"));
});

check("rule-ids: every repo path a conventions doc names exists", () => {
  const bad: string[] = [];
  for (const f of docs) read(f).split("\n").forEach((line, i) => {
    for (const m of line.matchAll(/`([A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\/?)`/g)) {
      const p = m[1]!;
      if (/\.(ts|tsx|mjs|js|md|json|yaml|yml|sh|css)$|\/$/.test(p) && !existsSync(join(dir, p))) bad.push(`${f}:${i + 1} names \`${p}\`, which does not exist; fix the path or delete the sentence`);
    }
  });
  if (bad.length) throw new Error(bad.join("\n"));
});

check("rule-ids: every ADR has a Status line", () => {
  const bad = files.filter((f) => /^docs\/adr\/\d{4}-[^/]+\.md$/.test(f) && !/^Status: \S/m.test(read(f)));
  if (bad.length) throw new Error(bad.map((f) => `${f} has no "Status: accepted (<date>)" line`).join("\n"));
});

const words = (text: string) => text.toLowerCase().replace(/\[r:[^\]]*\]/g, " ").split(/[^a-z0-9]+/).filter(Boolean);

check("rule-ids: no file restates a rule", () => {
  // first three words -> the rules' windows that start with them (a cheap filter before comparing all 12)
  const starts = new Map<string, { id: string; window: string }[]>();
  for (const [id, text] of ruleIds) {
    const w = words(text);
    for (let i = 0; i + WINDOW <= w.length; i++) {
      const key = w.slice(i, i + 3).join(" ");
      (starts.get(key) ?? starts.set(key, []).get(key)!).push({ id, window: w.slice(i, i + WINDOW).join(" ") });
    }
  }
  const bad: string[] = [];
  for (const f of files.filter((f) => !skipCopies(f))) {
    const found = new Set<string>();
    const w: string[] = [];
    const at: number[] = [];
    read(f).split("\n").forEach((line, i) => { for (const word of words(line)) (w.push(word), at.push(i + 1)); });
    for (let i = 0; i + WINDOW <= w.length; i++) {
      const hits = starts.get(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
      if (!hits) continue;
      const window = w.slice(i, i + WINDOW).join(" ");
      for (const h of hits) {
        if (h.window !== window || found.has(h.id)) continue;
        found.add(h.id);
        bad.push(`${f}:${at[i]} repeats [R:${h.id}] (${WINDOW} words); cite [R:${h.id}] instead of copying it`);
      }
    }
  }
  if (bad.length) throw new Error(bad.join("\n"));
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log(`rule-ids: ${ruleIds.size} rules, all citations resolve`);
}
