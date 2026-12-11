import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSessionSpec, type ProgressFact, SessionResult } from "../../launcher/protocol.ts";
import { runAgent } from "../../image/runner/agent.ts";
import { kernelInbox, kernelStream } from "../../image/runner/kernel.ts";
import { codex } from "../../image/runner/harness-codex.ts";
import { loadSession, type Harness, type Inbox } from "../../image/runner/harness.ts";
import { withArg } from "../../image/runner/steps.ts";

// ADR 0024: a comment that arrives while the turn runs is sent into it with `turn/steer` and counted read once Codex has taken it
// in (legacy engine-codex). The real harness runs against a stand-in `codex app-server`; the runner's agent path runs a stand-in
// harness against a stand-in kernel.

const tmp = mkdtempSync(join(tmpdir(), "codex-steer-"));
const bin = join(tmp, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec bun ${join(import.meta.dir, "fake-codex.ts")} "$@"\n`);
chmodSync(join(bin, "codex"), 0o755);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const spec = () =>
  AgentSessionSpec.parse({
    sandbox: "a1", mode: "agent", prompt: "short", fullPrompt: "FULL", handbook: "# Handbook\n", fresh: false, web: true, repos: [], agent: "Aiden", harness: "codex",
    model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: "http://127.0.0.1:1",
  });

// What the kernel's inbox would answer: each `poll` takes the next scripted batch (a throw is a failed poll), then waits as a long poll does.
function scripted(batches: ({ id: string; text: string }[] | Error)[]) {
  const acked: string[][] = [];
  const polls = { n: 0 };
  const inbox: Inbox = {
    async poll(signal) {
      const next = batches[polls.n++];
      if (next instanceof Error) throw next;
      if (next) return next;
      await new Promise<void>((ok) => (signal.aborted ? ok() : (signal.addEventListener("abort", () => ok(), { once: true }), void setTimeout(ok, 150))));
      return [];
    },
    async read(ids) {
      acked.push(ids);
    },
  };
  return { inbox, acked, polls };
}

async function turn(env: Record<string, string>, inbox: Inbox, resume: string | null = null) {
  const state = mkdtempSync(join(tmp, "home-"));
  const work = mkdtempSync(join(tmp, "work-"));
  const log = join(tmp, `steers-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(log, "");
  const saved = { path: process.env.PATH, ...Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])), FAKE_CODEX_LOG: process.env.FAKE_CODEX_LOG };
  process.env.PATH = `${bin}:${saved.path}`;
  Object.assign(process.env, env, { FAKE_CODEX_LOG: log });
  const steps: string[] = [];
  const facts: ProgressFact[] = [];
  const said: string[] = [];
  const deltas: string[] = [];
  try {
    const result = await codex.run(spec(), {
      workdir: work, stateDir: state, resume, prompt: "go", deadline: new Date(Date.now() + 30_000), token: "tok", abort: new AbortController().signal,
      progress: (l) => said.push(l), step: (t) => steps.push(t), fact: (f) => void (f.step ? steps.push(f.line) : facts.push(f)), log() {}, inbox, delta: (t) => deltas.push(t),
    });
    const steers = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { result, steps, facts, said, steers, deltas, state };
  } finally {
    process.env.PATH = saved.path;
    for (const k of Object.keys(env)) {
      if (saved[k as keyof typeof saved] === undefined) delete process.env[k];
      else process.env[k] = saved[k as keyof typeof saved];
    }
    if (saved.FAKE_CODEX_LOG === undefined) delete process.env.FAKE_CODEX_LOG;
  }
}

