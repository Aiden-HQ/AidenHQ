// The Board's own errors, counted by product telemetry (core/src/lifecycle/telemetry-health.ts): an uncaught error, an unhandled
// rejection or a page that failed to render is sent to this server's kernel as the error's class name and its frames in this
// Board's bundle (`assets/<file>.js:<line>:<col>`). Never its message, a URL, the host, or a frame from any other script. The kernel
// re-checks both and counts them only while telemetry is on.
import type { Input } from "./kernel";

/** At most this many reports per page load, each failure once. */
const MAX_REPORTS = 20;
const MAX_FRAMES = 5;
const sent = new Set<string>();

/** One stack line's bundle frame, when it is this Board's own script; else null. Chrome `at f (url:l:c)`, Firefox/Safari `f@url:l:c`. */
export function bundleFrame(line: string, origin: string): string | null {
  const m = /([a-z][a-z0-9+.-]*:\/\/[^/\s()]+)\/(assets\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.js):(\d{1,7}):(\d{1,7})\)?\s*$/.exec(line.trim());
  return m && m[1] === origin ? `${m[2]}:${m[3]}:${m[4]}` : null;
}

/** The error's class name and its first bundle frames. */
export function errorShape(e: unknown, origin: string): { name: string; frames: string[] } {
  const err = e instanceof Error ? e : null;
  const frames = (err?.stack ?? "").split("\n").map((l) => bundleFrame(l, origin)).filter((f): f is string => f !== null).slice(0, MAX_FRAMES);
  return { name: err ? err.name.slice(0, 60) : "other", frames };
}

/** Sends one error's shape; never throws and never reports its own failure. */
export function reportError(e: unknown): void {
  try {
    const shape: Input<"POST /api/telemetry/board-error"> = errorShape(e, location.origin);
    // Not this Board's own code (an extension's script, a value thrown without a stack): nothing of ours to fix.
    if (!shape.frames.length) return;
    const key = `${shape.name}|${shape.frames.join(",")}`;
    if (sent.has(key) || sent.size >= MAX_REPORTS) return;
    sent.add(key);
    // A plain request, outside the Board's client: a report must never mark the session signed out or show "Reconnecting".
    // ignore: a report that fails to send is not itself reported.
    void fetch("/api/telemetry/board-error", { method: "POST", credentials: "same-origin", keepalive: true, headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(shape) }).catch(() => undefined);
  } catch {
    // ignore: counting an error never adds another.
  }
}

/** The page's uncaught errors and unhandled rejections; ErrorBoundary reports what it catches itself. */
export function watchErrors(): void {
  window.addEventListener("error", (ev) => reportError(ev.error));
  window.addEventListener("unhandledrejection", (ev) => reportError(ev.reason));
}
