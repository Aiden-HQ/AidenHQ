import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  { name: "intake", unavailable: "Intake's replay is not on box runs yet" },
  { name: "aiden", eval: "aiden" },
  { name: "coding", unavailable: "the phase 6 coding harness is not on main" },
  { name: "review", unavailable: "no recorded review runs yet: phase 8 captures them" },
];

type WorkloadResult =
  | { verdict: "pass" | "fail" | "insufficient"; failed: string[]; coverage: { eligible: number; covered: number; rate: number; rate_strict: number }; calls_per_case: number; usd_per_case: number; baseline_usd_per_case: number; model: string; effort: string; days: number }
  | { verdict: "unavailable" | "error"; why: string };
type ParityReport = { release: string; manifest_sha256: string; frozen_at: string; window: Window; workloads: Record<string, WorkloadResult> };

/** Runs one eval workload on the manifest's files; injectable so the flow test needs no model or Postgres. */
type RunWorkload = (workload: Workload, files: Files, window: Window) => Promise<Report | undefined>;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

class FixtureError extends Error {}

/**
 * Reads the manifest and checks every file against its sha256: the first changed or missing file throws a FixtureError naming it.
 * The verified bytes are written to a private snapshot, so the workloads replay exactly what was hashed even if a file is replaced later.
 */
function verifyManifest(manifestPath: string, store: string): { manifest: Manifest; manifestSha: string; files: Files; dir: string } {
  const raw = readFileSync(manifestPath);
  const manifest = Manifest.parse(JSON.parse(raw.toString("utf8")));
  const dir = mkdtempSync(join(tmpdir(), "parity-fixtures-"));
  try {
    const files = manifest.days.map((d) => {
      const path = isAbsolute(d.file) ? d.file : join(store, d.file);
      if (!existsSync(path)) throw new FixtureError(`fixture missing: ${d.file}`);
      const bytes = readFileSync(path);
      if (sha256(bytes) !== d.sha256) throw new FixtureError(`fixture changed: ${d.file} does not match its sha256`);
      const copy = join(dir, `${d.day}.ndjson.gz`);
      writeFileSync(copy, bytes, { mode: 0o600 });
      return { day: d.day, path: copy };
    });
    return { manifest, manifestSha: sha256(raw), files, dir };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function resultOf(r: Report): WorkloadResult {
  return {
    verdict: r.score.verdict,
    failed: r.score.failed,
    coverage: { eligible: r.coverage.eligible, covered: r.coverage.covered, rate: r.coverage.rate, rate_strict: r.coverage.rate_strict },
    calls_per_case: r.cost.calls_per_case,
    usd_per_case: r.cost.usd_per_case,
    baseline_usd_per_case: r.baseline.usd_per_case,
    model: r.model,
    effort: r.effort,
    days: r.window.days,
  };
}

export async function parity(o: { manifest: string; release: string; store?: string; from?: string; to?: string; run: RunWorkload }): Promise<ParityReport> {
  const { manifest, manifestSha, files, dir } = verifyManifest(o.manifest, o.store ?? STORE_DIR);
  try {
    return await report(o, manifest, manifestSha, files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function report(o: { release: string; from?: string; to?: string; run: RunWorkload }, manifest: Manifest, manifestSha: string, files: Files): Promise<ParityReport> {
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
      // A run that cannot finish is a result too (too few recorded days, no eval key), never an exit code. Only the error's class is
      // logged: a provider's message can quote the recorded task it choked on.
      console.error(`${w.name}: ${e instanceof Error ? e.name : "error"}`);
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
  // Read inside the first workload run, after the fixtures are verified: a changed file stops everything first, and a key problem
  // is reported per workload like any other run that cannot finish. The key reader's own message names only a file, so it is shown.
  let key: string | undefined;
  const runWith = (workload: Workload, files: Files, window: Window) => {
    if (!key) {
      try {
        key = evalKey(process.env["OPENROUTER_EVAL_KEY_FILE"]);
      } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        throw new Error("no eval key", { cause: e });
      }
    }
    return runEval({ workload, ...window, files, adminUrl: ADMIN_URL, key, cacheDir: join(STORE_DIR, "eval-cache"), ...(values.concurrency ? { concurrency: Number(values.concurrency) } : {}) });
  };
  try {
    const out = await parity({
      manifest: values.manifest,
      release: values.release,
      ...(values.store ? { store: values.store } : {}),
      ...(values.from ? { from: values.from } : {}),
      ...(values.to ? { to: values.to } : {}),
      run: async (workload, files, window) => (await runWith(workload, files, window))[0],
    });
    const json = `${JSON.stringify(out, null, 2)}\n`;
    if (values.out) {
      mkdirSync(dirname(values.out), { recursive: true });
      writeFileSync(values.out, json, { mode: 0o600 });
    }
    console.log(json);
  } catch (e) {
    if (!(e instanceof FixtureError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
