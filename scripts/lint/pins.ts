// Pins that must agree across the tree: ops/lib/bun.sh names the one Bun, every Bun lockfile has its Dependabot entry, and the
// workflows' setup-node, create-github-app-token and node-version are each one exact version.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { check, assert, root } from "./lib.ts";

const repo = fileURLToPath(root);
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
const text = (f: string) => { try { return readFileSync(repo + f, "utf8"); } catch { return ""; } }; // ignore: a tracked path deleted from the working tree holds nothing
const textFiles = tracked.filter((f) => !/(^|\/)bun\.lock$/.test(f) && f !== "scripts/lint/pins.ts");

check("every Bun a file names is the one ops/lib/bun.sh pins", () => {
  const bun = /^AIDENHQ_BUN_VERSION=(\S+)$/m.exec(text("ops/lib/bun.sh"))?.[1];
  assert.ok(bun, "ops/lib/bun.sh sets AIDENHQ_BUN_VERSION");
  const NAMES = [/oven\/bun:(\d[\w.-]*)/g, /"@types\/bun":\s*"([^"]+)"/g, /bun-version:\s*(\S+)/g, /\bBun (\d+\.\d+\.\d+)\b/g, /bunx --version \| grep -qx (\S+)/g];
  const other = textFiles.flatMap((f) => NAMES.flatMap((re) => [...text(f).matchAll(re)].filter((m) => m[1] !== bun).map((m) => `${f}: Bun ${m[1]}`)));
  assert.deepEqual(other, [], `these name another Bun than ops/lib/bun.sh's ${bun}`);
});

check("every directory with a bun.lock is in dependabot.yml, or named there as left out", () => {
  const lines = text(".github/dependabot.yml").split("\n");
  const entries = lines.filter((l) => /^\s*-\s*\//.test(l)).map((l) => l.replace(/^\s*-\s*\/?/, "").replace(/\s*#.*/, "")); // "" is the root
  const comments = lines.filter((l) => l.trimStart().startsWith("#"));
  const listed = (dir: string) => (dir === "." ? entries.includes("") : entries.includes(dir) || comments.some((c) => c.includes(dir)));
  const missing = tracked.filter((f) => /(^|\/)bun\.lock$/.test(f)).map((f) => dirname(f)).filter((d) => !listed(d));
  assert.deepEqual(missing, [], "add each to the bun ecosystem's `directories` in .github/dependabot.yml, or name it in a `Left out on purpose` comment there");
});

check("setup-node, create-github-app-token and node-version follow one exact version", () => {
  const files = tracked.filter((f) => /(^|\/)\.github\/(workflows|actions)\/.+\.ya?ml$/.test(f));
  const seen = new Map<string, Set<string>>();
  for (const f of files) {
    for (const m of text(f).matchAll(/uses:\s*actions\/(setup-node|create-github-app-token)@(\S+)(?: # (\S+))?/g)) (seen.get(m[1]!) ?? seen.set(m[1]!, new Set()).get(m[1]!)!).add(`${m[2]} # ${m[3]}`);
    for (const m of text(f).matchAll(/node-version:\s*(\S+)/g)) (seen.get("node-version") ?? seen.set("node-version", new Set()).get("node-version")!).add(m[1]!);
  }
  assert.deepEqual([...seen].filter(([, v]) => v.size > 1).map(([k, v]) => `${k}: ${[...v].join(" and ")}`), []);
});
