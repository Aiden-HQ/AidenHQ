// The security-scan recipe: match an SBOM batch against grype's vulnerability database and write one result file, which
// the module's `security_record_scan` settles. It holds no credential and writes nothing but that file. The inventory
// itself (syft over the host, each running image and each repo) is the step before it and fills SBOM_DIR.
//   SBOM_DIR      the batch directory (targets.tsv and one SBOM per target), default /sbom/current
//   AIDENHQ_SPEC  { target }: the name the check's one repo goes by in the findings (repo:product, repo:instance, app:<name>)
// A pass's findings run to tens of megabytes, past what a check's result file may hold: the pass is written gzipped and
// base64 as the check's kept file (/aidenhq-out/keep), and the result file (which the receipt signs) holds its digest.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { readSbomBatch, type Batch } from "./batch.ts";
import { mergeRow, parseGrype, type Finding } from "./grype.ts";
import { grypeScan, updateDb } from "./grype-run.ts";
import { fetchFeed, parseFeed, type Briefing } from "./zerowire.ts";

const run = promisify(execFile);
const GRYPE_MS = 45 * 60_000;
// The named volume every cached check mounts.
const CACHE_ROOT = "/aidenhq-cache";
// grype's db.cache-dir root (`<root>/6/vulnerability.db`).
const DB_CACHE = `${CACHE_ROOT}/grype/db`;
// Grype reads `.grype.yaml` and `.grype/config.yaml` from its working directory: run it in the module's own recipe folder,
// never the scanned repo.
const GRYPE_CWD = "/aidenhq-judge";
// The check's own deadline is 180 minutes, counted from the process start (the database update and the feed count too): stop
// starting targets after 150, and name the rest so they stay unverified. The last 10 minutes are for writing the result.
const CUTOFF_MS = 150 * 60_000;
const DEADLINE_MS = 170 * 60_000;

type TargetResult = { target: string; error?: string; outOfScope?: string; commit?: string; findings?: Finding[] };
export type Result = { finishedAt: string | null; imagesComplete: boolean; targets: TargetResult[]; zerowire: Briefing[] };
export type Deps = { grype(file: string, timeoutMs: number): Promise<unknown>; now(): number };

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The environment both `grype db update` and its scans run with: no implicit updates, and the shared DB cache. */
export function grypeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GRYPE_DB_AUTO_UPDATE: "false", GRYPE_CHECK_FOR_APP_UPDATE: "false", GRYPE_DB_CACHE_DIR: DB_CACHE };
}

/** Run options for one grype call: the trusted environment and working directory, and its time and output bounds. */
export function grypeOptions(env: NodeJS.ProcessEnv, timeoutMs: number, maxBuffer: number): { env: NodeJS.ProcessEnv; cwd: string; timeout: number; maxBuffer: number } {
  return { env: grypeEnv(env), cwd: GRYPE_CWD, timeout: timeoutMs, maxBuffer };
}

// One box at a time cleans leftovers and updates the DB: an update activates by replacing the active DB dir, so two at
// once would race. The lock is a file the boxes hold with flock(2), released when the holder closes it or dies.
const CACHE_LOCK_FILE = "grype-update.lock";
const CACHE_LOCK_POLL_MS = 1_000;
const CACHE_LOCK_WAIT_MS = 45 * 60_000;
const LOCK_EX = 2;
const LOCK_NB = 4;
const openLibc = () => dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
let libc: ReturnType<typeof openLibc> | null = null;

/** Runs `fn` holding an exclusive flock on the shared cache's lock file, so cleanup and database updates from different boxes never overlap. */
export async function withCacheLock<T>(dir: string, fn: () => Promise<T>, o: { waitMs?: number; pollMs?: number } = {}): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, CACHE_LOCK_FILE), "a", 0o600);
  try {
    libc ??= openLibc();
    const waitMs = o.waitMs ?? CACHE_LOCK_WAIT_MS;
    const end = Date.now() + waitMs;
    while (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (Date.now() >= end) throw new Error(`the shared scan cache is busy: another check held its lock for ${Math.round(waitMs / 60_000)} min`);
      await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? CACHE_LOCK_POLL_MS));
    }
    return await fn();
  } finally {
    closeSync(fd);
  }
}

/** Removes temp dirs a killed update left; call under the cache lock, so no other box's update is running. */
export function cleanLeftoverDownloads(dir = DB_CACHE): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith("grype-db-download")) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch {
      // Best effort: a leftover dir must never fail the scan.
    }
  }
}

