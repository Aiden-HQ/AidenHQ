// End-to-end runtime timing per harness, on a throwaway VM like the coding eval (README.md): each run is a `code_session` from a
// scripted parent (the agent's whole runtime, started from its task), timed from the call to box start, harness ready, first
// model call, first tool call and done (startup.ts). Two tasks: a trivial one on a tiny repo made here, and a recorded Fleet
// Steward job prompt on the product repo. "Pre-booted" (a box booted at task creation) is derived: each total minus the run's
// pickup, container start and repo sync. Prints and writes `<out>/runtime-timing.json`: median and p90 per arm, task and
// condition; nothing is graded. The OpenRouter key comes on stdin and is held in memory only.
//
//   cat <eval key> | bun evals/coding/runtime-timing.ts --mirror aidenhq.git --steward steward.json --image <tag> --out out-rt
//
// `--steward` is a JSON file `{ "brief": "<the recorded job prompt>", "base": "<a commit of the mirror>" }`; it never leaves the
// VM. `--arms codex,pi` (default), `--runs 10`, `--concurrency 4` (runs share the VM like a busy install; 1 for an idle one).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { Item } from "./build-set.ts";
import { ARMS, runArm, type Arm, type ItemRun } from "./run.ts";
import { stat, type Startup, type Stat } from "./startup.ts";

const TRIVIAL = "List the files in this repository and say how many there are. Change nothing.";
const sh = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => execFileSync("git", args, { cwd, encoding: "utf8", ...(env ? { env: { ...process.env, ...env } } : {}) }).trim();

/** One bare repo holding the Steward base (from the product mirror) and a tiny repo's one commit: runArm cuts every item from it. */
function mirrorWith(product: string, stewardBase: string): { mirror: string; tiny: string } {
  const dir = mkdtempSync(join(tmpdir(), "runtime-timing-"));
  const mirror = join(dir, "mirror.git");
  sh(["init", "-q", "--bare", "-b", "main", mirror], dir);
  sh(["fetch", "-q", "--no-tags", resolve(product), `${stewardBase}:refs/heads/steward`], mirror);
  const work = join(dir, "tiny");
  sh(["init", "-q", "-b", "main", work], dir);
  for (const [f, body] of [["README.md", "# tiny\n"], ["main.ts", 'console.log("hi");\n'], ["package.json", '{"name":"tiny"}\n']] as const) writeFileSync(join(work, f), body);
  const id = { GIT_AUTHOR_NAME: "eval", GIT_AUTHOR_EMAIL: "eval@example.invalid", GIT_COMMITTER_NAME: "eval", GIT_COMMITTER_EMAIL: "eval@example.invalid" };
  sh(["add", "-A"], work);
  sh(["commit", "-q", "-m", "tiny"], work, id);
  sh(["push", "-q", mirror, "main:refs/heads/tiny"], work);
  return { mirror, tiny: sh(["rev-parse", "HEAD"], work) };
}

const item = (id: string, base: string, brief: string): Item => ({ id, identifier: id, pr: 0, merged: false, base, head: base, brief, changed: 0, files: 0, stratum: 0, split: "test" });

// The five boundaries, from one run's startup. Pre-booted drops the parts a box booted at task creation has already done.
const BOUNDS = ["box", "ready", "model", "tool", "done"] as const;
function bounds(s: Startup, preBooted: boolean): Record<(typeof BOUNDS)[number], number | null> {
  const p = s.parts;
  const sum = (...xs: (number | null)[]) => (xs.some((x) => x === null) ? null : xs.reduce<number>((n, x) => n + (x ?? 0), 0));
  // The box itself was up before the event, its repo synced.
  const saved = preBooted ? sum(p.pickup, p.container, p.repo) : 0;
  const less = (v: number | null) => (v === null || saved === null ? null : v - saved);
  return { box: preBooted ? p.admit : sum(p.admit, p.pickup, p.container), ready: less(sum(p.admit, p.pickup, p.container, p.repo, p.prep, p.boot)), model: less(s.toModelMs), tool: less(s.toToolMs), done: less(s.toDoneMs) };
}

type Row = { arm: string; task: string; condition: string; runs: number; untimed: number } & Record<(typeof BOUNDS)[number], Stat>;
export function table(records: readonly Pick<ItemRun, "id" | "arm" | "startup">[]): Row[] {
  const rows: Row[] = [];
  for (const arm of [...new Set(records.map((r) => r.arm))].sort()) {
    for (const task of ["trivial", "steward"]) {
      const runs = records.filter((r) => r.arm === arm && r.id.startsWith(`${task}-`));
      const timed = runs.flatMap((r) => (r.startup ? [r.startup] : []));
      for (const preBooted of [false, true]) {
        const b = timed.map((s) => bounds(s, preBooted));
        const of = (k: (typeof BOUNDS)[number]) => stat(b.map((x) => x[k]).filter((v): v is number => v !== null));
        rows.push({ arm, task, condition: preBooted ? "pre-booted (derived)" : "cold", runs: runs.length, untimed: runs.length - timed.length, box: of("box"), ready: of("ready"), model: of("model"), tool: of("tool"), done: of("done") });
      }
    }
  }
  return rows;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { mirror: { type: "string" }, steward: { type: "string" }, image: { type: "string" }, out: { type: "string" }, arms: { type: "string", default: "codex,pi" }, runs: { type: "string", default: "10" }, concurrency: { type: "string", default: "4" }, "timeout-min": { type: "string", default: "25" } } });
  if (!values.mirror || !values.steward || !values.image || !values.out) throw new Error("--mirror --steward --image --out are required");
  const key = (await Bun.stdin.text()).split("\n")[0]?.trim() ?? "";
  if (!key) throw new Error("the OpenRouter eval key comes on stdin");
  const steward = z.object({ brief: z.string().min(1), base: z.string().min(1) }).parse(JSON.parse(readFileSync(values.steward, "utf8")));
  const stewardBase = execFileSync("git", ["rev-parse", "--verify", `${steward.base}^{commit}`], { cwd: values.mirror, encoding: "utf8" }).trim();
  const { mirror, tiny } = mirrorWith(values.mirror, stewardBase);
  const n = Number(values.runs);
  const pad = (i: number) => String(i + 1).padStart(2, "0");
  // Alternating tasks, so neither one always meets a busier VM.
  const items = Array.from({ length: n }, (_, i) => [item(`trivial-${pad(i)}`, tiny, TRIVIAL), item(`steward-${pad(i)}`, stewardBase, steward.brief)]).flat();
  const run = randomUUID();
  const records: ItemRun[] = [];
  for (const arm of (values.arms ?? "").split(",")) {
    if (!ARMS.includes(arm as Arm)) throw new Error(`unknown arm ${arm}`);
    records.push(...(await runArm({ run, arm: arm as Arm, items, mirror, image: values.image, key, concurrency: Number(values.concurrency), timeoutMin: Number(values["timeout-min"]), out: values.out })));
  }
  const rows = table(records);
  writeFileSync(join(values.out, "runtime-timing.json"), JSON.stringify({ run, image: values.image, concurrency: Number(values.concurrency), rows }, null, 2));
  // Each boundary as "median / p90" seconds from the call.
  console.table(rows.map((r) => ({ arm: r.arm, task: r.task, condition: r.condition, runs: r.runs, untimed: r.untimed, ...Object.fromEntries(BOUNDS.map((k) => [k, `${r[k].median_s} / ${r[k].p90_s} s`])) })));
  process.exit(0);
}
