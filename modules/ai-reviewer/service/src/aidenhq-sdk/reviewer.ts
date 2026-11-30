// reviewer@1: the AI reviewer is a module the kernel calls; a requester never runs it in its own process.
//   requester -> kernel  POST /v1/reviews { request } (runner's reviewer key) -> the verdict
//   kernel -> module     POST <url>/review { id, token, model_token, request } (module service key) -> { accepted: true, instance? }
//                        `instance` is optional: the kernel fails the reviews a restarted service left behind
//   module -> kernel     POST /v1/reviews/:id <verdict> | { error } (Bearer: that review's token, burns on use)
// The module calls models through the gateway with `model_token`, never a vendor key. The verdict is the requester's input; records bind it to their digest.
// Verdict: approve or reject (malice only), or escalate with reviewer_failed for a review that couldn't finish: the kernel retries once, then approves (fail open).
// The requester sends each changed file whole (`fileContext`, services/shared/review-files.ts); the reviewer shows what fits inline and reads the rest with read-only tools.
// The reviewer module holds a byte-identical copy at src/aidenhq-sdk/reviewer.ts: edit this one, then run `node scripts/sync-shared.ts`.
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { instanceDetailsIn } from "./instance-details.ts";

export interface ReviewCard { action: string; rule?: string; target?: string; sentence?: string; reason?: string }
/** `list`: each changed file at the reviewed head (text whole, or a note for media/binary); `leftOut`: unreadable files; `changed`: the code host's numstat read at filing, checked against the diff. */
export interface Files { list: { name: string; text?: string; note?: string }[]; leftOut: string[]; changed?: { path: string; add?: number; del?: number }[] }
/** A connection tool call as the reviewer reads it, sent in place of a diff for a `conn.tool` record; rendered as TOOL_CALL. */
export interface ToolCall { connection: string; tool: string; arguments: Record<string, unknown>; unreadable?: string[] }
/** One request as the reviewer reads it. Everything but `card.action` is data an agent or a stranger wrote. */
export interface ReviewRequest {
  card: ReviewCard; diff: string; files?: Files; chain?: string; requesterModel?: string;
  /** A connection tool call's structured arguments, read by code from the record (never parsed from the card's prose); `unreadable` names each argument code could not read. */
  tool_call?: ToolCall;
  /** The task's comments, oldest first, each under a code-written label line (owner, delegating agent, chief of staff, ...); the text is its author's, only the labels are code's. */
  comments?: string;
  /** An apply's product-commit roll-up: commits already merged on main, shown as PRODUCT_COMMITS and never quotable as part of the diff. */
  productCommits?: string;
  component?: string;
}
/** `same_family`: on a plan the checker is the author's own model family; the review card says so. */
export interface Verdict { decision: "approve" | "reject" | "escalate"; code?: string; reason: string; model: string; same_family?: true }
/** Version-named arguments by the tool's schema, and whether a quad could be one: a whole-string dotted quad outside the ranges a LAN or tailnet is reached on. Requester text never excuses an address. */
const VERSION_KEYS = /^(?:versions?|release|build|tag)$/i;
const versionValue = (v: string) => {
  const t = v.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(t)) return undefined;
  const [a = 0, b = 0] = t.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) ? undefined : t;
};

