// The Claude provider against a stand-in `claude` (fake-claude.ts) run where the box would run it: sign-in from a fresh
// install to connected, the Responses stream the gateway and the SDK reader take, the one warm slot, the envelope's one
// repair, and a plan limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { askOf, createAdapter, kindOf } from "../src/adapter.ts";
import { createSignin } from "../src/signin.ts";
import { respond } from "../../../kernel/sdk/src/responses.ts";

const fake = join(import.meta.dirname, "fake-claude.ts");
function deps(childEnv: Record<string, string> = {}) {
  const vault = new Map<string, string>();
  const spawns: { argv: string[]; at: number; pid: number; env?: Record<string, string> }[] = [];
  const logs: string[] = [];
  return {
    vault, spawns, logs,
    secret: (n: string) => vault.get(n) ?? "",
    saveSecret: (n: string, v: string) => void vault.set(n, v),
    env: (_n: string, d: string) => d,
    log: (m: string) => void logs.push(m),
    now: Date.now,
    boxSpawn: (box: string, argv: string[], env?: Record<string, string>) => {
      assert.equal(box, "aidenhq-claude");
      const c = spawn(process.execPath, [fake, ...argv], { stdio: "pipe", env: { ...process.env, ...childEnv, ...env } });
      spawns.push({ argv, at: Date.now(), pid: c.pid!, ...(env ? { env } : {}) });
      return c;
    },
  };
}
const lane = (text: string) => ({ model: "sonnet", reasoning: { effort: "medium" }, stream: true, store: false, input: [{ role: "user", content: text }], tools: [{ type: "function", name: "tasks_list", description: "List tasks", parameters: { type: "object", properties: {} } }] });
const call = (a: ReturnType<typeof createAdapter>, body: Record<string, unknown>) => a.invoke("responses", body, { signal: new AbortController().signal, headers: {} });
const fetchVia = (a: ReturnType<typeof createAdapter>): typeof fetch => (async (_u: unknown, init?: RequestInit) => call(a, JSON.parse(String(init!.body)))) as typeof fetch;

test("fresh install to connected (claude)", async () => {
  const d = deps();
  let started = 0;
  const s = createSignin(d, { startBox: async () => void started++ });
  assert.equal(s.signedIn(), false);
  const b = await s.begin("owner", "https://board");
  assert.deepEqual(b, { url: "https://claude.ai/oauth/authorize?code=true&state=s1", paste: "code" });
  assert.equal(started, 1, "the claude box is started first");
  const bad = await s.finish("owner", "nope nope");
  assert.equal(bad.ok, false);
  assert.deepEqual(await s.finish("owner", "GOODCODE#state"), { ok: true, account: "owner@example.com" });
  assert.equal(s.signedIn(), true);
  assert.equal(d.vault.get("claude_account"), "owner@example.com", "only the account's address is kept");
  assert.equal(createAdapter(d).unready(), undefined);
  assert.ok(d.spawns.some((x) => x.argv.join(" ") === "claude auth status --json"));
  assert.ok(d.spawns.every((x) => !x.argv.includes("--bare")));
  for (const x of d.spawns.filter((x) => x.argv[0] === "claude")) assert.equal(x.env?.CLAUDE_CODE_DISABLE_ATTACHMENTS, "1", x.argv.join(" "));
});

test("a refused paste shows and logs claude's real reason", async () => {
  const d = deps();
  const s = createSignin(d, { startBox: async () => {} });
  await s.begin("owner", "https://board");
  const bad = await s.finish("owner", "BADCODE#state");
  assert.equal(bad.ok, false);
  assert.match(bad.why, /Couldn't log in: That code wasn't accepted\./);
  assert.doesNotMatch(bad.why, /\.\./);
  assert.doesNotMatch(bad.why, /Continue with Claude/);
  assert.match(bad.why, /Connect Claude/);
  // The whole (escape-stripped) output reaches the kernel log, not just its last line.
  assert.ok(d.logs.some((l) => l.includes("Couldn't log in: That code wasn't accepted.") && l.includes("Opening browser to sign in")), d.logs.join("\n"));
});

