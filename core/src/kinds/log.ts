import { maskLog } from "./secrets.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

// A field named for a credential is never printed, whatever its value looks like.
const SECRET_KEY = /token|secret|password|passwd|authorization|api[_-]?key|credential|cookie|private[_-]?key|bearer/i;
const DEPTH = 5;

// An Error as text: its masked stack, its `code` and its causes (a refused connection and a reset look alike without them).
function errorText(e: Error, depth: number): string {
  const code = "code" in e && (typeof e.code === "string" || typeof e.code === "number") ? ` [code ${String(e.code)}]` : "";
  const cause = e.cause === undefined || depth <= 0 ? "" : `\ncaused by: ${e.cause instanceof Error ? errorText(e.cause, depth - 1) : maskLog(String(e.cause))}`;
  return `${maskLog(e.stack ?? e.message)}${code}${cause}`;
}

// A copy of a logged value with strings masked as a log line is, Errors as text, and credential-named fields left out, to DEPTH levels.
function masked(v: unknown, depth = DEPTH): unknown {
  if (typeof v === "string") return maskLog(v);
  if (v instanceof Error) return errorText(v, 3);
  if (depth <= 0) return typeof v === "object" && v !== null ? "[deep]" : v;
  if (Array.isArray(v)) return v.map((x) => masked(x, depth - 1));
  if (typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && x !== undefined && x !== null ? "[masked]" : masked(x, depth - 1)]));
  }
  return v;
}

/**
 * The kernel's one log call: `component: message`, then the fields (a thrown error, or the values the line is about), masked.
 * The only `console` in core/src outside the updater, proc and the standalone bundler, which print their own process output.
 */
export function log(level: LogLevel, component: string, message: string, fields?: unknown): void {
  const line = `${component}: ${maskLog(message)}`;
  if (fields === undefined) console[level](line);
  else console[level](line, masked(fields));
}
