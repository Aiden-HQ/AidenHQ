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

export type ArmReport = { arm: string; items: number; passes: number; statuses: Record<string, number>; median_cost_usd: number; median_wall_s: number; total_cost_usd: number; relaunched: number; ungraded_votes: number };

export function report(graded: readonly Graded[], tie = TIE) {
  const arms = [...new Set(graded.map((g) => g.arm))].sort();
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
  const ranked = [...per].sort((a, b) => b.passes - a.passes || a.median_cost_usd - b.median_cost_usd || a.median_wall_s - b.median_wall_s);
  const [a, b] = ranked;
  const decided = a && b && a.passes - b.passes > tie;
  const pick = !a ? undefined : !b || decided ? a.arm : [a, b].sort((x, y) => x.median_cost_usd - y.median_cost_usd || x.median_wall_s - y.median_wall_s)[0]?.arm;
  const out = { arms: per, pick, decidedBy: !a ? "none" : !b || decided ? "passes" : "cost, then wall time", tie };
  if (!textFree(out)) throw new Error("the report carries text: refusing to print it");
  return out;
}

// `bun evals/coding/report.ts --set … --split test --mirror … --out <dir>`: grades `<dir>/<arm>.json` (key on stdin) and writes
// `<dir>/graded.json` and `<dir>/report.json`.
if (import.meta.main) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { parseArgs } = await import("node:util");
  const { z } = await import("zod");
  const { evalModels } = await import("../run.ts");
  const { SetFile } = await import("./build-set.ts");
  const { grade } = await import("./judge.ts");
  const { values } = parseArgs({ options: { set: { type: "string" }, split: { type: "string", default: "test" }, mirror: { type: "string" }, out: { type: "string" }, arms: { type: "string", default: "codex,claude" } } });
  if (!values.set || !values.mirror || !values.out) throw new Error("--set --mirror --out are required");
  const key = (await Bun.stdin.text()).split("\n")[0]?.trim() ?? "";
  if (!key) throw new Error("the OpenRouter eval key comes on stdin");
  const items = SetFile.parse(JSON.parse(readFileSync(values.set, "utf8"))).items.filter((i) => i.split === values.split);
  const Run = z.array(z.looseObject({ id: z.string(), arm: z.enum(["codex", "claude"]), status: z.string(), commits: z.number(), diffstat: z.object({ files: z.number(), added: z.number(), removed: z.number() }), costUsd: z.number(), wallMs: z.number(), relaunches: z.number(), why: z.string().nullable(), diff: z.string() }));
  const runs = (values.arms ?? "").split(",").flatMap((a) => Run.parse(JSON.parse(readFileSync(join(values.out ?? "", `${a}.json`), "utf8"))));
  const models = await evalModels({ key, cacheDir: join(values.out, "cache") }, "coding-judge");
  const graded = await grade(models, { items, runs, mirror: values.mirror });
  models.close();
  writeFileSync(join(values.out, "graded.json"), JSON.stringify(graded));
  const r = report(graded);
  writeFileSync(join(values.out, "report.json"), JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r));
  process.exit(0);
}