test("a long sign-in URL does not push the refusal out of the log", async () => {
  const d = deps({ FAKE_LONG_URL: "1" });
  const s = createSignin(d, { startBox: async () => {} });
  await s.begin("owner", "https://board");
  const bad = await s.finish("owner", "BADCODE#state");
  assert.equal(bad.ok, false);
  assert.match(bad.why, /Couldn't log in: That code wasn't accepted\./);
  const line = d.logs.find((l) => l.includes("sign-in refused"));
  assert.ok(line, d.logs.join("\n"));
  assert.match(line!, /Couldn't log in: That code wasn't accepted\./);
  assert.ok(line!.length <= 400, `log line is ${line!.length} chars`);
});

test("a second paste after a refusal shows the refusal, not an ended sign-in", async () => {
  const d = deps();
  const s = createSignin(d, { startBox: async () => {} });
  await s.begin("owner", "https://board");
  // The second paste arrives while the first is still with the process.
  const [first, second] = await Promise.all([s.finish("owner", "BADCODE#state"), s.finish("owner", "BADCODE#state")]);
  for (const r of [first, second]) {
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.why, /has ended/);
    assert.match(r.why, /wasn't accepted/);
  }
  // And after the process has exited, the refusal is still the answer.
  const later = await s.finish("owner", "BADCODE#state");
  assert.doesNotMatch(later.why, /has ended/);
  assert.match(later.why, /wasn't accepted/);
});

test("a plain answer streams through the SDK reader, with its usage", async () => {
  const a = createAdapter(deps());
  let streamed = "";
  const r = await respond({ url: "http://gw/api/v1", headers: {}, model: "sonnet", input: [{ role: "user", content: "hi" }], fetchFn: fetchVia(a), onText: (t) => (streamed += t) });
  assert.equal(r.text, "OK");
  assert.equal(streamed, "OK");
  assert.deepEqual(r.usage, { input: 105, cached: 40, output: 7, costUsd: 0.0123, model: "claude-sonnet-5-5" });
  const res = await call(a, { model: "sonnet", input: "hi" });
  assert.match(res.headers.get("content-type") ?? "", /event-stream/);
  // The gateway's ledger reads the completed response: its own id (the ledger key), and usage with the cost in it.
  const done = (await res.text()).split("\n\n").map((e) => e.split("\n").find((l) => l.startsWith("data: "))?.slice(6)).filter(Boolean).map((d) => JSON.parse(d!)).find((e) => e.type === "response.completed");
  assert.match(done.response.id, /^resp_/);
  assert.deepEqual(done.response.usage, { input_tokens: 145, input_tokens_details: { cached_tokens: 40 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 152, cost: 0.0123 });
  a.close?.();
});

test("function calls and an envelope's streamed final, with an image", async () => {
  const a = createAdapter(deps());
  const r = await respond({ url: "http://gw/api/v1", headers: {}, model: "sonnet", input: [{ role: "user", content: "CALLTOOL" }], tools: [{ name: "tasks_list", description: "", parameters: {}, run: () => "" }], fetchFn: fetchVia(a) });
  assert.deepEqual(r.calls.map((c) => [c.name, c.arguments]), [["tasks_list", '{"status":"open"}']]);
  assert.match(r.calls[0]!.id, /^call_/);
  let streamed = "";
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const f = await respond({ url: "http://gw/api/v1", headers: {}, model: "sonnet", input: [{ role: "user", content: "look" }], images: [png], tools: [{ name: "tasks_list", description: "", parameters: {}, run: () => "" }], fetchFn: fetchVia(a), onText: (t) => (streamed += t) });
  assert.match(f.text, /^pid:\d+ img:1 "q"\n$/);
  assert.equal(streamed, f.text, "the final text streams as it arrives, escapes decoded");
  // Codex's own request shape (captured 2026-11-29): a `namespace` tool for its sub-agents and hosted tools ride along.
  const codex = askOf({ model: "sonnet", input: "hi", tools: [{ type: "function", name: "exec_command", parameters: {} }, { type: "namespace", name: "multi_agent_v1" }, { type: "web_search" }, { type: "custom", name: "apply_patch" }] });
  assert.deepEqual(codex.ask.tools.map((t) => t.name), ["exec_command"]);
  a.close?.();
});

test("warm process serves one request", async () => {
  const d = deps();
  const a = createAdapter(d);
  assert.equal(await a.probe("sonnet"), true); // a call succeeded: the slot fills
  const pidOf = async (text: string) => {
    const t = Date.now();
    const res = await call(a, lane(text));
    const body = await res.text();
    return { t, pid: Number(/pid:(\d+)/.exec(body)![1]) };
  };
  await new Promise((r) => setTimeout(r, 300));
  const one = await pidOf("first"), two = await pidOf("second");
  assert.notEqual(one.pid, two.pid, "one process per request");
  for (const r of [one, two]) {
    const s = d.spawns.find((x) => x.pid === r.pid)!;
    assert.ok(s.at < r.t, "spawned before its request arrived");
  }
  a.close?.();
});

test("bad envelope repaired once, then billed and never retried", async () => {
  const d = deps();
  const a = createAdapter(d);
  const ok = await call(a, lane("REPAIRME"));
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /pid:/);
  const before = d.spawns.length;
  const res = await call(a, { ...lane("ALWAYSBAD"), max_output_tokens: 5000 });
  assert.equal(res.status, 200);
  const last = (await res.text()).trim().split("\n\n").pop()!;
  const ev = JSON.parse(last.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  assert.equal(ev.type, "response.incomplete");
  assert.deepEqual(ev.response.output, []);
  assert.equal(ev.response.usage.cost, 0.0246, "both tries are billed");
  const runs = d.spawns.slice(before).filter((s) => s.argv[1] === "-p");
  assert.ok(runs.length >= 2, "the first try and one repair");
  assert.equal(runs.at(-1)!.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, String(5000 - 7), "the repair fits in what is left of the reservation");
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "sonnet", input: [{ role: "user", content: "ALWAYSBAD" }], tools: [{ name: "tasks_list", description: "", parameters: {}, run: () => "" }], fetchFn: fetchVia(a) }), (e: { kind?: string }) => e.kind === "other", "a failure to the caller, never retried");
  a.close?.();
});

