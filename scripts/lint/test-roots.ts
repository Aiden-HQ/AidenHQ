// Every test file runs: each `*.test.ts(x)` under core/, kernel/ and scripts/ lies under a root a CI job (or a tier) hands to `bun test`.
// The roots are read from what CI runs: each suite in .github/ci/areas.json (its `run` and the package.json scripts it calls) and
// core's own `bun test` scripts (the flow tests and the tiers). A test file under none of them is dead weight that may be failing.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, normalize } from "node:path";
import { check, root } from "./lib.ts";

const dir = fileURLToPath(root);
const pkgScripts = (d: string): Record<string, string> => {
  const p = join(dir, d, "package.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).scripts ?? {} : {};
};

/** The folders and files `bun test` is pointed at by `cmd` run in `d`, following `bun run <script>` into that package. */
function roots(d: string, cmd: string, seen = new Set<string>()): string[] {
  return cmd.split(/&&|;|\(|\)/).flatMap((seg) => {
    const t = seg.trim().split(/\s+/);
    const run = t.indexOf("run");
    if (t[0] === "bun" && run === 1 && t[2] && !seen.has(`${d}:${t[2]}`)) {
      const script = pkgScripts(d)[t[2]];
      return script ? roots(d, script, new Set(seen).add(`${d}:${t[2]}`)) : [];
    }
    const at = t.findIndex((w, i) => w === "bun" && t[i + 1] === "test");
    if (at < 0) return [];
    // A path argument: an existing folder or test file (`--preload ./dom.ts` and the flags' values are neither).
    const given = t.slice(at + 2).filter((w, i, a) => a[i - 1] !== "--preload" && existsSync(join(dir, d, w)) && (w.endsWith("/") || !w.split("/").pop()!.includes(".") || /\.test\.tsx?$/.test(w)));
    return given.length ? given.map((w) => normalize(join(d, w))) : [normalize(d)];
  });
}

check("test-roots: every test file lies under a root CI runs", () => {
  // as: areas.json is this repo's own CI map
  const areas = JSON.parse(readFileSync(join(dir, ".github/ci/areas.json"), "utf8")) as { suites: { name: string; dir?: string; run?: string }[] };
  const covered = [
    ...areas.suites.flatMap((s) => roots(s.dir ?? s.name, s.run ?? "")),
    // core's flow tests and its tiers (sandbox, image, restart, bench) are `bun test` scripts of core/package.json.
    ...Object.values(pkgScripts("core")).flatMap((c) => roots("core", c)),
  ].map((r) => r.replace(/\/$/, ""));
  const tests = execFileSync("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\0").filter((f) => /^(core|kernel|scripts)\/.*\.test\.tsx?$/.test(f) && existsSync(join(dir, f)));
  const orphans = tests.filter((f) => !covered.some((r) => f === r || f.startsWith(`${r}/`)));
  if (orphans.length) throw new Error(`${orphans.length} test file(s) no CI job runs (move under a root, or delete):\n${orphans.map((f) => `  ${f}`).join("\n")}`);
});
