// One grype call (an SBOM scan or the database update), retried once within its budget; a failure carries stderr, the exit
// code, the signal and the call's subject, facts first, so scan.ts's 300-character slice keeps them and trims stderr.
import { statSync } from "node:fs";

// A check's receipt keeps 300 characters of `scan-repo failed (exit N): <message>`, the longest check prefix and a
// three-digit exit code taking 29; leaving that room keeps the whole message, stderr tail included, in the receipt.
const CAP = 271;
const MIN_RETRY_MS = 1_000;
// The ~4 GB DB takes ~21 min to unpack on 4 CPUs; 45 minutes covers a 2-CPU check box and still leaves over 100 min of the scan check's 180.
const DB_UPDATE_MS = 45 * 60_000;

const field = (err: unknown, key: string): unknown => (typeof err === "object" && err !== null ? Reflect.get(err, key) : undefined);

function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

// The size at the exact path grype was given; a stat that fails never replaces grype's own failure.
function size(file: string): string {
  try {
    return bytes(statSync(file).size);
  } catch {
    return "size unknown";
  }
}

// execFile's timeout kills the child and reports its default SIGTERM; the kill flag names the timeout as the cause.
function status(err: unknown): string {
  const code = field(err, "code");
  if (typeof code === "number") return `exit code ${code}`;
  if ((code === null || code === undefined) && field(err, "killed") === true) return "timed out";
  const signal = field(err, "signal");
  return typeof signal === "string" && signal ? `signal ${signal}` : "exit status unknown";
}

/** `attempt N/2 · exit code X · <subject>[ · note][ · stderr: <tail>]`, at most 271 characters. */
export function failureMessage(err: unknown, subject: string, attempt: number, note = ""): string {
  const facts = `attempt ${attempt}/2 · ${status(err)} · ${subject}${note ? ` · ${note}` : ""}`;
  const raw = (k: string) => (typeof field(err, k) === "string" ? String(field(err, k)).replace(/\s+/g, " ").trim() : "");
  const stderr = raw("stderr");
  const message = raw("message");
  // "Command failed: <argv>" names the call, not the cause: never the detail.
  const detail = stderr || (/^Command failed:/.test(message) ? "" : message);
  const label = stderr ? " · stderr: " : " · ";
  const room = CAP - facts.length - label.length;
  if (!detail || room < 40) return facts.slice(0, CAP);
  return facts + label + (detail.length > room ? `…${detail.slice(-(room - 1))}` : detail);
}

/** Runs `call` within `budgetMs`; one failure is retried with what is left of the budget, and a retry that can't fit is said. */
async function retryOnce<T>(subject: string, budgetMs: number, call: (timeoutMs: number) => Promise<T>, now: () => number): Promise<T> {
  const started = now();
  try {
    return await call(budgetMs);
  } catch (first) {
    const left = budgetMs - (now() - started);
    if (left < MIN_RETRY_MS) throw new Error(failureMessage(first, subject, 1, `retry skipped: ${Math.max(0, Math.round(left))} ms of the call budget left`));
    try {
      return await call(left);
    } catch (second) {
      throw new Error(failureMessage(second, subject, 2));
    }
  }
}

/** `grype db update` inside its budget: one transient failure is retried, and a final failure keeps the cause in its message. */
export async function updateDb(exec: (timeoutMs: number) => Promise<unknown>, budgetMs = DB_UPDATE_MS, now: () => number = Date.now): Promise<void> {
  await retryOnce("grype db update", budgetMs, exec, now);
}

/** grype's JSON report for `file`; one failure is retried with what is left of the budget, and a retry that can't fit is said. */
export async function grypeScan(file: string, budgetMs: number, exec: (file: string, timeoutMs: number) => Promise<string>, now: () => number = Date.now): Promise<unknown> {
  return JSON.parse(await retryOnce(`SBOM ${size(file)}`, budgetMs, (timeoutMs) => exec(file, timeoutMs), now));
}