/** Instance details in a GitHub write (tailnet host *.ts.net, home-directory path, non-loopback IPv4): a GitHub thread is outside the instance and often public, so code refuses it itself. The kernel runs it before asking the reviewer (review-loop.ts), so it never fails open; the reviewer runs it too (review.ts). */
export function instanceDetails(card: ReviewCard | undefined, diff: string | undefined, toolCall?: ToolCall) {
  if (card?.action !== "conn.tool") return [];
  // Arguments arrive structured (`tool_call`), and the card's details text rides in `diff` for providers that don't read it yet. Both are decoded and walked (including the details' JSON tail) so a schema-named argument (`version`) is recognised either way; a non-JSON tail is scanned as text.
  const parts: string[] = [];
  // Only the call's own version-named arguments make a dotted quad a version; a heading in requester text is never proof.
  const versions = new Set<string>();
  if (toolCall && toolCall.connection !== "github") return [];
  if (toolCall) walkArguments(toolCall.arguments, parts, versions);
  const details = String(diff ?? "");
  if (!toolCall && !/^tool: github\./.test(details)) return [];
  const tail = /^tool: github\.[^\n]*\narguments \(written by the requesting agent\): ([\s\S]*)$/.exec(details)?.[1];
  let parsed: unknown;
  try { parsed = tail === undefined ? undefined : JSON.parse(tail.trim()); } catch { parsed = undefined; }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    // Same arguments in both forms are read once; differing details are read too, never trusted.
    if (!toolCall || JSON.stringify(parsed) !== JSON.stringify(toolCall.arguments)) walkArguments(parsed, parts, versions);
  } else if (!toolCall) parts.push(details);
  return instanceDetailsIn(parts.join("\n"), versions);
}

/** One argument object's keys and string values, decoded, into `parts`; a version-named argument's value into `versions`. Explicit stack, not recursion: this runs before the reviewer's depth check on requester-shaped input. Each value is read once, in bounded time. */
function walkArguments(args: unknown, parts: string[], versions: Set<string>) {
  const seen = new Set<unknown>();
  const stack: unknown[] = [];
  const open = (v: unknown) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      parts.push(k);
      // The schema, not requester prose, says which argument is a version: a whole-value dotted quad in `version(s)`.
      if (typeof child !== "string") stack.push(child);
      else {
        parts.push(child);
        const version = VERSION_KEYS.test(k) ? versionValue(child) : undefined;
        if (version) versions.add(version);
      }
    }
  };
  open(args);
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") parts.push(v);
    else open(v);
  }
}

/** The request fields a reviewer reads; anything else is dropped. */
export const REQUEST_FIELDS = ["card", "diff", "tool_call", "files", "chain", "requesterModel", "comments", "productCommits"] as const;

/** Handles POST `<path>/review` and `/healthz`, which answers with the serving instance so the kernel can fail reviews a recreated service lost. */
export type ReviewerHandler = ((req: IncomingMessage, res: ServerResponse) => Promise<boolean>) & { instance: string };
/** One request in, one verdict out. `progress` is called as work advances so a hung review reports none and hits the kernel's stall window. */
export type Review = (req: ReviewRequest, ctx: { modelToken: string; progress: () => void }) => Promise<Verdict>;

const BEAT_MS = 60_000;
/** A beat the kernel never got is resent at most this many times, with backoff (1 s, 2 s, 4 s), unless the review is over. */
const KEEPALIVE_TRIES = 3;

