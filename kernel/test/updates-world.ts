// Release updates (docs/design/release-updates.md), end to end on local repositories standing in for GitHub: the distro, kernel
// and modules repos under <base>/Aiden-HQ/, an instance repo with a bare origin (codehost-local's, as setup makes it), a product
// checkout. The published asset and the workflow run are a fake download; the kernel's record is a fake whose state the test
// sets (the planner and the apply executor have their own tests).
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { check, createUpdates, filingRefused, verifyMain } from "../src/updates.ts";
import { testGit as git } from "./git.ts";
// The owner's own git config (signing, hooks) never reaches the fixtures or the updater's commits.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
export const DAY = new Date("2026-11-18T08:00:00Z"); // 12:00 in Dubai
export const NIGHT = new Date("2026-11-18T23:30:00Z"); // 03:30 in Dubai

/** A repo `name` under base/Aiden-HQ with one commit per entry of `commits` (file -> text); returns each commit's sha. */
export function repo(base, name, commits) {
  const src = join(base, "src", name);
  mkdirSync(src, { recursive: true });
  git(src, "init", "-q");
  const shas = commits.map((files) => {
    for (const [f, t] of Object.entries(files)) { mkdirSync(join(src, f, ".."), { recursive: true }); writeFileSync(join(src, f), t); }
    git(src, "add", "-A");
    git(src, "commit", "-qm", Object.keys(files).join(" "));
    return git(src, "rev-parse", "HEAD");
  });
  git(base, "clone", "-q", "--bare", src, join(base, "Aiden-HQ", `${name}.git`));
  return { src, shas, push: () => git(src, "push", "-q", join(base, "Aiden-HQ", `${name}.git`), "--mirror", "--force") };
}

// A release file. `market` given: one from before 2026-11-18, which also named the official modules repo's sha and each
// module's; without it, today's: the kernel sha alone names the official modules (its own modules/).
export const release = (name, kernel, market, over = {}) => ({
  release: name, kernel, kernel_repo: "Aiden-HQ/AidenHQ",
  ...(market ? { name: "AidenHQ", marketplace: { name: "aidenhq", source: { source: "github", repo: "Aiden-HQ/aidenhq-modules" }, sha: market }, modules: { board: market } } : {}),
  tested: { ci_run: "", suites: ["kernel-only"] },
  images: { board: `ghcr.io/aiden-hq/board@sha256:${"a".repeat(64)}` }, notes: ["Updates install themselves"], ...over,
});

/** The world: 2026.11.2 running (kernel K1, modules M1: from before the official modules were the kernel's own), 2026.11.3 tagged on the distro's main (K2, one sha). */
export function world({ auto = "on", next = {}, name = "2026.11.3" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "updates-"));
  const base = join(root, "gh");
  const kernel = repo(base, "AidenHQ", [{ "a.txt": "1" }, { "a.txt": "2" }]);
  const modules = repo(base, "aidenhq-modules", [{ "m.txt": "1" }, { "m.txt": "2" }]);
  const [K1, K2] = kernel.shas, [M1, M2] = modules.shas;
  const files = { "2026.11.2": release("2026.11.2", K1, M1), [name]: release(name, K2, undefined, typeof next === "function" ? next({ K1, K2, M1, M2 }) : next) };
  const distro = repo(base, "aidenhq-distro", [{ "releases/2026.11.2.json": JSON.stringify(files["2026.11.2"]) }, { [`releases/${name}.json`]: JSON.stringify(files[name]) }]);
  const [D1, D2] = distro.shas;
  git(distro.src, "tag", "2026.11.2", D1);
  git(distro.src, "tag", name, D2);
  distro.push();
  // The instance, as ops/setup.sh writes it for a release install.
  const instYaml = `# acme's AidenHQ.
product: ${K1}
release: { name: "2026.11.2", source: { source: github, repo: Aiden-HQ/aidenhq-distro }, sha: ${D1} }
marketplaces:
  - { name: aidenhq, source: { source: github, repo: Aiden-HQ/aidenhq-modules }, sha: ${M1} }
modules: [board]
settings:
  owner_name: "Acme"
  timezone: "Asia/Dubai"
  auto_update: "${auto}"
`;
  const iw = join(root, "iw");
  mkdirSync(iw);
  git(iw, "init", "-q");
  writeFileSync(join(iw, "instance.yaml"), instYaml);
  git(iw, "add", "-A");
  git(iw, "commit", "-qm", "instance");
  git(root, "clone", "-q", "--bare", iw, join(root, "inst.git"));
  // As the installer sets it (ops/setup.sh): the instance remote's main is only ever fast-forwarded.
  git(join(root, "inst.git"), "config", "receive.denyNonFastForwards", "true");
  git(root, "clone", "-q", join(root, "inst.git"), "inst");
  // The product checkout: its origin is the official kernel repo, as install.sh clones it.
  git(root, "clone", "-q", join(base, "Aiden-HQ", "AidenHQ.git"), "product");
  const published = {};
  for (const [n, f] of Object.entries(files)) published[n] = { ...f, tested: { ci_run: `https://github.com/Aiden-HQ/aidenhq-distro/actions/runs/${n === name ? 22 : 11}`, suites: ["kernel-only", "swap"] } };
  // GitHub's Releases API: every tag is a published release; a name in `pre` is a pre-release (not graduated yet).
  const tags = Object.keys(files), pre = new Set();
  const rel = (t) => ({ tag_name: t, draft: false, prerelease: pre.has(t) });
  const runs = { 11: { path: ".github/workflows/release.yml", head_sha: D1, head_branch: "2026.11.2", event: "push", status: "completed", conclusion: "success" }, 22: { path: ".github/workflows/release.yml", head_sha: D2, head_branch: name, event: "push", status: "completed", conclusion: "success" } };
  const d = {
    base, fetch: { cacheDir: join(root, "cache") }, inst: join(root, "inst"), product: join(root, "product"), dir: join(root, "state", "updates"), board: join(root, "state", "board", "updates.json"), generations: join(root, "state", "generations.jsonl"),
    download: async (u) => {
      const list = /\/releases\?per_page=100&page=(\d+)$/.exec(u), tag = /\/releases\/tags\/(v?[\d.]+)$/.exec(u);
      if (list) return list[1] === "1" ? tags.map(rel) : [];
      if (tag) { if (!tags.includes(tag[1])) throw new Error(`${u} answered 404`); return rel(tag[1]); }
      const a = /releases\/download\/(v?[\d.]+)\//.exec(u), r = /actions\/runs\/(\d+)$/.exec(u);
      if (a) return published[a[1]];
      if (r) return runs[r[1]];
      if (/\/commits\/[0-9a-f]{40}\/check-runs/.test(u)) return { check_runs: [{ app: { slug: "github-actions" }, status: "completed", conclusion: "success", started_at: "2026-11-18T00:00:00Z" }] };
      throw new Error(`unexpected ${u}`);
    },
  };
  const pinned = () => { git(d.inst, "fetch", "-q", "origin"); return YAML.parse(git(d.inst, "show", "origin/main:instance.yaml")); };
  return { root, d, K1, K2, M1, M2, D1, D2, published, runs, pinned, distro, files, tags, pre };
}



