import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { append, prune } from "../../src/events/index.ts";
import { Batch, type TelemetryEvent } from "../../src/kinds/telemetry.ts";
import { startTelemetry } from "../../src/lifecycle/index.ts";
import { recordApp, reportNeed, reportStatus } from "../../src/modhost/index.ts";
import { world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// Product telemetry's kernel half through its entry: connection transitions and upgrade problems paged from the real event log,
// the daily usage count, the opt-outs and the cursor, against a capturing receiver. Synthetic data.

const fresh = sharedWorld(() => world());
const RELEASE = "core-2026.12.13.1";
const INSTALL = "7d1d1c55-8a0b-4a8e-9a43-3f5e0a2b9c11";
const ENV = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 240 } as const;
const DAY = 86_400_000;
// A fixed instant early in today's UTC day: a test's passes (two hours apart) never cross midnight.
const TODAY = new Date().toISOString().slice(0, 10);
const T0 = Date.parse(`${TODAY}T06:00:00Z`);
const YESTERDAY = new Date(T0 - DAY).toISOString().slice(0, 10);

type Answer = number | "hang";
function receiver(answers: Answer[] = []) {
  const got: Batch[] = [];
  const bodies: string[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const a = answers.shift() ?? 200;
    const body = String(init?.body);
    bodies.push(body);
    if (a === "hang") return new Promise(() => undefined);
    if (a !== 200) return new Response("{}", { status: a });
    const b = Batch.parse(JSON.parse(body));
    got.push(b);
    return Response.json({ accepted: b.events.length, rejected: 0 });
  }) as typeof globalThis.fetch;
  return { got, bodies, fetch, events: () => got.flatMap((b) => b.events) };
}

function exporter(w: World, o: { settings?: Record<string, unknown>; host?: { off?: boolean; off_reason?: "env" | "setting" | null; install_id?: string } | null; answers?: Answer[]; onSend?: () => Promise<void> | void } = {}) {
  const settings: Record<string, unknown> = { ...o.settings };
  const r = receiver(o.answers);
  let host: { install_id: string; off: boolean; off_reason: "env" | "setting" | null; since: string | null; env: typeof ENV } | null = o.host === null ? null : { install_id: o.host?.install_id ?? INSTALL, off: o.host?.off ?? false, off_reason: o.host?.off_reason ?? null, since: null, env: ENV };
  const clock = { at: T0 };
  const t = startTelemetry({
    store: w.core.store,
    ws: w.ws,
    view: { get: (_ws, k) => settings[k] },
    host: async () => host,
    release: RELEASE,
    fetch: (async (u: string | URL | Request, i?: RequestInit) => (await o.onSend?.(), r.fetch(u, i))) as typeof fetch,
    now: () => clock.at,
    random: () => 0,
  });
  return {
    t,
    r,
    clock,
    /** A pass that is due: the clock moves past any wait first. */
    pass: async () => {
      clock.at += 2 * 3_600_000;
      await t.run();
    },
    /** The owner's own save, through the settings revisions (consent is read from them). */
    save: async (k: string, v: unknown) => {
      const rev = Number((await w.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = $2", [w.ws, `setting:${k}`]))[0]?.rev ?? 0);
      const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: k }, value: v, base: rev }], "board");
      if ("kind" in r) throw new Error(`the save was refused: ${r.why}`);
    },
    host: (h: typeof host) => (host = h),
  };
}

const moduleRow = (w: World, name: string, tier: "official" | "local" | "third-party") => w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, $3, 'd', 'loaded') on conflict do nothing", [w.ws, name, tier]);
const connection = (w: World, name: string, module: string) => w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{}', 'connected')", [w.ws, name, module]);
const report = (w: World, name: string, status: "connected" | "problem" | "needs_connect", extra: Record<string, unknown> = {}) =>
  w.core.store.tx((tx) => reportStatus(tx, w.ws, name, { status, ...(status === "problem" ? { problem: "the vendor said: secret-token-123 is bad" } : {}), at: new Date(), ...extra }));
const kinds = (es: TelemetryEvent[], kind: string) => es.filter((e) => e.kind === kind);

