import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Runs a child to its end (killed at `minutes`). `watch` sees each stdout line; a reason it returns kills the child at once (`aborted`). */
export async function run(cmd: string, args: string[], o: { cwd: string; env: Record<string, string>; minutes?: string | number | undefined; input?: string | undefined; watch?: (line: string) => string | undefined }) {
  // Own process group: a kill takes the commands it started too (one still holding stdout would keep the run open).
  const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  // A killed run ends now: group killed, pipes closed, so a helper in another group can't hold them open.
  const kill = () => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    child.stdout.destroy();
    child.stderr.destroy();
  };
  child.stdin.on("error", () => {}); // a child that exits without reading its input
  child.stdin.end(o.input);
  let stdout = "", stderr = "", timedOut = false, aborted: string | undefined, line = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    stdout += d;
    if (!o.watch || aborted) return;
    const parts = d.split("\n"); // only the chunk is split: a long line is joined once, when it ends
    const lines = parts.length > 1 ? [line + parts[0]!, ...parts.slice(1, -1)] : [];
    line = parts.length > 1 ? parts.at(-1)! : line + d;
    for (const l of lines) if ((aborted = o.watch(l))) { kill(); break; }
  });
  child.stderr.on("data", (d: string) => { stderr += d; if (stderr.length > 1e6) stderr = stderr.slice(-5e5); });
  const timer = setTimeout(() => { timedOut = true; kill(); }, Number(o.minutes ?? 20) * 60_000);
  const code = await new Promise<number | null>((ok) => { child.on("close", ok); child.on("error", () => ok(null)); });
  clearTimeout(timer);
  if (o.watch && !aborted && line) aborted = o.watch(line); // a last line with no newline
  return { code: aborted ? null : code, stdout, stderr, timedOut, aborted };
}
/** The gateway's own 402 refusal as an engine prints it. A bare `cap_reached` isn't one: stderr echoes what the reviewer read, and the code it reads names it. */
const SPEND_REFUSAL = /\b402:?\s+(?:\{[^}\n]*)?\bcap_reached\b|"type"\s*:\s*"cap_reached"|spend cap reached: the install's (?:daily|monthly) limit, \$\d|task spend cap reached: this task's \$\d/i;
const RATE_LIMITED = /\brate_limit_(?:exceeded|error)\b|\brate[- ]limit(?:ed| exceeded)\b|error event: 429\b|\b(?:status|http)[ :]*429\b|\b429 Too Many Requests\b/i;
export const stopped = (r: { code: number | null; stderr: string; timedOut: boolean; aborted?: string | undefined }, said = "") =>
  // `said` is the engine's own error events; stderr also echoes what the reviewer read, so a spend there counts only when the events report no rate limit.
  r.aborted ?? (r.timedOut ? "timed out" : SPEND_REFUSAL.test(said) || (!RATE_LIMITED.test(said) && SPEND_REFUSAL.test(r.stderr)) ? "the install's spend limit was reached" : RATE_LIMITED.test(`${said}\n${r.stderr}`) ? "the model provider rate limited the call" : /spend_held/i.test(said + r.stderr) ? "the gateway held the call for room (503)" : /\b402\b/.test(said + r.stderr) ? "the model provider refused the call (402)" : `the engine stopped (exit ${r.code})`);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The provider's code and request id in each JSON error body the text carries, as short tags in order. */
function errorTags(text: string): string[] {
  const tags: string[] = [];
  for (const body of jsonBodies(text)) {
    let parsed: unknown;
    // ignore: text that isn't JSON carries no provider details
    try { parsed = JSON.parse(body); } catch { continue; }
    if (!isRecord(parsed)) continue;
    const error = isRecord(parsed.error) ? parsed.error : parsed;
    const code = typeof error.code === "string" || typeof error.code === "number" ? error.code : undefined;
    const metadata = isRecord(error.metadata) ? error.metadata : undefined;
    const requestId = typeof metadata?.request_id === "string" ? metadata.request_id : undefined;
    if (code === undefined && requestId === undefined) continue;
    const tag = [code === undefined ? "" : `code ${code}`, requestId === undefined ? "" : `request_id ${requestId}`].filter(Boolean).join(", ");
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** Every complete top-level JSON object in the text, so joined provider errors are read one body at a time. */
function jsonBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let at = text.indexOf("{"); at >= 0;) {
    const end = objectEnd(text, at);
    if (end < 0) { at = text.indexOf("{", at + 1); continue; }
    bodies.push(text.slice(at, end + 1));
    at = text.indexOf("{", end + 1);
  }
  return bodies;
}

