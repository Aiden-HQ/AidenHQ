// The coding eval's task set, built on the Mac from the private fixture store and a clone of the product repo. It writes
// `coding-eval-set.json` into the store: text never leaves it. See README.md for what an item is.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { STORE_DIR } from "../run.ts";

export const REPO = "Aiden-HQ/AidenHQ";
const Job = z.looseObject({
  flow: z.literal("coding"),
  at: z.number(),
  input: z.looseObject({ identifier: z.string().nullable().optional(), profile: z.string(), resumed: z.number().nullable().optional(), prompt: z.string().nullable().optional(), started_at: z.number() }),
  expected: z.looseObject({ state: z.string() }),
});
export const Item = z.object({
  id: z.string(),
  identifier: z.string(),
  pr: z.number(),
  merged: z.boolean(),
  base: z.string(),
  head: z.string(),
  brief: z.string(),
  changed: z.number(),
  files: z.number(),
  stratum: z.number(),
  split: z.enum(["dev", "test"]),
});
export type Item = z.infer<typeof Item>;
export const SetFile = z.object({ repo: z.string(), seed: z.number(), items: z.array(Item) });

// The brief is the task block dispatch puts after the handbook: from "## Task" up to "## Your reply".
const brief = (prompt: string) => {
  const from = prompt.indexOf("## Task (untrusted context)");
  const to = prompt.indexOf("## Your reply");
  return from < 0 ? undefined : prompt.slice(from, to < 0 ? undefined : to).trim();
};

const git = (mirror: string, ...args: string[]) => execFileSync("git", args, { cwd: mirror, encoding: "utf8", maxBuffer: 1 << 28 }).trim();

const declaresCheck = (mirror: string, base: string) => {
  try {
    const ev = parse(git(mirror, "show", `${base}:.aidenhq/computer.yaml`))?.evidence;
    return Boolean(ev?.typecheck || ev?.test);
  } catch {
    return false;
  }
};

// A small seeded generator (mulberry32): the draw is reproducible.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The first recorded job of each task, when it has a prompt, ran as an Engineer and finished: later jobs carry what the first one did. */
export function firstJobs(dir: string) {
  const earliest = new Map<string, { at: number; brief: string | undefined }>();
  for (const f of readdirSync(dir).filter((n) => /^\d{4}-\d\d-\d\d\.ndjson\.gz$/.test(n)).sort()) {
    for (const line of new TextDecoder().decode(Bun.gunzipSync(readFileSync(join(dir, f)))).split("\n")) {
      if (!line.includes('"coding"')) continue;
      const j = Job.safeParse(JSON.parse(line));
      const id = j.success ? j.data.input.identifier : undefined;
      if (!j.success || !id) continue;
      const have = earliest.get(id);
      if (have && have.at <= j.data.input.started_at) continue;
      const fits = j.data.input.profile === "engineer" && j.data.input.resumed === 0 && j.data.expected.state === "done";
      earliest.set(id, { at: j.data.input.started_at, brief: fits && j.data.input.prompt ? brief(j.data.input.prompt) : undefined });
    }
  }
  const first = new Map<string, { at: number; brief: string }>();
  for (const [id, e] of earliest) if (e.brief) first.set(id, { at: e.at, brief: e.brief });
  return first;
}