test("a comment that arrives mid-turn is steered into it and acknowledged once its message is read", async () => {
  const { inbox, acked } = scripted([[{ id: "c1", text: "Also check staging." }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "1" }, inbox);
  expect(r.result).toMatchObject({ exit: "done", final: "all done", session: "thr-1" });
  // Sent as the running turn's steer, naming that turn.
  expect(r.steers).toEqual([{ threadId: "thr-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "Also check staging.", text_elements: [] }] }]);
  expect(acked).toEqual([["c1"]]);
  // The message's text streams on as it comes, for the kernel's live preview.
  expect(r.deltas.join("")).toBe("all done");
  // The steps are work that finished, in legacy's words: what the progress judge reads. A failed MCP call and a command that only
  // started (`sleep 3600`) are none.
  expect(r.steps).toEqual(expect.arrayContaining(["Running bun test src/a.test.ts", expect.stringMatching(/^aidenhq · gh_read: pr 7$/), "Editing src/a.ts", "Reading a new comment"]));
  expect(r.steps.join("\n")).not.toContain("pr 8");
  expect(r.steps.join("\n")).not.toContain("sleep 3600");
  // Its output came within its first minute: a quick command's output is no sign of life beyond its end.
  expect(r.facts.filter((f) => f.busy)).toEqual([]);
  expect(r.said.join("\n")).not.toContain("Running");
});

test("several comments at once go in as one steer and each is acknowledged", async () => {
  const { inbox, acked } = scripted([[{ id: "c1", text: "one" }, { id: "c2", text: "two" }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "2" }, inbox);
  expect(r.steers.map((s) => s.input.map((i: { text: string }) => i.text))).toEqual([["one", "two"]]);
  expect(acked.flat().sort()).toEqual(["c1", "c2"]);
  expect(r.steps).toContain("Reading 2 new comments");
});

test("a steer Codex refuses, or accepts and never reads, is not acknowledged: the comment waits for the next run", async () => {
  const refused = scripted([[{ id: "c1", text: "late" }]]);
  const a = await turn({ FAKE_CODEX_MODE: "refuse", FAKE_CODEX_HOLD_MS: "900" }, refused.inbox);
  expect(a.result.exit).toBe("done");
  expect(a.steers.length).toBeGreaterThan(0);
  expect(refused.acked).toEqual([]);

  const unread = scripted([[{ id: "c2", text: "too late" }]]);
  const b = await turn({ FAKE_CODEX_MODE: "unread" }, unread.inbox);
  expect(b.result.exit).toBe("done");
  expect(b.steers.length).toBe(1);
  expect(unread.acked).toEqual([]);
});

test("a failing inbox never fails the turn, and a comment already handed over is not handed again", async () => {
  const { inbox, acked, polls } = scripted([new Error("the kernel is restarting"), [{ id: "c1", text: "go" }], [{ id: "c1", text: "go" }]]);
  const r = await turn({ FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: "1", FAKE_CODEX_HOLD_MS: "4000" }, inbox);
  expect(r.result.exit).toBe("done");
  expect(r.steers.length).toBe(1);
  expect(acked).toEqual([["c1"]]);
  expect(polls.n).toBeGreaterThan(2);
}, 20_000);

test("the run records what the turn read, across reconnects, and polls the kernel's inbox with the box's token", async () => {
  const seen: { url: string; auth: string | null; body?: unknown }[] = [];
  const kernel = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ url: `${req.method} ${u.pathname}${u.search}`, auth: req.headers.get("authorization"), ...(req.method === "POST" && u.pathname === "/input/ack" ? { body: await req.json() } : {}) });
      if (u.pathname === "/mcp") return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      if (u.pathname === "/input") return Response.json({ comments: seen.filter((s) => s.url.startsWith("GET /input")).length === 1 ? [{ id: "c1", text: "hello" }] : [] });
      if (u.pathname === "/input/ack") return Response.json({ read: 1 });
      return new Response("no", { status: 404 });
    },
  });
  try {
    const url = `http://127.0.0.1:${kernel.port}`;
    // A harness that reads the one comment it is handed, as Codex would.
    const harness: Harness = {
      name: "codex",
      async run(_s, o) {
        const got = await o.inbox?.poll(new AbortController().signal);
        await o.inbox?.read((got ?? []).map((c) => c.id));
        return { exit: "done", final: "said", session: "t" };
      },
    };
    const dir = mkdtempSync(join(tmp, "box-"));
    for (const d of ["in", "out", "ws"]) mkdirSync(join(dir, d));
    const r = await runAgent(AgentSessionSpec.parse({ ...spec(), kernelUrl: url }), {
      ws: join(dir, "ws"), in: join(dir, "in"), out: join(dir, "out"), token: "box-token", harness, deadline: new Date(Date.now() + 30_000), abort: new AbortController().signal,
      progress() {}, log() {}, bundle: async () => {}, inbox: kernelInbox(url, "box-token"),
    });
    expect(SessionResult.parse(r).steered).toEqual(["c1"]);
    expect(seen.filter((s) => s.url.startsWith("GET /input") || s.url.startsWith("POST /input")).every((s) => s.auth === "Bearer box-token")).toBe(true);
    expect(seen.find((s) => s.url === "POST /input/ack")?.body).toEqual({ ids: ["c1"] });
    expect(seen.some((s) => s.url === "GET /input?wait=20")).toBe(true);
  } finally {
    void kernel.stop(true);
  }
});

