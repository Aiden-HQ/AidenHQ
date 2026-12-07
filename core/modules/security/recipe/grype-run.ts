// One grype call over one SBOM: retried once within its budget, and a failure says what grype said. Node's
// execFile rejection carries stderr, the exit code and the signal; the message is built from them and the SBOM's size, facts
// first, so scan.ts's 300-character slice keeps them and trims only the stderr tail.
import { statSync } from "node:fs";

export type GrypeExec = (file: string, timeoutMs: number) => Promise<string>;

const CAP = 300;
const MIN_RETRY_MS = 1_000;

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

/** `attempt N/2 · exit code X · SBOM <size>[ · note][ · stderr: <tail>]`, at most 300 characters. */
export function failureMessage(err: unknown, file: string, attempt: number, note = ""): string {
  const code = field(err, "code");
  const signal = field(err, "signal");
  const status = typeof code === "number" ? `exit code ${code}` : typeof signal === "string" && signal ? `signal ${signal}` : "exit status unknown";
  const facts = `attempt ${attempt}/2 · ${status} · SBOM ${size(file)}${note ? ` · ${note}` : ""}`;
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

/** grype's JSON report for `file`; one failure is retried with what is left of the budget, and a retry that can't fit is said. */
export async function grypeScan(file: string, budgetMs: number, exec: GrypeExec, now: () => number = Date.now): Promise<unknown> {
  const started = now();
  let stdout: string;
  try {
    stdout = await exec(file, budgetMs);
  } catch (first) {
    const left = budgetMs - (now() - started);
    if (left < MIN_RETRY_MS) throw new Error(failureMessage(first, file, 1, `retry skipped: ${Math.max(0, Math.round(left))} ms of the call budget left`));
    try {
      stdout = await exec(file, left);
    } catch (second) {
      throw new Error(failureMessage(second, file, 2));
    }
  }
  return JSON.parse(stdout);
}