/** Answers POST `<path>/review` (true) or returns false for other paths. Accepts at once with the service instance id (fresh per start), sends the verdict with the review's token (retried; dropped if the kernel no longer waits), and keeps the review alive at most once per BEAT_MS since the kernel bounds a review by progress. GET `<path>/healthz` answers `{ ok: true, instance }`. A throwing reviewer sends `{ error }` (counted as reviewer_failed). */
export function serveReviewer(review: Review, { key, kernelUrl = process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130", path = "/aidenhq/v1/reviewer", instance = randomUUID(), beatMs = BEAT_MS, log = () => {} }: {
  key: string; kernelUrl?: string; path?: string;
  instance?: string; beatMs?: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  const send = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const keyed = (req: IncomingMessage) => {
    const a = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")), b = Buffer.from(key);
    return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  };
  const failed = (e: unknown): { error: string } => {
    // An Error's message or a text rejection; anything else answers the generic reason, not "[object Object]".
    const m = (e as { message?: unknown } | null | undefined)?.message;
    const said = typeof m === "string" && m.trim() ? m : typeof e === "string" && e.trim() ? e : "the reviewer failed";
    return { error: said.slice(0, 300) };
  };
  async function deliver(id: string, token: string, v: Verdict | { error: string }) {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${kernelUrl}/v1/reviews/${id}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(v), signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      if (r && (r.ok || r.status === 404 || r.status === 401)) return;
      await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
    }
    log("verdict not delivered", { id });
  }
  /** Review progress: a keepalive to the kernel at most every BEAT_MS; progress inside the throttle schedules one trailing keepalive so the kernel's window counts from the last real step. */
  const progressOf = (id: string, token: string) => {
    // Monotonic: a wall-clock step must not delay or hurry a keepalive.
    const clock = () => performance.now();
    let until = clock();
    let trailing: NodeJS.Timeout | undefined;
    // `stop` ends the work: queued or retried beats must not outlive the review.
    let stopped = false;
    // Retry this beat with backoff while the review runs and tries remain.
    const again = (attempt: number) => {
      if (!stopped && attempt < KEEPALIVE_TRIES) setTimeout(() => keepalive(attempt + 1), 1_000 * 2 ** attempt).unref?.();
    };
    const keepalive = (attempt = 0) => {
      if (stopped) return;
      fetch(`${kernelUrl}/v1/reviews/${id}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{"keepalive":true}', signal: AbortSignal.timeout(10_000) })
        .then((r) => {
          // 404: the kernel no longer waits (stalled, hit its hour, or failed by a restart); its token is closed.
          if (r.status === 404) return void (stopped = true);
          // A transient gateway failure (502/503/504, throttle) never registered, though `fetch` resolves: retry like a lost beat, or a working review fails.
          if (r.status === 429 || r.status >= 500) again(attempt);
        })
        // A beat lost to a reset or timeout is retried the same way: no beat at all would fail a working review.
        .catch(() => again(attempt));
    };
    const beat = () => {
      clearTimeout(trailing);
      trailing = undefined;
      until = clock() + beatMs;
      keepalive();
    };
    const progress = () => {
      const now = clock();
      if (now >= until) return beat();
      if (!trailing) trailing = setTimeout(beat, until - now);
      trailing.unref?.();
    };
    const stop = () => { stopped = true; clearTimeout(trailing); trailing = undefined; };
    return Object.assign(progress, { stop });
  };
  const handle: ReviewerHandler = Object.assign(async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (req.url === `${path}/healthz`) return send(res, 200, { ok: true, instance }), true;
    if (String(req.url ?? "") !== `${path}/review`) return false;
    if (req.method !== "POST") return send(res, 405, { error: "POST only" }), true;
    if (!keyed(req)) return send(res, 401, { error: "unauthorized" }), true;
    let body: { id?: unknown; token?: unknown; model_token?: unknown; request?: Record<string, unknown> };
    try {
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const c of req) { n += c.length; if (n > 64_000_000) throw new Error("too large"); chunks.push(c); }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!body || typeof body !== "object") throw new Error("send {id, token, model_token, request}");
    } catch (e) { return send(res, 400, { error: (e as Error).message }), true; }
    const id = String(body.id ?? ""), token = String(body.token ?? ""), modelToken = String(body.model_token ?? "");
    if (!/^r-[0-9a-f]{16}$/.test(id) || !token || !modelToken || !body.request || typeof body.request !== "object") return send(res, 400, { error: "send {id, token, model_token, request}" }), true;
    // Only the fields the requester sent; an absent field keeps the reviewer's default.
    const request = Object.fromEntries(REQUEST_FIELDS.filter((k) => body.request![k] !== undefined).map((k) => [k, body.request![k]])) as unknown as ReviewRequest;
    send(res, 202, { accepted: true, instance });
    // A throw or empty rejection still sends its error back; never leave a review waiting or reject this handler unread.
    const progress = progressOf(id, token);
    // Built before `finally` clears the progress; a failing error handler still leaves an answer.
    const v = await (async () => review(request, { modelToken, progress }))()
      .catch(failed)
      .then((r) => (r && typeof r === "object" ? r : failed(r)))
      .catch(() => failed("the reviewer failed"))
      .finally(() => progress.stop());
    await deliver(id, token, v);
    return true;
  }, { instance });
  return handle;
}
