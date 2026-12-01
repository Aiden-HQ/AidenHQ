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

// Comments codex hasn't read yet, kept on disk: dispatch counts a comment delivered once it is in the inbox. `steered`: accepted by
// turn/steer but not yet read (its user message not seen), which an interrupted turn drops.
const queue: string[] = [], steered: string[] = [];
const pendingFile = env.CODEX_HOME ? join(env.CODEX_HOME, "pending.json") : "";
const save = () => { if (pendingFile) writeFileSync(`${pendingFile}.tmp`, JSON.stringify([...steered, ...queue])), renameSync(`${pendingFile}.tmp`, pendingFile); };
try { queue.push(...(JSON.parse(readFileSync(pendingFile, "utf8")) as string[]).filter((t) => typeof t === "string")); } catch {}
const keepUnread = () => { try { for (const c of io.drain()) queue.push(c.text); save(); } catch {} };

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
// Turn starts, steers and turn ends run one at a time, in order, so a comment is never both steered and sent in a new turn.
let chain: Promise<void> = Promise.resolve();
const serial = (f: () => Promise<void>) => { chain = chain.then(f).catch(fail); };

async function startTurn(texts: string[], comments: number) {
  active = true;
  turnId = "";
  turnStart = Date.now();
  io.emit({ t: "turn", busy: true });
  const r = await call("turn/start", { threadId: thread, input: texts.map(text) });
  turnId ||= String(r.turn.id);
  queue.splice(0, comments);
  save();
  if (comments) ev.read(comments);
}

// A steered comment is read once its user message starts.
function read(content: unknown) {
  let n = 0;
  for (const c of Array.isArray(content) ? content : []) {
    const i = typeof c?.text === "string" ? steered.indexOf(c.text) : -1;
    if (i >= 0) steered.splice(i, 1), n++;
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
    await call("turn/steer", { threadId: thread, expectedTurnId: turnId, input: batch.map(text) });
  } catch {
    // This batch is the tail of `steered` (less any it read): taken back from the end, so an earlier identical comment stays.
    const back = [...batch].reverse().filter((t) => { const i = steered.lastIndexOf(t); return i >= 0 && steered.splice(i, 1).length; }).reverse();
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
  for (const c of io.drain()) queue.push(c.text);
  if (!queue.length) {
    if (said) io.emit({ t: "final", text: said });
    end(0);
  }
  save();
  const reply = silentReply(said);
  if (!reply.silent && reply.text.trim()) io.emit({ t: "reply", id: `turn-${turnId}`, text: reply.text.trim(), start: turnStart, end: Date.now() });
  await startTurn([...queue], queue.length);
  await steer();
}

async function stop() {
  if (stopping) return;
  stopping = true;
  keepUnread();
  // App-server may already be going: the interrupt is bounded well under the kernel's SIGKILL.
  if (active && turnId && child.exitCode === null && !child.signalCode) await Promise.race([call("turn/interrupt", { threadId: thread, turnId }).catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  if (active) io.emit({ t: "turn", busy: false });
  keepUnread();
  process.exit(143);
}
process.on("SIGTERM", () => void stop());

try {
  await call("initialize", { clientInfo: { name: "aidenhq", title: "AidenHQ", version: "1" }, capabilities: { experimentalApi: true } });
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
  const base = { cwd: process.cwd(), approvalPolicy: "never", sandbox: "danger-full-access", ...(spec.model.id ? { model: spec.model.id } : {}) };
  let r;
  try {
    r = spec.session ? await call("thread/resume", { ...base, threadId: spec.session }) : await call("thread/start", base);
  } catch (e) {
    // "no rollout found for thread id …": the kernel's stale-session path (jobs.ts STALE_SESSION) reruns the job with its full prompt.
    console.error(`Error: ${(e as Error).message}`);
    end(1);
  }
  thread = String(r.thread.id);
  io.emit({ t: "session", id: thread });
  // Comments a previous job kept come first.
  serial(async () => { await startTurn([...queue, spec.prompt], queue.length); await steer(); });
  void (async () => { for await (const c of io.comments()) { if (stopping) return; queue.push(c.text); save(); serial(steer); } })().catch(fail);
} catch (e) {
  fail(e);
}
