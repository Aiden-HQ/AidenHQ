// grype's failure detail: Node's execFile rejection carries stdout, stderr, the exit code and the signal, and the caller keeps only
// the message, so build that message from grype's own output, the exit status and the SBOM's size.
import { statSync } from "node:fs";

type GrypeExec = (sbomFile: string, timeoutMs: number) => Promise<string>;

// scan.ts records the wrapped message through a 300-character slice, so everything here fits that cap.
const MESSAGE_CAP = 300;
const MIN_RETRY_MS = 1_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function field(err: unknown, key: string): unknown {
  return isRecord(err) ? err[key] : undefined;
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[u]!}`;
}

/** The SBOM's size at the exact path grype was given; a /proc entry that is gone must not replace the grype failure. */
function sbomSize(file: string): number | null {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}

/**
 * The failure text failureReason groups on: the status and size first, then the stderr tail, so a 300-character slice keeps
 * the facts and only trims the tail. No "Command failed:" line: the first line has to be the diagnostic.
 */
function grypeFailureMessage(err: unknown, sizeBytes: number | null, attempt: number, note = ""): string {
  const code = field(err, "code");
  const signal = field(err, "signal");
  const status = code != null ? `exit code ${String(code)}` : typeof signal === "string" && signal ? `signal ${signal}` : "exit status unknown";
  const facts = `attempt ${attempt}/2 · ${status} · SBOM ${sizeBytes == null ? "size unknown" : formatBytes(sizeBytes)}${note ? ` · ${note}` : ""}`;
  const rawStderr = field(err, "stderr");
  const rawMessage = field(err, "message");
  const stderr = typeof rawStderr === "string" ? rawStderr.replace(/\s+/g, " ").trim() : "";
  const message = typeof rawMessage === "string" ? rawMessage.replace(/\s+/g, " ").trim() : "";
  const detail = stderr || (/^Command failed:/.test(message) ? "" : message);
  const label = stderr ? " · stderr: " : " · ";
  const room = MESSAGE_CAP - facts.length - label.length;
  if (!detail || room < 40) return facts.slice(0, MESSAGE_CAP);
  return facts + label + (detail.length > room ? `…${detail.slice(-(room - 1))}` : detail);
}

/** One grype invocation, retried once with the time left in its budget; a retry that cannot fit is skipped and said so. */
export async function grypeScan(sbomFile: string, budgetMs: number, exec: GrypeExec, now: () => number = Date.now): Promise<unknown> {
  const started = now();
  let stdout: string;
  try {
    stdout = await exec(sbomFile, budgetMs);
  } catch (first) {
    const left = budgetMs - (now() - started);
    if (left < MIN_RETRY_MS) throw new Error(grypeFailureMessage(first, sbomSize(sbomFile), 1, `retry skipped: ${Math.max(0, Math.round(left))} ms of the call budget left`));
    try {
      stdout = await exec(sbomFile, left);
    } catch (second) {
      throw new Error(grypeFailureMessage(second, sbomSize(sbomFile), 2));
    }
  }
  return JSON.parse(stdout);
}