test("transitions name official connections only; an added or local one, and every text, stays on the box", async () => {
  const w = await fresh();
  const x = exporter(w);
  // The first pass makes the cursor at the last day's log; what happens next is sent.
  await x.pass();
  await moduleRow(w, "slack", "official");
  await moduleRow(w, "github-x", "local");
  await connection(w, "slack_user", "slack");
  await connection(w, "gh_local", "github-x");
  // Added through the Board's add-connection door: its name is the owner's own word, even under an official module.
  await w.q("insert into core.added_connections (workspace_id, name, def) values ($1, 'acme_secret', '{}')", [w.ws]);
  await connection(w, "acme_secret", "slack");
  for (const c of ["slack_user", "gh_local", "acme_secret"]) {
    await report(w, c, "problem", { outage: true });
    await report(w, c, "connected");
  }
  // Yesterday's usage is due again, so this pass counts the connections as they are now.
  await w.q("update core.telemetry set usage_through = usage_through - 1 where workspace_id = $1", [w.ws]);
  await x.pass();
  const tr = kinds(x.r.events(), "connection.transition");
  expect(tr).toHaveLength(6);
  expect(tr.filter((e) => e.kind === "connection.transition" && e.connection === "slack-user").map((e) => e.kind === "connection.transition" && [e.module, e.from, e.to, e.reason, e.scope])).toEqual([
    ["slack", "connected", "problem", "unavailable", "connection"],
    ["slack", "problem", "connected", null, "connection"],
  ]);
  const back = tr.find((e) => e.kind === "connection.transition" && e.connection === "slack-user" && e.to === "connected");
  expect(back?.kind === "connection.transition" && typeof back.down_s === "number").toBe(true);
  expect(tr.filter((e) => e.kind === "connection.transition" && e.connection === "custom")).toHaveLength(4);
  const text = x.r.bodies.join("\n");
  for (const secret of ["acme_secret", "gh_local", "github-x", "secret-token-123", "slack_user:"]) expect(text).not.toContain(secret);
  // Usage names the same way: the added connection is counted, never named.
  const usage = kinds(x.r.events(), "usage.daily");
  expect(usage.length).toBeGreaterThan(0);
  const u = usage.at(-1);
  expect(u?.kind === "usage.daily" && [u.connections_connected, u.custom_connected]).toEqual([["slack-user"], 2]);
});

