import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { Workload } from "./cases.ts";
import { textFree, type Report } from "./report.ts";
import { ADMIN_URL, evalKey, runEval, STORE_DIR } from "./run.ts";

// The parity run (phase 8): `bun run evals/parity.ts --manifest <fixtures-manifest.json> --release <sha> [--out <file>]`.
// It checks every manifest file's sha256 before any model call (a changed or missing file is the only non-zero exit), runs each
// workload's eval on the manifest's files, and writes one JSON of verdicts, coverage and cost. A workload that fails or has too
// little data is reported, never blocks. The JSON carries no text.

const Manifest = z.object({
  frozen_at: z.string(),
  first_tape_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  days: z
    .array(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), file: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), records_by_flow: z.record(z.string(), z.number()) }))
    .min(1),
});
type Manifest = z.infer<typeof Manifest>;
type Files = { day: string; path: string }[];
type Window = { from: string; to: string };

/** A workload with an eval, or one reported `unavailable` until the harness it needs is on main: adding one is one entry. */
type ParityWorkload = { name: string; eval: Workload } | { name: string; unavailable: string };
const WORKLOADS: ParityWorkload[] = [
  { name: "intake", eval: "intake" },
  { name: "aiden", eval: "aiden" },
  { name: "coding", unavailable: "the phase 6 coding harness is not on main" },
  { name: "review", unavailable: "the new-core review module is not on main" },
];

type WorkloadResult =
  | { verdict: "pass" | "fail" | "insufficient"; failed: string[]; coverage: { eligible: number; covered: number; rate: number }; calls_per_case: number; usd_per_case: number; baseline_usd_per_case: number; model: string; effort: string; days: number }
  | { verdict: "unavailable" | "error"; why: string };
type ParityReport = { release: string; manifest_sha256: string; frozen_at: string; window: Window; workloads: Record<string, WorkloadResult> };

/** Runs one eval workload on the manifest's files; injectable so the flow test needs no model or Postgres. */
type RunWorkload = (workload: Workload, files: Files, window: Window) => Promise<Report | undefined>;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Reads the manifest and checks every file against its sha256: the first changed or missing file throws, naming it. */
export function verifyManifest(manifestPath: string, store: string): { manifest: Manifest; manifestSha: string; files: Files } {
  const raw = readFileSync(manifestPath);
  const manifest = Manifest.parse(JSON.parse(raw.toString("utf8")));
  const files = manifest.days.map((d) => ({ day: d.day, path: isAbsolute(d.file) ? d.file : join(store, d.file) }));
  manifest.days.forEach((d, i) => {
    const path = files[i]?.path ?? "";
    if (!existsSync(path)) throw new Error(`fixture missing: ${d.file}`);
    if (sha256(readFileSync(path)) !== d.sha256) throw new Error(`fixture changed: ${d.file} does not match its sha256`);
  });
  return { manifest, manifestSha: sha256(raw), files };
}

function resultOf(r: Report): WorkloadResult {
  return {
    verdict: r.score.verdict,
    failed: r.score.failed,
    coverage: { eligible: r.coverage.eligible, covered: r.coverage.covered, rate: r.coverage.rate },
    calls_per_case: r.cost.calls_per_case,
    usd_per_case: r.cost.usd_per_case,
    baseline_usd_per_case: r.baseline.usd_per_case,
    model: r.model,
    effort: r.effort,
    days: r.window.days,
  };
}

export async function parity(o: { manifest: string; release: string; store?: string; from?: string; to?: string; run: RunWorkload }): Promise<ParityReport> {
  const { manifest, manifestSha, files } = verifyManifest(o.manifest, o.store ?? STORE_DIR);
  // Tapes exist from `first_tape_day`; earlier days only seed the open tasks the window starts from.
  const window = { from: o.from ?? manifest.first_tape_day, to: o.to ?? manifest.days.map((d) => d.day).reduce((a, b) => (a > b ? a : b)) };
  const workloads: Record<string, WorkloadResult> = {};
  for (const w of WORKLOADS) {
    if ("unavailable" in w) {
      workloads[w.name] = { verdict: "unavailable", why: w.unavailable };
      continue;
    }
    try {
      const report = await o.run(w.eval, files, window);
      workloads[w.name] = report ? resultOf(report) : { verdict: "error", why: "the eval returned no report" };
    } catch (e) {
      // A run that cannot finish is a result too (too few recorded days, no eval key), never an exit code. The report names a fixed
      // code; the cause goes to stderr only, because an error can quote the input it choked on.
      console.error(`${w.name}: ${e instanceof Error ? e.message : String(e)}`);
      workloads[w.name] = { verdict: "error", why: "the eval did not finish, see the run's stderr" };
    }
  }
  const out = { release: o.release, manifest_sha256: manifestSha, frozen_at: manifest.frozen_at, window, workloads };
  if (!textFree(out)) throw new Error("the parity report carries text: refusing to write it");
  return out;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { manifest: { type: "string" }, release: { type: "string" }, out: { type: "string" }, store: { type: "string" }, from: { type: "string" }, to: { type: "string" }, concurrency: { type: "string" } } });
  if (!values.manifest || !values.release) throw new Error("--manifest <path> --release <sha>");
  const store = values.store ?? STORE_DIR;
  try {
    verifyManifest(values.manifest, store);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  const report = await parity({
    manifest: values.manifest,
    release: values.release,
    store,
    ...(values.from ? { from: values.from } : {}),
    ...(values.to ? { to: values.to } : {}),
    // The key is read inside the workload run, after the fixtures are verified: a changed file stops everything first, and a key
    // problem is reported per workload like any other run that cannot finish.
    run: async (workload, files, window) =>
      (await runEval({ workload, ...window, files, adminUrl: ADMIN_URL, key: evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]), cacheDir: join(STORE_DIR, "eval-cache"), ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}) }))[0],
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, json, { mode: 0o600 });
  }
  console.log(json);
}
