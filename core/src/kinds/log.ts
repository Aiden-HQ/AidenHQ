import { maskLog } from "./secrets.ts";

type LogLevel = "debug" | "info" | "warn" | "error";

// A field named for a credential is never printed, whatever its value looks like.
const SECRET_KEY = /token|secret|password|passwd|authorization|api[_-]?key|credential|cookie|private[_-]?key|bearer/i;
const DEPTH = 5;
// One error's message, and apart from it its stack: a message can carry a whole response body.
const ERROR_CHARS = 2000;

function cut(text: string): string {
  const at = text.indexOf("\n    at ");
  return at < 0 ? text.slice(0, ERROR_CHARS) : text.slice(0, Math.min(at, ERROR_CHARS)) + text.slice(at, at + ERROR_CHARS);
}

// An Error as text: its masked stack, its `code` and its causes (a refused connection and a reset look alike without them).
function errorText(e: Error, depth: number): string {
  const code = "code" in e && (typeof e.code === "string" || typeof e.code === "number") ? ` [code ${String(e.code)}]` : "";
  const cause = e.cause === undefined || depth <= 0 ? "" : `\ncaused by: ${e.cause instanceof Error ? errorText(e.cause, depth - 1) : cut(maskLog(String(e.cause)))}`;
  return `${cut(maskLog(e.stack ?? e.message))}${code}${cause}`;
}

// A copy of a logged value with strings masked as a log line is, Errors as text, and credential-named fields left out, to DEPTH levels.
function masked(v: unknown, depth = DEPTH): unknown {
  if (typeof v === "string") return cut(maskLog(v));
  if (v instanceof Error) return errorText(v, 3);
  if (depth <= 0) return typeof v === "object" && v !== null ? "[deep]" : v;
  if (Array.isArray(v)) return v.map((x) => masked(x, depth - 1));
  if (typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && x !== undefined && x !== null ? "[masked]" : masked(x, depth - 1)]));
  }
  return v;
}

/** An error to count: a kernel error line (its component, fields and call site), or one the Board's browser caught. */
export type ErrorReport = { origin: "server"; component: string; fields: unknown; site: Error } | { origin: "board"; name: string; frames: string[] };
type ErrorSink = (r: ErrorReport) => void;
let errorSink: ErrorSink | undefined;
/** Product telemetry's error counter (lifecycle/telemetry-health.ts) sees every error report; one sink at a time. */
export function onErrorReport(sink: ErrorSink | undefined): void {
  errorSink = sink;
}
/** The Board's route hands a browser error here; nothing is counted unless the counter runs. */
export function reportBoardError(name: string, frames: string[]): void {
  errorSink?.({ origin: "board", name, frames });
}

/**
 * The kernel's one log call: `component: message`, then the fields (a thrown error, or the values the line is about), masked.
 * The only `console` in core/src outside the updater, proc and the standalone bundler, which print their own process output.
 */
export function log(level: LogLevel, component: string, message: string, fields?: unknown): void {
  // The call site, taken here so an error logged without an Error still has a place in shipped code to be counted by.
  if (level === "error" && errorSink) {
    try {
      errorSink({ origin: "server", component, fields, site: new Error("log site") });
    } catch {
      // ignore: counting an error never stops it being logged.
    }
  }
  const line = `${component}: ${maskLog(message)}`;
  if (fields === undefined) console[level](line);
  else console[level](line, masked(fields));
}