test("an existing install sends the last day only, never a false gap; a resend after a failure carries the same ids", async () => {
  const w = await fresh();
  await moduleRow(w, "github", "official");
  await connection(w, "github", "github");
  const old = new Date(Date.now() - 3 * DAY);
  for (let i = 0; i < 3; i++) await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: `github:old${i}`, kind: "connection.status", actor: { kind: "system" }, at: old, body: { connection: "github", module: "github", status: i % 2 ? "connected" : "problem", from: i % 2 ? "problem" : "connected", reason: null, scope: "connection" } }));
  for (let i = 0; i < 2; i++) await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: `github:new${i}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: "github", module: "github", status: i ? "connected" : "problem", from: i ? "problem" : "connected", reason: i ? null : "http_5xx", scope: "connection" } }));
  const x = exporter(w, { answers: [503] });
  await x.pass();
  expect(x.r.got).toHaveLength(0);
  const row = (await w.q("select failures, next_at from core.telemetry where workspace_id = $1", [w.ws]))[0];
  expect(row?.failures).toBe(1);
  await x.pass();
  const es = x.r.events();
  expect(kinds(es, "connection.transition")).toHaveLength(2);
  expect(kinds(es, "telemetry.gap")).toHaveLength(0);
  // The resend is the same events: the receiver dedupes them by id.
  const first = JSON.parse(x.r.bodies[0] ?? "{}").events.map((e: { id: string }) => e.id);
  expect(es.map((e) => e.id)).toEqual(first);
});

test("a batch refused for good is said as a gap in the next one; a pruned log is a gap too", async () => {
  const w = await fresh();
  await moduleRow(w, "jira", "official");
  await connection(w, "jira", "jira");
  const x = exporter(w, { answers: [200, 400] });
  await x.pass();
  await report(w, "jira", "needs_connect");
  await x.pass();
  await report(w, "jira", "connected");
  await x.pass();
  const gap = kinds(x.r.events(), "telemetry.gap");
  // Refused: the transition and this pass's usage (none: the day was sent already) are lost, and the next batch says so.
  expect(gap.map((g) => g.kind === "telemetry.gap" && [g.lost, g.pruned])).toEqual([[1, false]]);
  expect(kinds(x.r.events(), "connection.transition").map((e) => e.kind === "connection.transition" && e.to)).toEqual(["connected"]);
  // The log pruned past the cursor (a box that was off for weeks): the next batch says it.
  await report(w, "jira", "problem", { outage: true });
  await w.q("update core.telemetry set position = 0 where workspace_id = $1", [w.ws]);
  await prune(w.core.store, w.ws, new Date(Date.now() + DAY));
  await report(w, "jira", "connected");
  await x.pass();
  expect(kinds(x.r.events(), "telemetry.gap").at(-1)).toMatchObject({ pruned: true });
});

test("off stops and forgets: nothing from the off period is sent once it is on again; no updater, no send", async () => {
  const w = await fresh();
  await moduleRow(w, "linear", "official");
  await connection(w, "linear", "linear");
  const x = exporter(w);
  await x.pass();
  const sent = x.r.got.length;
  await x.save("telemetry", "off");
  await report(w, "linear", "problem", { outage: true });
  await x.pass();
  await x.save("telemetry", "on");
  await x.pass();
  // Off and on again with no pass between: what happened meanwhile is skipped all the same.
  await x.save("telemetry", "off");
  await report(w, "linear", "connected");
  await x.save("telemetry", "on");
  await x.pass();
  expect(kinds(x.r.events(), "connection.transition")).toHaveLength(0);
  expect(x.r.got.length).toBe(sent);
  // The server's own opt-out (DO_NOT_TRACK on the updater) and an install with no updater send nothing either.
  x.host({ install_id: INSTALL, off: true, off_reason: "env", since: null, env: ENV });
  await report(w, "linear", "connected");
  await x.pass();
  x.host(null);
  await x.pass();
  expect(x.r.got.length).toBe(sent);
  expect(await x.t.privacy()).toMatchObject({ on: false, off_reason: "no_updater", preview: null });
});

test("a cloned host's new id starts at the head; only a polygon.technology owner email is sent", async () => {
  const w = await fresh();
  await moduleRow(w, "notion", "official");
  await connection(w, "notion", "notion");
  const x = exporter(w, { settings: { owner_email: "Someone@Polygon.Technology " } });
  await x.pass();
  expect(x.r.got[0]?.contact_email).toBe("someone@polygon.technology");
  await report(w, "notion", "problem", { outage: true });
  const clone = randomUUID();
  x.host({ install_id: clone, off: false, off_reason: null, since: null, env: ENV });
  await x.pass();
  expect(kinds(x.r.events(), "connection.transition")).toHaveLength(0);
  const y = exporter(w, { settings: { owner_email: "someone@example.com" }, host: { install_id: clone } });
  await w.q("update core.telemetry set next_at = null, usage_through = usage_through - 2 where workspace_id = $1", [w.ws]);
  await y.pass();
  expect(y.r.got.length).toBeGreaterThan(0);
  expect(y.r.got.every((b) => !("contact_email" in b))).toBe(true);
});

test("usage counts the day; an upgrade problem carries its literals and its own release; the preview is the next batch", async () => {
  const w = await fresh();
  const agent = await w.agent("counter");
  const t1 = await w.task(agent);
  const t2 = await w.task(agent);
  await w.settled(t1);
  await w.settled(t2);
  // run.hourly is built from the attempts' own end times while the exporter's clock is pinned at T0: put both in an hour
  // that has closed before the preview, so the preview and the pass two hours on build the same event.
  const endedAt = new Date(T0 - 4 * 3_600_000);
  await w.q("update core.attempts set started_at = $2::timestamptz - interval '1 second', ended_at = $2 where workspace_id = $1", [w.ws, endedAt]);
  const yesterday = YESTERDAY;
  await w.q("update core.tasks set created_at = $2::date + interval '1 hour' where workspace_id = $1", [w.ws, yesterday]);
  await w.q("insert into core.spend_days (workspace_id, day, usd) values ($1, $2, 4.2)", [w.ws, yesterday]);
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "core", sourceId: "upgrade.problem:x", kind: "upgrade.problem", actor: { kind: "system" }, body: { fingerprint: "product-bug:upgrade-runs-github-failed", title: "Upgrade: secret title", release: "core-2026.12.12.4", tel: { check: "runs", module: "github", subject: "github", run_end: "failed" } } }));
  const x = exporter(w);
  const preview = await (async () => {
    // The cursor exists once a pass made it: the preview reads from it without moving it.
    await w.q("insert into core.telemetry (workspace_id, install_id, position, usage_through) values ($1, $2, (select position - 1 from events.heads where workspace_id = $1), $3::date - 1) on conflict do nothing", [w.ws, INSTALL, yesterday]);
    return x.t.privacy();
  })();
  expect(preview).toMatchObject({ on: true, off_reason: null });
  await x.pass();
  const es = x.r.events();
  expect(preview.preview?.events.map((e) => e.id)).toEqual(es.map((e) => e.id));
  const u = kinds(es, "usage.daily")[0];
  expect(u?.kind === "usage.daily" && { day: u.day, agents: u.agents_enabled, tasks: u.tasks_created, owner: u.tasks_by_owner, spend: u.spend_band }).toEqual({ day: yesterday, agents: 1, tasks: 2, owner: 2, spend: undefined });
  expect(kinds(es, "upgrade.problem")).toEqual([expect.objectContaining({ check: "runs", module: "github", subject: "github", run_end: "failed", release: "core-2026.12.12.4" })]);
  expect(x.r.bodies.join("")).not.toContain("secret title");
  expect((await x.t.privacy()).last).toMatchObject({ ok: true });
});

test("a secondary account's lapse is an account-scope break; an event a module appended under a kernel kind is never sent", async () => {
  const w = await fresh();
  await moduleRow(w, "google", "official");
  await connection(w, "google_workspace", "google");
  const x = exporter(w);
  await x.pass();
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: `google_workspace:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: "google_workspace", module: "google", status: "connected", scope: "account", expired: true, reason: "refresh_refused" } }));
  // A module's own append of the same kind carries its own source and a connector actor.
  await w.core.store.tx((tx) => append(tx, w.ws, { source: "google", sourceId: "forged", kind: "connection.status", actor: { kind: "connector", connection: "google_workspace", externalId: "", attestedOwner: false }, body: { connection: "google_workspace", module: "google", status: "problem", from: "connected", reason: "http_5xx", scope: "connection" } }));
  await x.pass();
  expect(kinds(x.r.events(), "connection.transition").map((e) => e.kind === "connection.transition" && [e.connection, e.scope, e.from, e.to, e.reason])).toEqual([["google-workspace", "account", "connected", "needs_connect", "refresh_refused"]]);
});