test("streamed text goes to the kernel's preview in order, gathered into few posts, with the box's token", async () => {
  const posts: { auth: string | null; text: string }[] = [];
  const kernel = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { text: string };
      posts.push({ auth: req.headers.get("authorization"), text: body.text });
      return new Response(null, { status: new URL(req.url).pathname === "/stream" ? 204 : 404 });
    },
  });
  try {
    const s = kernelStream(`http://127.0.0.1:${kernel.port}`, "box-token");
    for (const t of ["Check", "ing ", "the ", "deploy"]) s.delta(t);
    await new Promise((ok) => setTimeout(ok, 700));
    // What the run streamed last goes before it ends, without waiting out the gathering pause.
    s.delta(".");
    await s.end();
    expect(posts.map((p) => p.text).join("")).toBe("Checking the deploy.");
    expect(posts.length).toBeLessThanOrEqual(2);
    expect(posts.every((p) => p.auth === "Bearer box-token")).toBe(true);
  } finally {
    void kernel.stop(true);
  }
});

test("a tool call's step names what it is about, and two calls differing in any argument are two steps", () => {
  expect(withArg("aidenhq · gh_read", { q: "pr 7" })).toBe("aidenhq · gh_read: pr 7");
  expect(withArg("aidenhq · gh_read")).toBe("aidenhq · gh_read");
  // The page differs, so the read is not a repeat; the same call twice is, whatever order its keys come in.
  const page = (cursor: string) => withArg("aidenhq · project_read", { query: "is:open", cursor });
  expect(page("a")).not.toBe(page("b"));
  expect(page("a")).toBe(withArg("aidenhq · project_read", { cursor: "a", query: "is:open" }));
  expect(page("a")).toStartWith("aidenhq · project_read: is:open #");
  // No argument names it: a digest of them all.
  expect(withArg("x · y", { n: 1 })).toMatch(/^x · y: [0-9a-f]{8}$/);
});

test("a tool the thread's catalog lacks ends the run on the pinned registry's answer, and no thread comes back", async () => {
  const { inbox } = scripted([]);
  // A fresh thread: 0.166.0 emits a function-call output only on the raw item stream its start opted into.
  const { result, state } = await turn({ FAKE_CODEX_MODE: "missing" }, inbox);
  // The turn never completes: the harness ends it on Codex's failed function-call output, not letting the run try again.
  expect(result.exit).toBe("failed");
  expect(result.final).toContain("unsupported call: core__task_get");
  // No thread comes back, so the next run can't resume the incomplete catalog.
  expect(result.session).toBeNull();
  expect(loadSession(state)).toBeNull();
});

test("a resumed thread's provider error for a tool absent from it also ends the run", async () => {
  const { inbox } = scripted([]);
  const { result, state } = await turn({ FAKE_CODEX_MODE: "missing-provider" }, inbox, "thr-1");
  expect(result.exit).toBe("failed");
  expect(result.final).toContain("does not exist in this conversation");
  expect(result.session).toBeNull();
  expect(loadSession(state)).toBeNull();
});

test("a tool's own output leaves the run and its thread alone even when it is the refusal text", async () => {
  const { inbox } = scripted([]);
  const { result, state } = await turn({ FAKE_CODEX_MODE: "reads-marker" }, inbox);
  expect(result.exit).toBe("done");
  expect(result.session).toBe("thr-1");
  expect(loadSession(state)).toBe("thr-1");
});
