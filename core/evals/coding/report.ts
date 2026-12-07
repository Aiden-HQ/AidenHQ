// The coding eval's report: counts and medians per arm, the pre-registered rule's outcome, never text.
import { textFree } from "../report.ts";
import type { Graded } from "./judge.ts";

export const TIE = 2;
const median = (xs: readonly number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};
const round = (n: number, p = 4) => Math.round(n * 10 ** p) / 10 ** p;

type ArmReport = { arm: string; items: number; passes: number; statuses: Record<string, number>; median_cost_usd: number; median_wall_s: number; total_cost_usd: number; relaunched: number; ungraded_votes: number };

export function report(graded: readonly Graded[], items: readonly string[], tie = TIE) {
  const arms = [...new Set(graded.map((g) => g.arm))].sort();
  // A comparison needs both arms to have exactly one result per selected item.
  const wanted = [...items].sort().join();
  for (const arm of arms) {
    const got = graded.filter((x) => x.arm === arm).map((x) => x.id).sort().join();
    if (got !== wanted) throw new Error(`arm ${arm} has results for ${got.split(",").length} items, not exactly the ${items.length} selected`);
  }
  if (arms.length < 2) throw new Error("a comparison needs two arms");
  // No pick without check evidence: an item the session left `unverified` (no declared check at its base) has nothing the
  // grader did not decide alone, so a 0-0 comparison must not fall to the cost tie-break [R:core.evidence-bound].
  const unverified = graded.filter((x) => x.status === "unverified");
  if (unverified.length > 0) throw new Error(`no default without check evidence: ${unverified.length} item(s) are unverified; rerun with a declared check at every item base`);
  const detail = arms.map((arm) => {
    const g = graded.filter((x) => x.arm === arm);
    return { arm, cost: median(g.map((x) => x.costUsd)), wall: median(g.map((x) => x.wallMs / 1000)) };
  });
  const per: ArmReport[] = arms.map((arm) => {
    const g = graded.filter((x) => x.arm === arm);
    return {
      arm,
      items: g.length,
      passes: g.filter((x) => x.pass).length,
      statuses: Object.fromEntries([...new Set(g.map((x) => x.status))].sort().map((s) => [s, g.filter((x) => x.status === s).length])),
      median_cost_usd: round(median(g.map((x) => x.costUsd))),
      median_wall_s: round(median(g.map((x) => x.wallMs / 1000)), 1),
      total_cost_usd: round(g.reduce((n, x) => n + x.costUsd, 0), 2),
      relaunched: g.filter((x) => x.relaunches > 0).length,
      ungraded_votes: g.reduce((n, x) => n + x.ungraded, 0),
    };
  });
  // The pre-registered rule: more passes; within `tie`, the lower median cost per job, then the lower median wall time.
  const exact = new Map<string, { cost: number; wall: number }>(detail.map((d) => [d.arm, d]));
  const cheaper = (x: ArmReport, y: ArmReport) => (exact.get(x.arm)?.cost ?? 0) - (exact.get(y.arm)?.cost ?? 0) || (exact.get(x.arm)?.wall ?? 0) - (exact.get(y.arm)?.wall ?? 0);
  const [a, b] = [...per].sort((x, y) => y.passes - x.passes || cheaper(x, y));
  if (!a || !b) throw new Error("a comparison needs two arms");
  const byPasses = a.passes - b.passes > tie;
  const out = { arms: per, pick: byPasses ? a.arm : [a, b].sort(cheaper)[0]?.arm, decidedBy: byPasses ? "passes" : "cost, then wall time", tie };
  if (!textFree(out)) throw new Error("the report carries text: refusing to print it");
  return out;
}

// `bun evals/coding/report.ts --set … --split test --mirror … --out <dir>`: prints each arm's startup timing, then grades
// `<dir>/<arm>.json` (key on stdin) and writes `<dir>/graded.json` and `<dir>/report.json`. `--timing` prints the timing only
// (no key, no grading) and writes `<dir>/startup.json`.
if (import.meta.main) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { parseArgs } = await import("node:util");
  const { z } = await import("zod");
  const { evalModels } = await import("../run.ts");
  const { SetFile } = await import("./build-set.ts");
  const { grade } = await import("./judge.ts");
  const { PARTS, startupReport } = await import("./startup.ts");
  const { values } = parseArgs({ options: { set: { type: "string" }, split: { type: "string", default: "test" }, mirror: { type: "string" }, out: { type: "string" }, arms: { type: "string", default: "codex,claude" }, timing: { type: "boolean", default: false } } });
  if (!values.out) throw new Error("--out is required");
  const Span = z.number().nullable();
  const Startup = z.object({ toModelMs: Span, toToolMs: Span, toDoneMs: Span.default(null), parts: z.record(z.enum(PARTS), Span) }).nullable().default(null);
  const Run = z.object({ run: z.string(), records: z.array(z.looseObject({ id: z.string(), arm: z.string(), status: z.string(), commits: z.number(), diffstat: z.object({ files: z.number(), added: z.number(), removed: z.number() }), costUsd: z.number(), wallMs: z.number(), relaunches: z.number(), why: z.string().nullable(), startup: Startup, diff: z.string() })) });
  const files = (values.arms ?? "").split(",").map((a) => Run.parse(JSON.parse(readFileSync(join(values.out ?? "", `${a}.json`), "utf8"))));
  // Every arm file must come from one run.ts invocation: a stale file from another run would compare different configurations.
  if (new Set(files.map((f) => f.run)).size !== 1) throw new Error("the arm files come from different runs: run every arm in one invocation");
  const runs = files.flatMap((f) => f.records);
  // Startup timing needs no grading: printed first, so a run that cannot be picked from still reports it.
  const timing = startupReport(runs);
  writeFileSync(join(values.out, "startup.json"), JSON.stringify(timing, null, 2));
  console.log(JSON.stringify({ startup: timing }));
  if (values.timing) process.exit(0);
  if (!values.set || !values.mirror) throw new Error("--set --mirror --out are required");
  const key = (await Bun.stdin.text()).split("\n")[0]?.trim() ?? "";
  if (!key) throw new Error("the OpenRouter eval key comes on stdin");
  const items = SetFile.parse(JSON.parse(readFileSync(values.set, "utf8"))).items.filter((i) => i.split === values.split);
  const voters = await Promise.all([0, 1, 2].map((n) => evalModels({ key, cacheDir: join(values.out ?? "", "cache") }, `coding-judge-${n}`)));
  const graded = await grade(voters, { items, runs, mirror: values.mirror });
  for (const m of voters) m.close();
  writeFileSync(join(values.out, "graded.json"), JSON.stringify(graded));
  const r = report(graded, items.map((i) => i.id));
  writeFileSync(join(values.out, "report.json"), JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r));
  process.exit(0);
}