/** The kernel's side over a world: the check runs in-process at `now`; filing and records are fakes the test reads and sets. */
export function kernelSide(w, { lines = [], filed = [], closed = [], alerts = [], now = DAY, failFile = 0, failStatus } = {}) {
  w.records = {};
  let n = 0, due = false, later = 0;
  const clock = typeof now === "function" ? now : () => now;
  // The kernel's file wrapper (main.ts) over the fake control plane: the task is filed first and keyed by its source, as
  // moduleTasks.file's idempotency key hands back the same one on a retry; on a failed apply the task is closed cancelled only
  // when filing refused, exactly as the kernel does, so this harness reads the production predicate in both places.
  const tasks = new Map<string, string>(), attempts: string[] = [];
  const file = async (r) => {
    const source = `release:${r.release}:${r.sha}`;
    if (!tasks.has(source)) tasks.set(source, `task-${tasks.size + 1}`);
    const task = tasks.get(source)!;
    attempts.push(task);
    try {
      if (typeof failFile === "function" ? failFile(r) : failFile-- > 0) throw Object.assign(new Error("fetch failed"), failStatus === undefined ? {} : { status: failStatus });
      const record = `rec-${++n}`;
      filed.push({ ...r, record });
      w.records[record] = { state: "review" };
      return { record, task };
    } catch (e) {
      if (filingRefused(e)) closed.push({ task, body: `Not filed: ${(e as Error).message.slice(0, 500)}`, status: "cancelled" });
      throw e;
    }
  };
  const u = createUpdates({
    db: new DatabaseSync(":memory:"), dir: w.d.dir, board: w.d.board, inst: w.d.inst, generations: w.d.generations, ownerLine: (t, kind) => lines.push({ text: t, kind }),
    check: async (asked) => void (await check({ ...w.d, now: clock }, asked)),
    main: async (to) => { const m = await verifyMain(w.d, git(w.d.inst, "show", "origin/main:instance.yaml"), to); return { sha: m.sha, compare: m.compare }; },
    file,
    record: (id) => w.records[id], close: async (task, body, status) => { closed.push({ task, body, status }); },
    // A pass checks only when an hour has gone by (or Update now): the test moves the clock on with checkNow().
    alert: (text) => alerts.push(text),
    now: () => (due ? (due = false, clock().getTime() + 10 * 3_600_000 * ++n) : clock().getTime() + later),
  });
  return Object.assign(u, { checkNow: () => { due = true; }, wait: (ms) => { later += ms; }, tasks, attempts, alerts });
}
