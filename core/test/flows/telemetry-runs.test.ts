import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Batch, MS_BUCKETS, ModelOutcome, ModelProvider, S_BUCKETS } from "../../src/kinds/telemetry.ts";
import { runCause } from "../../src/kinds/index.ts";
import { startTelemetry } from "../../src/lifecycle/index.ts";
import { ModelErrorKind, PROVIDER_IDS } from "../../src/models/index.ts";
import { world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// Product telemetry's runs, model calls, tool calls and setup funnel through the exporter's entry: real runs ending through the
// attempt seam, the spend and tool-call ledgers as the kernel writes them, a capturing receiver. Synthetic data; the private
// values are plausible ones (an owner's agent, a fine-tuned model, a local module's connection and tool) that must stay on the box.

const fresh = sharedWorld(() => world());
const INSTALL = "5b0e8c1f-3d2a-4f6b-8e9c-7a1d2c3b4e5f";
const ENV = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 240 } as const;
const HOUR = 3_600_000;
const T0 = Date.parse(`${new Date().toISOString().slice(0, 10)}T06:00:00Z`);
/** The hour the seeded work happened in: closed and settled by the first pass. */
const H = T0 - 3 * HOUR;
const at = (minutes: number) => new Date(H + minutes * 60_000);

// The official manifest's tools, as the kernel names them for the exporter (lifecycle/kernel.ts).
const SHIPPED = new Set(["github/github/list_prs", "core//task_comment"]);

function exporter(w: World) {
  const settings: Record<string, unknown> = {};
  const got: Batch[] = [];
  const bodies: string[] = [];
  const clock = { at: T0 };
  const t = startTelemetry({
    store: w.core.store,
    ws: w.ws,
    view: { get: (_ws, k) => settings[k] },
    host: async () => ({ install_id: INSTALL, off: false, off_reason: null, since: null, env: ENV }),
    release: "core-2026.12.13.1",
    fetch: (async (_u: string | URL | Request, i?: RequestInit) => {
      bodies.push(String(i?.body));
      const b = Batch.parse(JSON.parse(String(i?.body)));
      got.push(b);
      return Response.json({ accepted: b.events.length, rejected: 0 });
    }) as typeof fetch,
    now: () => clock.at,
    random: () => 0,
    shippedTool: (module, name, tool) => SHIPPED.has(module === null ? `core//${tool}` : `${module}/${name}/${tool}`),
  });
  return {
    t,
    bodies,
    clock,
    events: (kind: string) => got.flatMap((b) => b.events).filter((e) => e.kind === kind),
    pass: async () => {
      clock.at += 2 * HOUR;
      await t.run();
    },
    /** The owner's own save, through the settings revisions (consent is read from them). */
    save: async (k: string, v: unknown) => {
      const rev = Number((await w.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = $2", [w.ws, `setting:${k}`]))[0]?.rev ?? 0);
      const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: k }, value: v, base: rev }], "board");
      if ("kind" in r) throw new Error(`the save was refused: ${r.why}`);
    },
  };
}

const bucketOf = (bounds: readonly number[], v: number) => {
  const i = bounds.findIndex((b) => v <= b);
  return i === -1 ? bounds.length : i;
};
const only = (bounds: readonly number[], v: number) => bounds.concat([0]).map((_, i) => (i === bucketOf(bounds, v) ? 1 : 0));