test("turned off while a page is out: its next request never goes; an opt-out on the server between passes is skipped too", async () => {
  const w = await fresh();
  await moduleRow(w, "hubspot", "official");
  await connection(w, "hubspot", "hubspot");
  let x: ReturnType<typeof exporter> | undefined;
  x = exporter(w, { onSend: async () => { if (x && x.r.bodies.length === 0) await x.save("telemetry", "off"); } });
  // More than one request's worth (500 events a batch): the owner turns telemetry off while the first is out.
  await w.core.store.tx(async (tx) => {
    for (let i = 0; i < 600; i++) await append(tx, w.ws, { source: "connections", sourceId: `hubspot:${i}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: "hubspot", module: "hubspot", status: i % 2 ? "connected" : "problem", from: i % 2 ? "problem" : "connected", reason: null, scope: "connection" } });
  });
  await x.pass();
  expect(x.r.bodies).toHaveLength(1);
  await x.save("telemetry", "on");
  await x.pass();
  // The server was off (DO_NOT_TRACK) and on again between two passes: the updater says since when. The change before it is
  // skipped, the one after it is sent, and the outage that began before it gets no recovery time.
  await report(w, "hubspot", "problem", { outage: true });
  const since = new Date(Date.now() + 1000);
  await w.q("update events.log set at = $2 where workspace_id = $1 and position = (select max(position) from events.log where workspace_id = $1)", [w.ws, new Date(since.getTime() - 500)]);
  x.host({ install_id: INSTALL, off: false, off_reason: null, since: since.toISOString(), env: ENV });
  await report(w, "hubspot", "connected");
  await w.q("update events.log set at = $2 where workspace_id = $1 and position = (select max(position) from events.log where workspace_id = $1)", [w.ws, new Date(since.getTime() + 500)]);
  const preview = await x.t.privacy();
  const before = x.r.events().length;
  await x.pass();
  const sent = kinds(x.r.events().slice(before), "connection.transition");
  expect(sent.map((e) => e.kind === "connection.transition" && [e.from, e.to, e.down_s])).toEqual([["problem", "connected", null]]);
  // The page showed exactly that next batch.
  expect(preview.preview?.events.map((e) => e.id)).toEqual(x.r.events().slice(before).map((e) => e.id));
});

test("off and on again before the first pass: nothing logged before the owner's word is sent", async () => {
  const w = await fresh();
  await moduleRow(w, "lightdash", "official");
  await connection(w, "lightdash", "lightdash");
  const x = exporter(w);
  await x.save("telemetry", "off");
  await report(w, "lightdash", "problem", { outage: true });
  await x.save("telemetry", "on");
  await x.pass();
  expect(kinds(x.r.events(), "connection.transition")).toHaveLength(0);
});

test("how an outage ended: by itself or by a person's sign-in, why, and how long; one still down has no end", async () => {
  const w = await fresh();
  await moduleRow(w, "slack", "official");
  await connection(w, "slack", "slack");
  await connection(w, "slack_user", "slack");
  const x = exporter(w);
  await x.pass();
  const sent = () => kinds(x.r.events(), "connection.transition").flatMap((e) => (e.kind === "connection.transition" ? [[e.connection, e.scope, e.from, e.to, e.reason, e.by, e.how, e.signin, e.worked === false ? "never worked" : undefined, e.cause, e.down_s === null].filter((v) => v !== undefined)] : []));
  await report(w, "slack", "connected");
  // A vendor outage that passed, then a refused refresh that read as an outage first and that a person ended.
  await report(w, "slack", "problem", { outage: true });
  await report(w, "slack", "connected");
  await report(w, "slack", "problem", { outage: true });
  await report(w, "slack", "needs_connect", { reason: "refresh_refused" });
  await report(w, "slack", "connected", { signin: { again: true } });
  expect(sent()).toEqual([]);
  await x.pass();
  expect(sent()).toEqual([
    ["slack", "connection", "connected", "problem", "unavailable", true],
    ["slack", "connection", "problem", "connected", null, "itself", "check", "unavailable", false],
    ["slack", "connection", "connected", "problem", "unavailable", true],
    ["slack", "connection", "problem", "needs_connect", "refresh_refused", true],
    ["slack", "connection", "needs_connect", "connected", null, "person", "again", "refresh_refused", false],
  ]);
  const before = sent().length;
  await report(w, "slack_user", "connected");
  // A sign-in over one that still worked is no outage; an agent's own app and one organization's sign-on leave the connection as it is.
  await report(w, "slack", "connected", { signin: { again: true, cause: "scopes_added" } });
  await w.core.store.tx((tx) => recordApp(tx, w.ws, "slack", "slack", { down: "app_outdated" }));
  // The owner's new tokens say who mended it; only the module's word that it works ends it. Another module speaks for no app of Slack's.
  await w.core.store.tx((tx) => recordApp(tx, w.ws, "slack", "slack", "reentered"));
  await w.core.store.tx((tx) => recordApp(tx, w.ws, "acme", "slack", { down: "app_outdated" }));
  await w.core.store.tx((tx) => recordApp(tx, w.ws, "slack", "slack", "up"));
  await w.core.store.tx((tx) => reportNeed(tx, w.ws, "slack_user", "sso:acme", { label: "Acme merger", value: "authorize it" }));
  await report(w, "slack_user", "needs_connect");
  // One nobody ever signed in to is set-up, not a lost connection.
  await connection(w, "slack_config", "slack");
  await report(w, "slack_config", "problem", { reason: "module_down" });
  await x.pass();
  expect(sent().slice(before)).toEqual([
    ["slack", "connection", "connected", "connected", null, "person", "again", "scopes_added", true],
    ["slack", "app", "connected", "needs_connect", "app_outdated", true],
    ["slack", "app", "needs_connect", "connected", null, "person", "again", "app_outdated", false],
    ["slack-user", "need", "connected", "needs_connect", "sso_required", true],
    ["slack-user", "connection", "connected", "needs_connect", "unauthorized", true],
    ["slack-config", "connection", "connected", "problem", "module_down", "never worked", true],
  ]);
  // One account's lapse is not another account's: a sign-in of B neither ends nor explains A's.
  const account = (body: object) =>
    w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: `slack:${randomUUID()}`, kind: "connection.status", actor: { kind: "system" }, body: { connection: "slack", module: "slack", status: "connected", scope: "account", ...body } }));
  const then = sent().length;
  await account({ account: "acme-a", expired: true, reason: "refresh_refused" });
  await account({ account: "acme-b", expired: false, was: "connected", by: "person", signin: "again" });
  await account({ account: "acme-a", expired: false, how: "call" });
  await x.pass();
  expect(sent().slice(then)).toEqual([
    ["slack", "account", "connected", "needs_connect", "refresh_refused", true],
    ["slack", "account", "connected", "connected", null, "person", "again", null, true],
    ["slack", "account", "needs_connect", "connected", null, "itself", "call", "refresh_refused", false],
  ]);
  expect(x.r.bodies.join("")).not.toContain("cme");
});
