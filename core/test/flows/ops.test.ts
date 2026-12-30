import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { mountOps, readAgents, startMetrics } from "../../src/ops/index.ts";
import { AgentId } from "../../src/kinds/index.ts";
import { closeSignin, setup } from "../signin-world.ts";

// The operator API (bearer `ops_key`) and the metrics listener (`metrics_key`) through their real entries on a real core: the answers
// are validated against the one wire fixture the provisioner's client tests against too.

afterEach(closeSignin);

const KEY = "ops-key-aaaaaaaaaaaaaaaaaaaa";
const PLANT = "sk-or-v1-PLANTED0123456789abcdef";
const wire: Record<string, unknown> = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(new URL("../fixtures/ops-wire.json", import.meta.url), "utf8")));
type Route = "pause" | "resume" | "revoke-all" | "agents";
const KEYS = { pause: "POST /v1/ops/pause", resume: "POST /v1/ops/resume", "revoke-all": "POST /v1/ops/revoke-all", agents: "GET /v1/ops/agents" } as const;
const entry = (route: Route) => z.object({ request: z.unknown().optional(), response: z.unknown(), responseNothingToRevoke: z.unknown().optional() }).parse(wire[KEYS[route]]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Whether `got` has the shape of the fixture's example: the same keys, the same kinds of value; a `steps` map holds only ok, pending or operator.
function shaped(example: unknown, got: unknown, at = ""): string | undefined {
  if (Array.isArray(example)) return Array.isArray(got) ? got.map((g) => shaped(example[0], g, `${at}[]`)).find((x) => x) : `${at} is not a list`;
  if (isRecord(example)) {
    if (!isRecord(got)) return `${at} is not an object`;
    if (at.endsWith("steps")) return Object.values(got).every((v) => v === "ok" || v === "pending" || v === "operator") ? undefined : `${at} holds a value outside ok, pending, operator`;
    const keys = (o: Record<string, unknown>) => Object.keys(o).sort().join();
    if (keys(example) !== keys(got)) return `${at} has keys ${keys(got)}, the fixture's are ${keys(example)}`;
    return Object.keys(example).map((k) => shaped(example[k], got[k], `${at}.${k}`)).find((x) => x);
  }
  return typeof example === typeof got ? undefined : `${at} is a ${typeof got}, the fixture's is a ${typeof example}`;
}

type OpsDeps = Parameters<typeof mountOps>[1];
type Updater = NonNullable<OpsDeps["updater"]>;
const stubUpdater = (calls: string[], o: { hold?: { refused: string } } = {}): Updater => ({
  hold: async (reason) => (calls.push(`hold ${reason}`), o.hold ?? { revision: 7 }),
  resume: async () => (calls.push("resume"), { resumed: true as const }),
  offboard: async () => (calls.push("offboard"), { ok: true as const }),
});

async function boot(o: { noRevoke?: boolean; disconnectMs?: number; updater?: Updater; stall?: string } = {}) {
  const s = await setup(o.noRevoke ? { noRevoke: true } : {});
  const w = s.w;
  const live = { key: KEY as string | undefined, stall: o.stall as string | undefined };
  const real = w.host.signin;
  const deps: OpsDeps = {
    store: w.core.store,
    ws: w.ws,
    key: () => live.key,
    settings: w.core.settings,
    work: () => w.core.work,
    identity: w.core.identity,
    // A vendor that never answers: the connection named in `stall`.
    signin: { disconnect: (c, a) => (c === live.stall ? new Promise(() => undefined) : real.disconnect(c, a)) },
    transport: (c) => w.host.registry.connection(c)?.transport,
    ...(o.updater ? { updater: o.updater } : {}),
    ...(o.disconnectMs ? { disconnectMs: o.disconnectMs } : {}),
  };
  mountOps(s.http, deps);
  const call = async (route: Route, body: unknown = {}, key: string | null = KEY) => {
    const [method = "GET", path = ""] = KEYS[route].split(" ");
    const res = await fetch(`${s.http.url}${path}`, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
    const json: unknown = await res.json().catch(() => undefined);
    // Every answer the kernel gives has the fixture's shape; a refusal is `{ error }` with its status.
    if (res.status === 200) expect(shaped(entry(route).response, json), JSON.stringify(json)).toBeUndefined();
    else if (res.status !== 401) expect(Object.keys(isRecord(json) ? json : {})).toEqual(["error"]);
    return { status: res.status, json };
  };
  return { s, w, deps, live, call };
}

test("no key or a wrong one is refused on every route, and an install without an ops_key refuses all", async () => {
  const { call, live } = await boot();
  for (const route of ["pause", "resume", "revoke-all", "agents"] as const) {
    expect((await call(route, {}, null)).status).toBe(401);
    expect((await call(route, {}, `${KEY}x`)).status).toBe(401);
    expect((await call(route, {}, "short")).status).toBe(401);
  }
  live.key = undefined;
  expect((await call("agents", {}, KEY)).status).toBe(401);
  expect((await call("revoke-all", {}, KEY)).status).toBe(401);
});

test("pause {agent} stops that agent and resume restores only what the pause changed; the agent list and metrics carry no free text", async () => {
  const { s, w, call } = await boot();
  const gate = Promise.withResolvers<void>();
  // alpha has a run in flight on a task whose words are planted; beta's run fails with a planted reason.
  const alpha = await w.agent("alpha");
  const beta = await w.agent("beta");
  await w.db.owner.tx((tx) => tx.query("update core.agents set name = $2 where id = $1", [beta, `${PLANT} beta`]));
  const running = Promise.withResolvers<void>();
  w.bodies.set(alpha, async () => (running.resolve(), await gate.promise, {}));
  w.bodies.set(beta, async () => ({ unfinished: { why: `boom ${PLANT}`, code: "failed" as const, cause: "failed" as const } }));
  const task = await w.task(alpha, { title: PLANT, body: PLANT });
  const failing = await w.task(beta, { title: PLANT, body: PLANT });
  await w.settled(failing);
  await running.promise;

  const list = await call("agents");
  const rows = z.array(z.object({ key: z.string(), state: z.string(), error: z.object({ code: z.string(), count: z.number() }) })).parse(list.json);
  expect(rows.find((r) => r.key === "alpha")?.state).toBe("running");
  expect(rows.find((r) => r.key === "beta")).toMatchObject({ state: "idle", error: { code: "failed", count: 1 } });
  expect(JSON.stringify(list.json)).not.toContain(PLANT);

  // Metrics: its own listener, the key, opaque and enumerated.
  const read = () => readAgents(w.core.store, w.ws);
  expect(startMetrics({ port: 0, key: () => undefined, read })).toBeUndefined();
  const metrics = startMetrics({ port: 0, hostname: "127.0.0.1", key: () => KEY, read });
  if (!metrics) throw new Error("no metrics listener");
  try {
    const at = `http://127.0.0.1:${metrics.port}/metrics`;
    expect((await fetch(at)).status).toBe(401);
    expect((await fetch(at, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const text = await (await fetch(at, { headers: { authorization: `Bearer ${KEY}` } })).text();
    expect(text).toContain('aidenhq_agent_state{agent="alpha",state="running"} 1');
    expect(text).toContain('aidenhq_agent_errors{agent="beta",code="failed"} 1');
    expect(text).not.toContain(PLANT);
    // Never on the board's listener, key or not.
    const onBoard = await fetch(`${s.http.url}/metrics`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(onBoard.status).toBe(404);
    expect(await onBoard.text()).not.toContain("aidenhq_agent");
  } finally {
    await metrics.stop();
  }

  // Pause alpha: off by a revision of the operator's, its live run stopped.
  const paused = await call("pause", { agent: "alpha" });
  expect(paused).toEqual({ status: 200, json: { ok: true } });
  expect((await w.q("select enabled from core.agents where id = $1", [alpha]))[0].enabled).toBe(false);
  expect((await w.q("select state from core.attempts where task_id = $1", [task]))[0].state).toBe("superseded");
  expect((await call("agents")).json).toContainEqual(expect.objectContaining({ key: "alpha", state: "disabled" }));
  expect((await call("resume", { agent: "alpha" })).json).toEqual({ ok: true });
  expect((await w.q("select enabled from core.agents where id = $1", [alpha]))[0].enabled).toBe(true);

  // An agent the owner had already turned off: pausing changes nothing and resume leaves it off.
  const cur = (await w.core.settings.read(w.ws, [{ kind: "agent", agent: AgentId.parse(beta), field: "enabled" }]))[0];
  await w.core.settings.save(w.ws, { changes: [{ subject: { kind: "agent", agent: AgentId.parse(beta), field: "enabled" }, value: false, base: cur?.rev ?? 0 }], by: { kind: "user", user: w.ownerId }, authority: "owner", via: "board" });
  expect((await call("pause", { agent: "beta" })).status).toBe(200);
  expect((await call("resume", { agent: "beta" })).status).toBe(200);
  expect((await w.q("select enabled from core.agents where id = $1", [beta]))[0].enabled).toBe(false);
  expect((await call("pause", { agent: "nobody" })).status).toBe(404);
  expect((await call("pause", { agent: "bad agent!" })).status).toBe(400);

  // Every authenticated call left an audit event, with no more than the route, the agent and the outcome.
  const audits = await w.events("ops.audit");
  expect(audits.length).toBeGreaterThanOrEqual(8);
  expect(JSON.stringify(audits.map((e) => e.body))).not.toContain(PLANT);
  gate.resolve();
}, 60_000);

test("pause {agent} saves the pause but answers a refusal for a run it could not stop", async () => {
  const { w, call } = await boot();
  const gate = Promise.withResolvers<void>();
  // Its body has begun, so the run was admitted: a spawned run the pause beats to admission is refused as agent_off and holds nothing.
  const running = Promise.withResolvers<void>();
  const alpha = await w.agent("alpha");
  w.bodies.set(alpha, async () => (running.resolve(), await gate.promise, {}));
  const task = await w.task(alpha);
  await running.promise;
  // The run waits on a send whose outcome is unknown: stopping it would hide that.
  await w.q("update core.tasks set status = 'waiting_owner', waiting_on = jsonb_build_object('kind', 'delivery', 'wait', 'w:delivery', 'write', gen_random_uuid()::text, 'run', 'r') where id = $1", [task]);
  try {
    const paused = await call("pause", { agent: "alpha" });
    expect(paused.status).toBe(409);
    expect(JSON.stringify(paused.json)).toContain("resolve the delivery this task waits on first");
    expect((await w.q("select enabled from core.agents where id = $1", [alpha]))[0].enabled).toBe(false);
    expect((await w.events("ops.audit")).map((e) => e.body)).toContainEqual({ route: "pause", agent: "alpha", result: "error 409" });
  } finally {
    gate.resolve();
  }
}, 30_000);

test("the instance pause and resume go to the host's updater, and are refused without one", async () => {
  const calls: string[] = [];
  const { call, deps, w } = await boot({ updater: stubUpdater(calls) });
  expect(await call("pause")).toEqual({ status: 200, json: { ok: true } });
  expect(await call("resume")).toEqual({ status: 200, json: { ok: true } });
  expect(calls).toEqual(["hold paused by the platform operator", "resume"]);
  deps.updater = stubUpdater(calls, { hold: { refused: "an upgrade holds this install" } });
  expect(await call("pause")).toEqual({ status: 409, json: { error: "an upgrade holds this install" } });
  delete deps.updater;
  expect((await call("pause")).status).toBe(409);
  expect((await call("resume")).status).toBe(409);
  // No connection accounts and no host: nothing to revoke.
  expect(await call("revoke-all")).toEqual({ status: 200, json: { steps: {} } });
  expect((await w.events("ops.audit")).length).toBeGreaterThanOrEqual(6);
}, 60_000);

test("revoke-all fences new access, ends sessions, revokes every connection while adapters run, and reports a vendor that times out as pending", async () => {
  const calls: string[] = [];
  // What the vendor had revoked when the host was told to stop everything.
  let revokedFirst = -1;
  const updater = { ...stubUpdater(calls), offboard: async () => ((revokedFirst = s.v.stats.revoked.length), calls.push("offboard"), { ok: true as const }) };
  const { s, w, deps, live, call } = await boot({ updater, disconnectMs: 5000, stall: "sgn-glean" });
  await s.connect("sgn-dyn", { account: "a" });
  await s.connect("sgn-dyn", { account: "b" });
  await s.connect("sgn-glean");
  const user = async () => (await w.q("select disabled_at from core.users where workspace_id = $1 and role = 'owner'", [w.ws]))[0];
  expect(await w.core.identity.session(s.cookie)).toBeDefined();
  expect((await user()).disabled_at).toBeNull();
  // A wrong key fences nothing.
  expect((await call("revoke-all", {}, "wrong")).status).toBe(401);
  expect(await w.core.identity.session(s.cookie)).toBeDefined();

  const first = await call("revoke-all");
  const steps = z.object({ steps: z.record(z.string(), z.string()) }).parse(first.json).steps;
  expect(steps).toEqual({ "sgn-dyn/a": "ok", "sgn-dyn/b": "ok", [Object.keys(steps).find((k) => k.startsWith("sgn-glean/")) ?? "sgn-glean/default"]: "pending", host: "ok" });
  expect(calls).toEqual(["offboard"]);
  expect(revokedFirst).toBeGreaterThanOrEqual(2);
  // The vendor was asked while the adapters ran, once for each account that answered.
  expect(s.v.stats.revoked.length).toBeGreaterThanOrEqual(2);
  // No fresh session: the cookie is dead, a fresh OIDC sign-in is refused, and so is a password one.
  expect(await w.core.identity.session(s.cookie)).toBeUndefined();
  expect(await w.core.identity.oidcSession(w.ws, { issuer: "https://idp.example", subject: "owner" }, async () => true)).toMatchObject({ kind: "refused" });
  expect((await user()).disabled_at).not.toBeNull();

  // Run again once the vendor answers: only what was pending is left to do, and it is done.
  live.stall = undefined;
  const second = z.object({ steps: z.record(z.string(), z.string()) }).parse((await call("revoke-all")).json).steps;
  expect(Object.fromEntries(Object.entries(second).filter(([k]) => k !== "host"))).toEqual({ [Object.keys(steps).find((k) => k.startsWith("sgn-glean/")) ?? ""]: "ok" });
  expect(deps.ws).toBe(w.ws);

  // The mark is the database's, so a restarted core refuses the same.
  const again = await w.restart();
  try {
    expect(await again.identity.oidcSession(w.ws, { issuer: "https://idp.example", subject: "owner" }, async () => true)).toMatchObject({ kind: "refused" });
  } finally {
    await again.close();
  }
}, 90_000);

test("a connection whose vendor has no revocation is left to the operator", async () => {
  const { s, call } = await boot({ noRevoke: true });
  await s.connect("sgn-dyn", { account: "a" });
  expect((await call("revoke-all")).json).toEqual({ steps: { "sgn-dyn/a": "operator" } });
}, 60_000);