/** A run the agent's body ended, moved into the seeded hour, with its box (through its spend envelope) and its model calls. */
async function seededRun(w: World, agent: Awaited<ReturnType<World["agent"]>>, o: { model: string; calls: { model: string; outcome: string; status: number; ms: number; usd: number; provider?: string; plan?: true }[] }) {
  const task = await w.task(agent);
  await w.settled(task);
  const [a] = await w.q("select id, work_item from core.attempts where task_id = $1", [task]);
  await w.q("update core.attempts set started_at = $2, ended_at = $3 where id = $1", [a?.id, at(5), at(10)]);
  const env = randomUUID();
  await w.q("insert into core.spend (workspace_id, id, attempt_id, effect_key, step, status, cost_usd, at) values ($1, $2, $3, $4, 'run', 'settled', 0, $5)", [w.ws, env, a?.id, `env:${env}`, at(5)]);
  const sandbox = `sbx-${env.slice(0, 8)}`;
  await w.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, spec, envelope, provider) values ($1, $2, 'session', $3, $4, $5, $6, $7, $8, 'openrouter')", [w.ws, sandbox, a?.work_item, a?.id, agent, task, JSON.stringify({ harness: "codex", model: o.model }), env]);
  for (const [i, c] of o.calls.entries()) {
    await w.q(
      `insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, model, parent_id, tokens, latency_ms, first_token_ms, outcome, http_status, provider, at, generation_id)
       values ($1, $2, $3, 'turn', 'settled', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [w.ws, a?.id, `call:${randomUUID()}`, c.usd, c.model, env, JSON.stringify({ input: 1000, cached: 800, output: 50 }), c.ms, Math.round(c.ms / 4), c.outcome, c.status, c.provider ?? "openrouter", new Date(at(7).getTime() + i * 1000), c.plan ? null : `gen-${randomUUID()}`],
    );
  }
  return { sandbox, work: String(a?.work_item) };
}

const toolCall = (w: World, box: { sandbox: string; work: string }, seq: number, c: { connection: string | null; tool: string; access?: string; failure?: string; error?: boolean; ms?: number }) =>
  w.q(
    "insert into core.tool_calls (workspace_id, sandbox, seq, gen, work_item, connection, tool, args, text, digest, is_error, failure, ms, access, at) values ($1, $2, $3, 1, $4, $5, $6, '{\"q\":\"private words\"}', 'private answer', $7, $8, $9, $10, $11, $12)",
    [w.ws, box.sandbox, seq, box.work, c.connection, c.tool, createHash("sha256").update("x").digest("hex"), c.error ?? c.failure !== undefined, c.failure ?? null, c.ms ?? null, c.access ?? null, at(8)],
  );

test("the contract's providers and model outcomes are the kernel's own", () => {
  expect([...ModelProvider.options]).toEqual([...PROVIDER_IDS]);
  expect(ModelOutcome.options.filter((o) => o !== "ok" && o !== "other")).toEqual([...ModelErrorKind.options]);
});

test("a failed run's cause comes from its end code and the gateway's last call, never from text", () => {
  const call = (outcome: string, status: number, provider = "openrouter") => ({ outcome, status, provider });
  // A run that finished has none.
  expect(runCause(null, "done", null)).toBeNull();
  expect(runCause(null, "superseded", call("auth", 401))).toBeNull();
  // The gateway's last call explains a vague stop.
  expect(runCause("provider", "failed", call("auth", 401))).toBe("model_auth");
  expect(runCause("no_progress", "failed", call("auth", 403))).toBe("model_auth");
  // A bare 403 the gateway did not call auth is not proof of a refused key.
  expect(runCause("provider", "failed", call("request", 403))).toBe("model_error");
  expect(runCause("provider", "failed", call("quota", 402))).toBe("model_credit");
  expect(runCause("provider", "failed", call("quota", 429))).toBe("model_rate");
  // A plan's usage limit inside a 200 stream is a limit, not exhausted credit.
  expect(runCause("provider", "failed", call("quota", 200, "chatgpt"))).toBe("model_rate");
  expect(runCause("provider", "failed", call("quota", 0, "claude"))).toBe("model_rate");
  // OpenRouter's exhausted credit, from a stream or an error body with no 402, is still credit.
  expect(runCause("provider", "failed", call("quota", 0))).toBe("model_credit");
  expect(runCause("provider", "failed", call("quota", 200))).toBe("model_credit");
  expect(runCause("failed", "failed", call("transient", 429))).toBe("model_rate");
  expect(runCause("provider", "failed", call("transient", 503))).toBe("model_error");
  // An ambiguous last call (also the synthetic row of a stopped session) leaves the end code to decide.
  expect(runCause("harness_failed", "failed", call("ambiguous", 0))).toBe("harness_exit");
  expect(runCause("no_progress", "failed", call("ambiguous", 0))).toBe("stalled");
  // A 402 the gateway classed as a too-large request is not exhausted credit.
  expect(runCause("provider", "failed", call("request", 402))).toBe("model_error");
  // No failing call: the end code's own class.
  expect(runCause("provider", "failed", null)).toBe("model_error");
  expect(runCause("no_progress", "failed", call("ok", 200))).toBe("stalled");
  expect(runCause("harness_failed", "failed", null)).toBe("harness_exit");
  expect(runCause("fault", "failed", call("ok", 200))).toBe("harness_exit");
  expect(runCause(null, "failed", null)).toBe("other");
  // The model answered with nothing usable, unless the call itself failed; a run caught repeating a tool call is going nowhere.
  for (const code of ["no_reply", "no_call", "text_as_call"] as const) expect(runCause(code, "failed", call("ok", 200))).toBe("model_output");
  expect(runCause("no_reply", "failed", call("transient", 503))).toBe("model_error");
  expect(runCause("tool_loop", "failed", call("ok", 200))).toBe("stalled");
  // A code that names its cause keeps it, whatever the last call said.
  expect(runCause("spend_limit", "failed", call("auth", 401))).toBe("spend_limit");
  expect(runCause("no_start", "failed", null)).toBe("box_start");
  expect(runCause("no_computer", "failed", null)).toBe("box_start");
  expect(runCause("listener_unreachable", "failed", null)).toBe("tools_unreachable");
  expect(runCause("timeout", "failed", call("transient", 500))).toBe("timeout");
  expect(runCause("signed_out", "failed", null)).toBe("model_auth");
  expect(runCause("agent_off", "refused", null)).toBe("other");
  // A refused attempt keeps the code it recorded: the spend cap's refusal is the spend limit.
  expect(runCause("spend_limit", "refused", null)).toBe("spend_limit");
  expect(runCause(null, "refused", null)).toBe("other");
});

test("run.hourly carries each failed run's cause; one that finished has none", async () => {
  const w = await fresh();
  const bad = await w.agent("cause-bad");
  const good = await w.agent("cause-good");
  w.bodies.set(bad, async () => ({ unfinished: { why: "the model provider refused its key", code: "provider" as const, cause: "provider" as const } }));
  w.bodies.set(good, async () => ({ reply: "done" }));
  await seededRun(w, bad, { model: "m", calls: [{ model: "m", outcome: "ok", status: 200, ms: 100, usd: 0 }, { model: "m", outcome: "auth", status: 401, ms: 100, usd: 0 }] });
  await seededRun(w, good, { model: "m", calls: [{ model: "m", outcome: "ok", status: 200, ms: 100, usd: 0 }] });
  const broke = await w.agent("cause-broke");
  w.bodies.set(broke, async () => ({ unfinished: { why: "the model provider said no", code: "provider" as const, cause: "provider" as const } }));
  await seededRun(w, broke, { model: "m", calls: [{ model: "m", outcome: "quota", status: 0, ms: 100, usd: 0 }] });
  const x = exporter(w);
  await x.pass();
  const runs = x.events("run.hourly").flatMap((e) => (e.kind === "run.hourly" ? [{ end: e.end, cause: e.cause }] : []));
  expect(runs).toEqual(expect.arrayContaining([{ end: "provider", cause: "model_auth" }, { end: "provider", cause: "model_credit" }, { end: "done", cause: null }]));
  expect(x.bodies.join("")).not.toContain("refused its key");
});

test("runs, model calls and tool calls go as hourly bucket counts; only shipped names and catalogued models leave the box", async () => {
  const w = await fresh();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded'), ($1, 'acme-internal', 'local', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected'), ($1, 'acme_secret', 'acme-internal', '{}', 'connected')", [w.ws]);
  await w.q("insert into core.model_catalogs (workspace_id, provider, account, models) values ($1, 'openrouter', '', $2)", [w.ws, JSON.stringify([{ id: "deepseek/deepseek-v4-flash", in: 0.1, cachedIn: 0.01, out: 0.4, output: 8192 }])]);
  const shipped = await w.agent("reviewer", false, "github");
  const mine = await w.agent("mudit-private-helper");
  w.bodies.set(shipped, async () => ({ reply: "done" }));
  w.bodies.set(mine, async () => ({ unfinished: { why: "wrote a tool call as text instead of making it", code: "text_as_call" as const, cause: "failed" as const, disposition: "park" as const } }));
  const a = await seededRun(w, shipped, { model: "deepseek/deepseek-v4-flash", calls: [{ model: "deepseek/deepseek-v4-flash", outcome: "ok", status: 200, ms: 4200, usd: 0.01 }, { model: "~moonshotai/kimi-pro-latest", outcome: "ok", status: 200, ms: 900, usd: 0.02 }] });
  const b = await seededRun(w, mine, { model: "acme/internal-finetune", calls: [{ model: "mudit@10.1.2.3 secret-finetune", outcome: "transient", status: 502, ms: 800, usd: 0 }, { model: "acme/plan-private", outcome: "ok", status: 200, ms: 800, usd: 0, plan: true }] });
  await toolCall(w, a, 1, { connection: "github", tool: "list_prs", access: "read", ms: 300 });
  await toolCall(w, a, 2, { connection: "github", tool: "list_prs", access: "read", failure: "refused", ms: 2600 });
  // An error recorded before failure classes were: failed, with no class.
  await toolCall(w, a, 3, { connection: "github", tool: "list_prs", access: "read", error: true });
  await toolCall(w, a, 4, { connection: "github", tool: "nope", failure: "schema" });
  await toolCall(w, b, 1, { connection: "acme_secret", tool: "export_customers", access: "write", ms: 50 });
  await toolCall(w, b, 2, { connection: "core", tool: "task_comment", access: "write", ms: 20 });
  await toolCall(w, b, 3, { connection: null, tool: "made_up_tool", failure: "unknown_tool" });
  // A failing tool the official connection doesn't ship is counted as failed and never named.
  await toolCall(w, a, 5, { connection: "github", tool: "acme_vendor_extra", access: "read", failure: "failed" });

  const x = exporter(w);
  await x.pass();
  const hour = new Date(H).toISOString();
  expect(x.events("run.hourly").map((e) => e.kind === "run.hourly" && { hour: e.hour, agent: e.agent, harness: e.harness, provider: e.provider, model: e.model, end: e.end, runs: e.runs, dur_s: e.dur_s })).toEqual(
    expect.arrayContaining([
      { hour, agent: "reviewer", harness: "codex", provider: "openrouter", model: "deepseek/deepseek-v4-flash", end: "done", runs: 1, dur_s: only(S_BUCKETS, 300) },
      { hour, agent: "custom", harness: "codex", provider: "openrouter", model: "other", end: "text_as_call", runs: 1, dur_s: only(S_BUCKETS, 300) },
    ]),
  );
  const models = x.events("model.hourly");
  expect(models.map((e) => e.kind === "model.hourly" && { agent: e.agent, model: e.model, outcome: e.outcome, http_status: e.http_status, calls: e.calls, latency_ms: e.latency_ms, tokens_cached: e.tokens_cached, cost_usd: e.cost_usd })).toEqual(
    expect.arrayContaining([
      { agent: "reviewer", model: "deepseek/deepseek-v4-flash", outcome: "ok", http_status: 200, calls: 1, latency_ms: only(MS_BUCKETS, 4200), tokens_cached: 800, cost_usd: 0.01 },
      // An alias goes as the id the gateway used, without its `~`, though no catalog lists it.
      { agent: "reviewer", model: "moonshotai/kimi-pro-latest", outcome: "ok", http_status: 200, calls: 1, latency_ms: only(MS_BUCKETS, 900), tokens_cached: 800, cost_usd: 0.02 },
      // A plan's record of its configured model (no vendor generation behind it) is no public provenance.
      { agent: "custom", model: "other", outcome: "ok", http_status: 200, calls: 1, latency_ms: only(MS_BUCKETS, 800), tokens_cached: 800, cost_usd: 0 },
      { agent: "custom", model: "other", outcome: "transient", http_status: 502, calls: 1, latency_ms: only(MS_BUCKETS, 800), tokens_cached: 800, cost_usd: 0 },
    ]),
  );
  const tools = x.events("tool.hourly").map((e) => e.kind === "tool.hourly" && { connection: e.connection, access: e.access, calls: e.calls, failed: e.failed, failures: e.failures });
  expect(tools).toEqual(
    expect.arrayContaining([
      { connection: "github", access: "read", calls: 4, failed: 3, failures: { refused: 1, failed: 1 } },
      { connection: "github", access: "unknown", calls: 1, failed: 1, failures: { schema: 1 } },
      { connection: "custom", access: "write", calls: 1, failed: 0, failures: {} },
      { connection: "core", access: "write", calls: 1, failed: 0, failures: {} },
      { connection: "none", access: "unknown", calls: 1, failed: 1, failures: { unknown_tool: 1 } },
    ]),
  );
  expect(tools).toHaveLength(5);
  const named = x.events("tool.hourly").flatMap((e) => (e.kind === "tool.hourly" && e.failed_tools?.length ? [{ connection: e.connection, failed_tools: e.failed_tools }] : []));
  expect(named).toEqual([{ connection: "github", failed_tools: [{ tool: "list_prs", n: 2 }] }]);
  // Only its failures name it: the successful call of the same tool is not counted.
  const sent = x.bodies.join("").replace('"tool":"list_prs"', "");
  for (const secret of ["mudit", "secret-finetune", "acme", "export_customers", "list_prs", "made_up_tool", "private words", "private answer", "instead of making it"]) expect(sent).not.toContain(secret);

  // The setup milestones the ledgers showed go once, by when they were recorded (the first pass), once that hour has settled.
  await x.pass();
  await x.pass();
  expect(x.events("setup.milestone").map((e) => e.kind === "setup.milestone" && e.milestone).sort()).toEqual(["first_model", "first_run"]);
  // A pass with nothing new sends no hour twice.
  const before = x.events("run.hourly").length;
  await x.pass();
  expect(x.events("run.hourly").length).toBe(before);
});

test("an install that was past a milestone before telemetry never reports it; an hour overlapping an off period is never sent", async () => {
  const w = await fresh();
  await w.q("insert into core.milestones (workspace_id, name, at, before_telemetry) values ($1, 'first_model', now() - interval '30 days', true)", [w.ws]);
  const agent = await w.agent("counter");
  w.bodies.set(agent, async () => ({ reply: "ok" }));
  const x = exporter(w);
  await x.pass();
  // A run and a model call just before the owner turns telemetry off and on again: their hour overlaps the off period, so it is skipped whole.
  const task = await w.task(agent);
  await w.settled(task);
  await w.q("update core.attempts set started_at = $2, ended_at = $2 where task_id = $1", [task, new Date(x.clock.at - 60_000)]);
  await w.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, model, outcome, latency_ms, at) values ($1, 'k', 's', 'settled', 0, 'm', 'ok', 10, $2)", [w.ws, new Date(x.clock.at - 60_000)]);
  await x.save("telemetry", "off");
  await x.save("telemetry", "on");
  // A run that began before the boundary and ended well after it: part of it fell in the off period, so it is not counted.
  const long = await w.task(agent);
  await w.settled(long);
  await w.q("update core.attempts set started_at = $2, ended_at = $3 where task_id = $1", [long, new Date(x.clock.at - 60_000), new Date(x.clock.at + 3.5 * HOUR)]);
  // Nor its tool calls, though they fell in a sendable hour.
  const [la] = await w.q("select id, work_item from core.attempts where task_id = $1", [long]);
  await w.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, spec, provider) values ($1, 'sbx-long', 'session', $2, $3, $4, $5, '{}', 'openrouter')", [w.ws, la?.work_item, la?.id, agent, long]);
  await w.q("insert into core.tool_calls (workspace_id, sandbox, seq, gen, work_item, connection, tool, args, text, digest, is_error, at) values ($1, 'sbx-long', 1, 1, $2, 'core', 'task_comment', '{}', 'x', 'd', false, $3)", [w.ws, la?.work_item, new Date(x.clock.at + 3.4 * HOUR)]);
  await x.pass();
  await x.pass();
  await x.pass();
  expect(x.events("run.hourly")).toEqual([]);
  expect(x.events("model.hourly")).toEqual([]);
  expect(x.events("tool.hourly")).toEqual([]);
  // Neither the milestone it was past nor the first run it reached while off.
  expect(x.events("setup.milestone")).toEqual([]);
});


test("a team member goes as its template's shipped key, never its own; a call goes to the provider whose catalog lists its model", async () => {
  const w = await fresh();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.model_catalogs (workspace_id, provider, account, models) values ($1, 'openrouter', '', $2), ($1, 'claude', '', $3)", [
    w.ws,
    JSON.stringify([{ id: "openai/gpt-luna", in: 1, cachedIn: 0.1, out: 4, output: 8192 }]),
    JSON.stringify([{ id: "claude-opus-5-5", in: 5, cachedIn: 0.5, out: 25, output: 8192 }]),
  ]);
  const member = await w.agent("alice-from-finance", false, "github");
  await w.q("update core.agents set template = 'reviewer' where id = $1", [member]);
  w.bodies.set(member, async () => ({ reply: "done" }));
  // A Claude session whose self-review call went to OpenRouter (the call records the provider that served it).
  const run = await seededRun(w, member, { model: "claude-opus-5-5", calls: [{ model: "openai/gpt-luna", outcome: "ok", status: 200, ms: 900, usd: 0.02 }] });
  await w.q("update core.sandboxes set provider = 'claude', spec = $2 where id = $1", [run.sandbox, JSON.stringify({ harness: "claude", model: "claude-opus-5-5" })]);
  const x = exporter(w);
  await x.pass();
  expect(x.events("run.hourly").map((e) => e.kind === "run.hourly" && [e.agent, e.harness, e.provider, e.model])).toEqual([["reviewer", "claude", "claude", "claude-opus-5-5"]]);
  expect(x.events("model.hourly").map((e) => e.kind === "model.hourly" && [e.agent, e.provider, e.model])).toEqual([["reviewer", "openrouter", "openai/gpt-luna"]]);
  expect(x.bodies.join("")).not.toContain("alice");
});