test("limit prefix is quota", async () => {
  const a = createAdapter(deps());
  const res = await call(a, { model: "sonnet", input: "LIMIT" });
  assert.equal(res.status, 429);
  const e = a.classify(res.status, await res.text());
  assert.equal(e?.kind, "quota");
  assert.equal(e?.resetAt, new Date(1796083200 * 1000).toISOString());
  assert.equal(kindOf("You've hit your weekly limit"), "quota");
  assert.equal(kindOf("You've hit your Opus limit"), "quota");
  assert.equal(kindOf("Request rejected (429) · overloaded"), "unavailable");
  assert.equal(kindOf("You're out of extra usage · resets 3am"), "quota");
  assert.equal(kindOf("Server is temporarily limiting requests"), "unavailable");
  assert.notEqual(kindOf("The weekly limit on uploads was raised; your session limit applies"), "quota", "prose that mentions a limit is no plan limit");
  assert.equal(kindOf("Not logged in · Please run /login"), "auth");
  assert.equal((await call(a, { model: "haiku", input: "x" })).status, 400, "haiku is not offered");
  assert.equal(await a.price("responses", ["haiku"]).then((p) => "missing" in p), true);
  a.close?.();
});

test("every claude process disables attachments; prompt runs disable slash commands", async () => {
  const d = deps();
  const a = createAdapter(d);
  const res = await call(a, lane("hi @/claude/.credentials.json"));
  assert.equal(res.status, 200);
  await res.text();
  const runs = d.spawns.filter((s) => s.argv[0] === "claude");
  assert.ok(runs.some((s) => s.argv[1] === "-p"), "a prompt run was made");
  for (const s of runs) assert.equal(s.env?.CLAUDE_CODE_DISABLE_ATTACHMENTS, "1", s.argv.join(" "));
  for (const s of runs.filter((s) => s.argv[1] === "-p")) assert.ok(s.argv.includes("--disable-slash-commands"));
  a.close?.();
});
