// engine@1 for Codex: `codex app-server` (JSON-RPC over stdio) on one thread (resumed by spec.session). The prompt starts a turn; a
// comment that arrives while a turn runs steers it (turn/steer, read at its next model request), one that arrives between turns
// starts the next. The job ends when a turn completes with no comment waiting: that turn's last words are the final event, earlier
// turns' a reply each. SIGTERM (the kernel's stop or timeout): the turn is interrupted, comments codex hasn't taken are kept in
// pending.json for the task's next job, exit 143.
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineIO } from "../sdk/engine-io.ts";
import { silentReply } from "../sdk/model-text.ts";
import { codexCommand, codexEvents } from "./codex.ts";

const io = engineIO(process.argv[2]!);
const spec = io.spec;
const { argv, env } = codexCommand(spec);
const ev = codexEvents(spec, io.emit);

// How long the inbox stays open after the last turn's final (the kernel refuses a comment once it has read that final, but it reads
// and appends as two steps): a comment accepted in that gap is answered by one more turn here, not marked delivered to a dead run.
const CLOSING_GRACE_MS = 1_000, CLOSING_POLL_MS = 50;

// Comments codex hasn't read yet, kept on disk: dispatch counts a comment delivered once it is in the inbox. `steered`: accepted by
// turn/steer or turn/start but not yet read (its user message not seen), which an interrupted turn drops. `readThisTurn`: the owner's
// comment ids this turn has read (a queued line carries the comment's id), so its reply names where its own words came from.
const queue: { text: string; comment?: string }[] = [], steered: { text: string; comment?: string }[] = [];
const pendingFile = env.CODEX_HOME ? join(env.CODEX_HOME, "pending.json") : "";
const saved = () => [...steered, ...queue].map((c) => c.text);
const save = () => { if (pendingFile) writeFileSync(`${pendingFile}.tmp`, JSON.stringify(saved())), renameSync(`${pendingFile}.tmp`, pendingFile); };
// ignore: an unreadable or malformed file reads as none
try { queue.push(...(JSON.parse(readFileSync(pendingFile, "utf8")) as string[]).filter((t) => typeof t === "string").map((text) => ({ text }))); } catch {}
// ignore: the pending file is best effort; a failed save leaves the in-memory queue
const keepUnread = () => { try { for (const c of io.drain()) queue.push({ text: c.text, ...(typeof c.comment === "string" ? { comment: c.comment } : {}) }); save(); } catch {} };

let stopping = false;
const end = (code: number): never => { stopping = true; keepUnread(); process.exit(code); };
const fail = (e: unknown) => { if (stopping) return; console.error(`codex failed: ${(e as Error)?.message ?? e}`); end(1); };

const [cmd = "", ...args] = argv;
const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "inherit"] });
process.on("exit", () => child.kill("SIGKILL"));
child.on("error", (e: NodeJS.ErrnoException) => { io.emit({ t: "final", text: `The job couldn't start: couldn't start ${cmd}: ${e.code ?? e.message}.` }); end(127); });
// The kernel signals the whole group: app-server ending on that SIGTERM first is the same stop.
child.on("exit", (code, signal) => (signal === "SIGTERM" ? void stop() : fail(`codex app-server exited (${code ?? signal})`)));
child.stdin.on("error", () => {});