/** One target's members (a target can list several SBOMs) reconciled as one inventory: a failed member leaves the target unverified. */
async function scanTarget(members: Batch["targets"], d: Deps, left: () => number): Promise<TargetResult> {
  const first = members[0];
  if (!first) throw new Error("a target has at least one member");
  const outOfScope = members.find((t) => t.outOfScope)?.outOfScope;
  const commit = members.find((t) => t.commit)?.commit;
  const base = { target: first.target, ...(commit ? { commit } : {}) };
  if (outOfScope) return { ...base, outOfScope };
  const byKey = new Map<string, Finding>();
  for (const t of members) {
    if (t.error || !t.file) return { ...base, error: `host could not inventory ${first.target}: ${t.error ?? "no SBOM"}` };
    // The whole group must fit: a call started with too little left would be cut off and its members discarded.
    if (left() < 1_000) return { ...base, error: `SBOM group for ${first.target} ran past the pass's deadline; it is retried whole next pass` };
    try {
      for (const f of parseGrype(first.target, await d.grype(t.file, Math.min(GRYPE_MS, left())))) {
        const k = `${f.package}|${f.version}|${f.vuln_id}`;
        const prev = byKey.get(k);
        byKey.set(k, prev ? mergeRow(prev, f) : f);
      }
    } catch (err) {
      return { ...base, error: `grype on ${first.target}: ${message(err)}` };
    }
  }
  return { ...base, findings: [...byKey.values()] };
}

/** The batch with its repo target (the host's `repo:<owner/name>`) under the name the findings keep it by. */
export function relabel(batch: Batch, repoTarget: string): Batch {
  return { ...batch, targets: batch.targets.map((t) => (t.target.startsWith("repo:") ? { ...t, target: repoTarget } : t)) };
}

/** What the pass writes: the kept file (the pass, gzipped, base64) and the result the receipt signs (its digest, so the module checks the kept file against it). */
export function packResult(result: Result): { keep: string; result: { sha256: string; bytes: number; finishedAt: string | null; imagesComplete: boolean; targets: number } } {
  const keep = gzipSync(JSON.stringify(result)).toString("base64");
  return { keep, result: { sha256: createHash("sha256").update(keep).digest("hex"), bytes: keep.length, finishedAt: result.finishedAt, imagesComplete: result.imagesComplete, targets: result.targets.length } };
}

export async function scanBatch(batch: Batch, d: Deps, o: { briefings?: Briefing[]; startedAt?: number } = {}): Promise<Result> {
  const briefings = o.briefings ?? [];
  const start = o.startedAt ?? d.now();
  const groups = new Map<string, Batch["targets"]>();
  for (const t of batch.targets) groups.set(t.target, [...(groups.get(t.target) ?? []), t]);
  const targets: TargetResult[] = [];
  for (const [target, members] of groups) {
    if (d.now() - start > CUTOFF_MS) {
      targets.push({ target, error: `host could not inventory ${target}: not reached before the pass's deadline` });
      continue;
    }
    targets.push(await scanTarget(members, d, () => DEADLINE_MS - (d.now() - start)));
  }
  return { finishedAt: batch.finishedAt ? batch.finishedAt.toISOString() : null, imagesComplete: batch.imagesComplete, targets, zerowire: briefings };
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  await withCacheLock(CACHE_ROOT, async () => {
    cleanLeftoverDownloads();
    await updateDb((timeoutMs) => run("grype", ["db", "update"], grypeOptions(process.env, timeoutMs, 16 * 1024 * 1024)));
  });
  const spec: unknown = JSON.parse(readFileSync(process.env.AIDENHQ_SPEC ?? "/aidenhq-out/spec.json", "utf8"));
  const target = typeof spec === "object" && spec !== null && "target" in spec ? spec.target : undefined;
  if (typeof target !== "string" || !target) throw new Error("the scan's spec names no target");
  const batch = relabel(readSbomBatch(process.env.SBOM_DIR ?? "/sbom/current"), target);
  try {
    // The feed is its own pass: an outage there never fails the CVE scan.
    const briefings = await fetchFeed().then(parseFeed).catch((err: unknown) => {
      console.error(`zero wire pass failed: ${message(err)}`);
      return [];
    });
    // No -q: grype logs its own errors to stderr only while logging is on, and a failure is told from them; the report is stdout.
    const exec = async (file: string, timeoutMs: number): Promise<string> => (await run("grype", [`sbom:${file}`, "-o", "json"], grypeOptions(process.env, timeoutMs, 512 * 1024 * 1024))).stdout;
    const grype = (file: string, timeoutMs: number): Promise<unknown> => grypeScan(file, timeoutMs, exec);
    const packed = packResult(await scanBatch(batch, { grype, now: Date.now }, { briefings, startedAt }));
    writeFileSync("/aidenhq-out/keep", packed.keep);
    writeFileSync(process.env.AIDENHQ_RESULT ?? "/aidenhq-out/result.json", JSON.stringify(packed.result));
  } finally {
    batch.close?.();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    // Bun prints source context before an uncaught message; the receipt keeps only the log's tail, so print the message alone.
    console.error(message(err));
    process.exitCode = 1;
  }
}