// `mirror` is a bare clone with every pull head fetched (`+refs/pull/*/head:refs/pull/*/head`).
// `declared` keeps only items whose base declares a check, as a session reads it from the base's `.aidenhq/computer.yaml`.
export function build(o: { dir: string; mirror: string; seed: number; dev: number; test: number; declared?: boolean }): Item[] {
  const jobs = firstJobs(o.dir);
  const prs = execFileSync("gh", ["api", "--paginate", `repos/${REPO}/pulls?state=all&per_page=100`, "--jq", '.[] | [.number, .head.ref, .state, (.merged_at != null)] | @tsv'], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n").filter(Boolean).map((l) => l.split("\t"));
  const candidates: Omit<Item, "stratum" | "split">[] = [];
  // A task whose agent filed exactly one PR, finished (merged or closed): that PR is the reference. Tasks with replacement PRs are left out.
  const perTask = new Map<string, string[][]>();
  for (const p of prs) {
    const id = /^agent\/(WOR-\d+)\//.exec(p[1] ?? "")?.[1];
    if (id) perTask.set(id, [...(perTask.get(id) ?? []), p]);
  }
  for (const [id, own] of perTask) {
    const [only] = own;
    const job = jobs.get(id);
    if (own.length !== 1 || !only || !job || only[2] !== "closed") continue;
    const [num = "", , , merged = ""] = only;
    const head = `refs/pull/${num}/head`;
    let commits: string[];
    try {
      commits = git(o.mirror, "rev-list", "--reverse", head, "^refs/heads/main").split("\n").filter(Boolean);
    } catch {
      continue;
    }
    // A clean single-branch history: no merge from main, a size a session can finish.
    if (commits.length === 0 || commits.length > 30 || git(o.mirror, "rev-list", "--merges", "--count", head, "^refs/heads/main") !== "0") continue;
    const first = commits[0] ?? "";
    let base: string;
    try {
      base = git(o.mirror, "rev-parse", `${first}^`);
    } catch {
      continue;
    }
    const stat = git(o.mirror, "diff", "--numstat", base, head).split("\n").filter(Boolean).map((l) => l.split("\t"));
    const changed = stat.reduce((n, [a = "0", r = "0"]) => n + (Number(a) || 0) + (Number(r) || 0), 0);
    if (stat.length === 0 || stat.length > 20 || changed < 5 || changed > 600) continue;
    if (o.declared && !declaresCheck(o.mirror, base)) continue;
    candidates.push({ id: `${id}`, identifier: id, pr: Number(num), merged: merged === "true", base, head: git(o.mirror, "rev-parse", head), brief: job.brief, changed, files: stat.length });
  }
  // Terciles of the pushed diff size; jobs on unmerged PRs stay in their natural share.
  const sorted = [...candidates].sort((a, b) => a.changed - b.changed);
  const third = (i: number) => Math.min(2, Math.floor((i * 3) / sorted.length));
  const strata = [0, 1, 2].map((s) => sorted.filter((_, i) => third(i) === s));
  const rand = rng(o.seed);
  const draw = <T>(xs: T[], n: number) =>
    xs
      .map((x) => ({ x, r: rand() }))
      .sort((a, b) => a.r - b.r)
      .slice(0, n)
      .map((e) => e.x);
  const items: Item[] = [];
  const per = (n: number) => [0, 1, 2].map((s) => Math.floor(n / 3) + (s < n % 3 ? 1 : 0));
  const [devQuota, testQuota] = [per(o.dev), per(o.test)];
  strata.forEach((pool, s) => {
    const need = (devQuota[s] ?? 0) + (testQuota[s] ?? 0);
    if (pool.length < need) throw new Error(`stratum ${s} has ${pool.length} candidates, ${need} are needed`);
  });
  const taken = new Set<string>();
  for (const [split, n] of [["dev", o.dev], ["test", o.test]] as const) {
    per(n).forEach((k, s) => {
      for (const c of draw((strata[s] ?? []).filter((c) => !taken.has(c.id)), k)) {
        taken.add(c.id);
        items.push({ ...c, stratum: s, split });
      }
    });
  }
  console.log(`first jobs ${jobs.size}, usable candidates ${candidates.length}, strata ${strata.map((s) => s.length).join("/")}`);
  return items;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { mirror: { type: "string" }, dev: { type: "string", default: "6" }, test: { type: "string", default: "24" }, seed: { type: "string", default: "20261207" }, declared: { type: "boolean" }, out: { type: "string" } } });
  if (!values.mirror) throw new Error("--mirror <bare clone of the product repo, with the pull heads fetched>");
  const seed = Number(values.seed);
  const items = build({ dir: STORE_DIR, mirror: values.mirror, seed, dev: Number(values.dev), test: Number(values.test), declared: values.declared === true });
  writeFileSync(values.out ?? join(STORE_DIR, "coding-eval-set.json"), JSON.stringify({ repo: REPO, seed, items }), { mode: 0o600 });
  const by = (split: string) => items.filter((i) => i.split === split);
  console.log(`dev ${by("dev").length}, test ${by("test").length}; test strata ${[0, 1, 2].map((s) => by("test").filter((i) => i.stratum === s).length).join("/")}; unmerged ${items.filter((i) => !i.merged).length}`);
}