let seq = 0;
const calls = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
const call = (method: string, params: unknown): Promise<any> => new Promise((ok, no) => {
  calls.set(++seq, { ok, no });
  child.stdin.write(`${JSON.stringify({ id: seq, method, params })}\n`);
});
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d: string) => {
  buf += d;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    // The job log keeps the protocol, without the streamed deltas.
    if (!/delta$/i.test(m.method ?? "")) process.stdout.write(`${line}\n`);
    if (m.id !== undefined && m.method) {
      // Approvals are off; anything else codex asks (an MCP elicitation) is declined.
      child.stdin.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: "not supported" } })}\n`);
    } else if (m.id !== undefined) {
      const c = calls.get(m.id);
      calls.delete(m.id);
      if (m.error) c?.no(new Error(String(m.error.message ?? JSON.stringify(m.error))));
      else c?.ok(m.result);
    } else {
      ev.take(m);
      if (m.method === "item/started" && m.params?.item?.type === "userMessage") read(m.params.item.content);
      if (m.method === "turn/started" && active) turnId ||= String(m.params?.turn?.id ?? "");
      if (m.method === "turn/completed" && active && m.params?.turn?.id === turnId) { const t = m.params.turn; serial(() => ended(t)); }
    }
  }
});

const text = (t: string) => ({ type: "text", text: t, text_elements: [] });
let thread = "", turnId = "", active = false, turnStart = 0;
/** The owner's comment ids this turn has read (a steer read mid-turn included): its reply names them, so the relay routes to where
 * their words came from. */
let readThisTurn: string[] = [];
// Turn starts, steers and turn ends run one at a time, in order, so a comment is never both steered and sent in a new turn.
let chain: Promise<void> = Promise.resolve();
const serial = (f: () => Promise<void>) => { chain = chain.then(f).catch(fail); };

/** `batch`: the turn's input, its first `comments` entries the inbox's (the rest is the job's own prompt). */
async function startTurn(batch: { text: string; comment?: string }[], comments: number) {
  active = true;
  turnId = "";
  turnStart = Date.now();
  readThisTurn = [];
  io.emit({ t: "turn", busy: true });
  // Not read yet: turn/start's answer only means codex took the request. A turn it recorded but never ran (the box stops first) must
  // keep these in pending.json, so they leave `queue` before the request and leave `steered` when their userMessage starts, as a
  // steer does. Counted first for the same reason as `steer`: the message can arrive in the same read as the answer.
  const inbox = batch.slice(0, comments);
  steered.push(...inbox);
  save();
  try {
    const r = await call("turn/start", { threadId: thread, input: batch.map((c) => text(c.text)) });
    turnId ||= String(r.turn.id);
  } catch (e) {
    // Refused: the turn never ran, so its comments go back to the inbox's tail.
    const back = [...inbox].reverse().filter((c) => take(steered, c)).reverse();
    queue.unshift(...back);
    save();
    throw e;
  }
}

/** Takes one matching entry (the last, as a batch is undone from its tail) out of `from`; false when it is no longer there. */
function take(from: { text: string; comment?: string }[], c: { text: string; comment?: string }): boolean {
  const i = from.findLastIndex((x) => x.text === c.text);
  if (i < 0) return false;
  from.splice(i, 1);
  return true;
}

// A steered comment is read once its user message starts.
function read(content: unknown) {
  let n = 0;
  for (const c of Array.isArray(content) ? content : []) {
    if (typeof c?.text !== "string") continue;
    const i = steered.findLastIndex((x) => x.text === c.text);
    if (i < 0) continue;
    const [got] = steered.splice(i, 1);
    if (got?.comment) readThisTurn.push(got.comment);
    n++;
  }
  if (n) save(), ev.read(n);
}

// A comment that arrives while a turn runs goes in as a steer, all waiting ones at once; one codex refuses (the turn just ended,
// or can't be steered) waits for the next turn.
async function steer() {
  if (stopping || !active || !turnId || !queue.length) return;
  // Counted as steered before the request: its user message can arrive in the same read as the answer.
  const batch = queue.splice(0, queue.length);
  steered.push(...batch);
  try {
    await call("turn/steer", { threadId: thread, expectedTurnId: turnId, input: batch.map((c) => text(c.text)) });
  } catch {
    // This batch is the tail of `steered` (less any it read): taken back from the end, so an earlier identical comment stays.
    const back = [...batch].reverse().filter((c) => take(steered, c)).reverse();
    queue.unshift(...back);
  }
  save();
}

async function ended(turn: { status?: string; error?: { message?: string } | null }) {
  active = false;
  io.emit({ t: "turn", busy: false });
  if (stopping) return;
  const said = ev.said();
  if (turn.status !== "completed") {
    const why = turn.error?.message || ev.lastError() || `the turn ended ${turn.status}`;
    // Words said go out as the final with codex's error beside them; with none, the kernel quotes this stderr line (jobs.ts firstError).
    if (said) io.emit({ t: "final", text: said, vendor_error: why.slice(0, 2000) });
    else console.error(`codex failed: ${why}`);
    end(1);
  }
  // A steer the turn ended without reading goes in the next turn.
  queue.unshift(...steered.splice(0));
  for (const c of io.drain()) queue.push({ text: c.text, ...(typeof c.comment === "string" ? { comment: c.comment } : {}) });
  const reply = silentReply(said);
  // Only a turn with a successor is a reply; the last one's words are the final. Either way the turn's routing rides it: `reads` and
  // `start` name the owner's words it read (a steer read mid-turn included), so a reply goes where those words came from, the final's
  // channel message too. An earlier turn's note that ends in NO_REPLY is still posted on the task (`silent`: no channel), not dropped.
  const routing = { start: turnStart, reads: readThisTurn.slice(0, 50) };
  // A note keeps its NO_REPLY line, so the kernel posts the words on the task and sends nothing to the owner's channel (outcomes.ts).
  const replyEvent = () => { const text = reply.silent ? said.trim() : reply.text.trim(); if (text) io.emit({ t: "reply", id: `turn-${turnId}`, text, end: Date.now(), ...routing }); };
  if (!queue.length) {
    // Say the final (with the turn's routing, so its channel message answers the words it read), then keep reading the inbox for a
    // poll's grace before closing: the kernel checks for `final` and appends a comment as one step, so a comment it accepted just
    // before it read the final lands here after the closing check. Answering it in one more turn is what keeps the comment from being
    // marked delivered to a run that has stopped reading its inbox (a successful exit schedules no retry). The earlier `final` is
    // superseded by the next turn's; the kernel ends the run on exit.
    if (said) io.emit({ t: "final", text: said, ...routing });
    for (let i = 0; i < CLOSING_GRACE_MS / CLOSING_POLL_MS && !queue.length; i++) {
      await new Promise((r) => setTimeout(r, CLOSING_POLL_MS));
      for (const c of io.drain()) queue.push({ text: c.text, ...(typeof c.comment === "string" ? { comment: c.comment } : {}) });
    }
    if (!queue.length) { save(); end(0); }
  }
  replyEvent();
  save();
  const next = queue.splice(0, queue.length);
  await startTurn(next, next.length);
  await steer();
}

async function stop() {
  if (stopping) return;
  stopping = true;
  keepUnread();
  // App-server may already be going: the interrupt is bounded well under the kernel's SIGKILL.
  // ignore: an interrupt that fails is not waited on past 3 s
  if (active && turnId && child.exitCode === null && !child.signalCode) await Promise.race([call("turn/interrupt", { threadId: thread, turnId }).catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  if (active) io.emit({ t: "turn", busy: false });
  keepUnread();
  process.exit(143);
}
process.on("SIGTERM", () => void stop());

// The inbox is followed from the start, before the thread is ready: a comment that lands while codex initializes or resumes is on
// disk (pending.json) at once, so a stop in that window keeps it for the task's next job instead of losing it with the box.
void (async () => { for await (const c of io.comments()) { if (stopping) return; queue.push({ text: c.text, ...(typeof c.comment === "string" ? { comment: c.comment } : {}) }); save(); serial(steer); } })().catch(fail);

try {
  await call("initialize", { clientInfo: { name: "aidenhq", title: "AidenHQ", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  const base = { cwd: process.cwd(), approvalPolicy: "never", sandbox: "danger-full-access", ...(spec.model.id ? { model: spec.model.id } : {}) };
  let r;
  try {
    // Resume without the thread's turns: only its id is needed here, and a long task's history would be replayed into every job's log.
    r = spec.session ? await call("thread/resume", { ...base, threadId: spec.session, excludeTurns: true }) : await call("thread/start", base);
  } catch (e) {
    // "no rollout found for thread id …": the kernel's stale-session path (jobs.ts STALE_SESSION) reruns the job with its full prompt.
    console.error(`Error: ${(e as Error).message}`);
    end(1);
  }
  thread = String(r.thread.id);
  io.emit({ t: "session", id: thread });
  // Comments a previous job kept come first.
  serial(async () => { const kept = queue.splice(0, queue.length); await startTurn([...kept, { text: spec.prompt }], kept.length); await steer(); });
} catch (e) {
  fail(e);
}