/** The index of the `}` matching the object at `at`, or -1 when the object never closes. */
function objectEnd(text: string, at: number): number {
  let depth = 0, quoted = false, escaped = false;
  for (let i = at; i < text.length; i++) {
    const c = text.charAt(i);
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** The engine's own error as one line: all of it, with the JSON error's code and metadata.request_id added when it carries them. */
export function engineError(e: unknown): string {
  const raw = e instanceof Error ? e.message : isRecord(e) && typeof e.message === "string" ? e.message : typeof e === "string" ? e : String(e ?? "");
  const text = raw.replace(/\r\n?/g, "\n").replace(/[ \t]*\n[ \t]*/g, " ").trim();
  const tags = errorTags(text);
  return tags.length ? `${tags.map((t) => `[${t}]`).join(" ")} ${text}` : text;
}

export function readSmall(file: string, max = 20_000) {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; }
  try { const st = fstatSync(fd); return st.isFile() ? readFileSync(fd, "utf8").slice(0, max) : undefined; } finally { closeSync(fd); }
}
/** Whether `rel` under `root` resolves without a link at any step (a tree may hold one pointing out of it). */
export const plain = (root: string, rel: string) => {
  let at = root;
  for (const part of rel.split("/")) { at = join(at, part); const st = lstatSync(at, { throwIfNoEntry: false }); if (!st || st.isSymbolicLink()) return false; }
  return true;
};

/** The error a codex rollout (its session log) ends a turn with: `task_complete.error.message`, plus its `codex_error_info` code. `codex exec review --json` prints no error event for it, so the log is the only place the real cause is. */
export function rolloutError(rollouts: string[]) {
  let found = "";
  for (const text of rollouts) for (const l of text.split("\n")) {
    if (!l.includes("task_complete")) continue;
    // ignore: a line that isn't JSON reads as none
    try {
      const p = JSON.parse(l)?.payload;
      const e = p?.type === "task_complete" ? p.error : undefined;
      if (e && typeof e === "object") found = [e.message, typeof e.codex_error_info === "string" ? e.codex_error_info : ""].filter((x) => typeof x === "string" && x).join(" ");
    } catch {}
  }
  return found;
}

/** An upstream rate limit (the provider's own 429, not our spend cap) in what an engine said; `after`: the wait it asked for, in ms. */
export function upstreamLimit(said: string): { after?: number } | undefined {
  if (!RATE_LIMITED.test(said) || SPEND_REFUSAL.test(said)) return undefined;
  const m = /retry[- ]?(?:after|in)?[:= ]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|m|min|minutes?|s|secs?|seconds?)?\b/i.exec(said);
  if (!m) return {};
  const n = Number(m[1]), u = (m[2] ?? "s").toLowerCase();
  return { after: n * (u.startsWith("ms") || u.startsWith("milli") ? 1 : u.startsWith("m") ? 60_000 : 1000) };
}

/** Waiting out an upstream limit: the wait before retry number `n` (from 0): what the provider asked for, else 15 s doubling, with jitter, the own backoff never over 4 minutes (a wait the provider asked for is kept whole, or the limit stands when the deadline can't hold it). `pause` is the seam tests replace. */
export const LIMIT_CAP_MS = 240_000;
export const pause = { sleep: (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)), random: Math.random };
export const limitWait = (n: number, after?: number) => after !== undefined ? after + pause.random() * 2000 : Math.min(LIMIT_CAP_MS, 15_000 * 2 ** n * (0.5 + pause.random() * 0.5));

/** Runs `attempt` until it isn't stopped by an upstream rate limit, waiting between tries while `deadline` (ms since epoch) leaves room to wait and run again. Such a wait never counts against the caller's own failure retries. `limited` says whether an attempt's result was stopped that way. */
export async function untilNotLimited<T>(attempt: () => Promise<T>, limited: (r: T) => { after?: number } | undefined, deadline: number): Promise<T> {
  for (let n = 0; ; n++) {
    const r = await attempt();
    const l = limited(r);
    if (!l) return r;
    const wait = limitWait(n, l.after);
    if (Date.now() + wait + 30_000 > deadline) return r; // no room left to wait and run again: the limit is the failure
    await pause.sleep(wait);
  }
}
