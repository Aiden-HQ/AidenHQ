// The ingress tap for the core cutover's parity bar: a push transport copies each raw envelope it handled to a local spool,
// `<dir>/<YYYY-MM-DD>.ndjson` (UTC day, mode 0600), and only while `dir` already exists. Nothing here creates the directory,
// so an install that never made one writes nothing. Called after the handler's own ack logic and never awaited: its errors are
// logged, never thrown, and the handler's ack never waits on it. Spool files older than KEEP_DAYS are deleted on the
// first write of each day. Copied into each push module by scripts/sync-shared.ts (their services pin @aidenhq/sdk from npm).
// Node built-ins only.
import { appendFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export type Transport = "socket" | "http" | "tdlib" | "bot" | "whatsapp" | "sse";
export type Envelope = { source: string; account: string; transport: Transport; raw: unknown };
export type CaptureOptions = { log?: (msg: string, err: string) => void; now?: () => Date };

const KEEP_DAYS = 7;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.ndjson$/;
const swept = new Map<string, string>();
/** Each folder's appends run one after another, in call order, so the spool keeps the order the handler acked them in. */
const tails = new Map<string, Promise<void>>();

/** Appends `e` to today's spool in `dir` when `dir` exists. Callers don't await it (`void`); it never rejects. */
export function captureEnvelope(dir: string, e: Envelope, o: CaptureOptions = {}): Promise<void> {
  const at = (o.now ?? (() => new Date()))();
  const next = (tails.get(dir) ?? Promise.resolve())
    .then(() => write(dir, e, at))
    .catch((err: unknown) => o.log?.("ingress capture failed", (err instanceof Error ? err.message : String(err)).slice(0, 300)));
  tails.set(dir, next);
  return next;
}

async function write(dir: string, e: Envelope, now: Date): Promise<void> {
  const enabled = await stat(dir).then((s) => s.isDirectory(), () => false);
  if (!enabled) return;
  const day = now.toISOString().slice(0, 10);
  const line = `${JSON.stringify({ at: now.toISOString(), source: e.source, account: e.account, transport: e.transport, raw: e.raw })}\n`;
  await appendFile(join(dir, `${day}.ndjson`), line, { mode: 0o600 });
  if (swept.get(dir) === day) return;
  swept.set(dir, day);
  const oldest = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const name of await readdir(dir)) {
    const d = DAY_FILE.exec(name)?.[1];
    if (d && d < oldest) await unlink(join(dir, name));
  }
}
