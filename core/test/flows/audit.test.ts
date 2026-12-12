import { afterEach, expect, test } from "bun:test";
import { ACCOUNT_TOOL, PAIR_START_TOOL } from "@aidenhq/core-sdk/adapter";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { boardPart } from "../../src/board/index.ts";
import { append } from "../../src/events/index.ts";
import { startHttp, type Http } from "../../src/http/index.ts";
import { AttemptId, TaskId } from "../../src/kinds/index.ts";
import { adapterClient, netPolicy } from "../../src/modhost/index.ts";
import { mountOps } from "../../src/ops/index.ts";
import { comment } from "../../src/work/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { boardCaller, owner as person } from "../board-world.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// The audit log reads the one event log: every person's board action appears once, the operator's as Operator, and
// agents' or connectors' events never appear. Filters and the position cursor page it newest first. Driven over the Board's
// HTTP gate as the signed-in owner, on a module host with one adapter connection to sign in to.

const OPS_KEY = "0123456789abcdef0123456789abcdef";
const Audit = z.object({
  rows: z.array(z.object({ position: z.string(), at: z.string(), person: z.object({ id: z.string(), email: z.string(), name: z.string() }).nullable(), action: z.string(), target: z.string(), detail: z.string() })),
  people: z.array(z.object({ id: z.string(), email: z.string(), name: z.string() })),
  actions: z.array(z.string()),
  windowDays: z.number().int(),
});
type Audit = z.infer<typeof Audit>;

let x: HostWorld | undefined;
let http: Http | undefined;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await http?.stop();
  http = undefined;
  await x?.close();
  x = undefined;
  for (const c of closers.splice(0)) await c();
});

const set = (key: string, value: unknown, base: number) => ({ subject: { kind: "setting" as const, key }, value, base });

// A module with one connection linked by an adapter, so the owner can Connect and Disconnect it.
function vendorModule(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-audit-"));
  mkdirSync(join(root, "vendor"));
  writeFileSync(
    join(root, "vendor", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^2.0.0
name: vendor
title: Vendor
description: A connection the owner signs in to.
connections:
  vendor: { transport: { kind: adapter, service: vendor-live }, tools: { read: [owner] } }
  chat: { transport: { kind: adapter, service: chat-live }, tools: { write: [send] }, sends: { send: { none: "a test write with no message text" } } }
signins:
  - { id: vendor, label: Vendor, connection: vendor, route: {}, missing: not linked, stopped: stopped, disconnect: true }
`,
  );
  return root;
}

// A world with a scripted executor and reviewer, so a write can reach a pending decision, and one agent that holds one.
async function open() {
  const executor: Executor = { execute: async () => ({ outcome: "delivered", result: { ok: true } }) };
  const review: ReviewHook = async () => ({ decision: "approve", reason: "fine" });
  const mcp = await fakeMcp({ tools: [] });
  closers.push(() => mcp.close());
  let client: ReturnType<typeof adapterClient> | undefined;
  const lazy = () => {
    if (!client) throw new Error("the world is not up yet");
    return client;
  };
  const w = (x = await hostWorld({
    parts: { board: boardPart },
    withBoard: { listen: { port: 0, hostname: "127.0.0.1" } },
    dirs: { official: vendorModule() },
    net: netPolicy({ allow: [`127.0.0.1:${mcp.port}`], allowHttp: true }),
    executor,
    review,
    adapter: {
      execute: (a) => lazy().execute(a),
      account: (c) => lazy().account(c),
      read: (c, t, a, ms) => lazy().read(c, t, a, ms),
      pair: { start: (c, a) => lazy().pair.start(c, a), status: (c) => lazy().pair.status(c), submit: (c, v) => lazy().pair.submit(c, v), cancel: (c) => lazy().pair.cancel(c), unpair: (c) => lazy().pair.unpair(c) },
    },
  }));
  const text = (v: unknown) => ({ sent: true as const, result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
  const call: NonNullable<Parameters<typeof adapterClient>[0]["call"]> = async (c) => (c.tool === PAIR_START_TOOL ? text({ kind: "qr", value: "vendor://login", expires_in: 300, interval: 2 }) : c.tool === ACCOUNT_TOOL ? text({ account: "chat:1" }) : text({ ok: true }));
  client = adapterClient({ store: w.core.store, ws: w.ws, vault: w.vault.vault, locate: () => ({ service: "vendor-live", url: "http://adapter.test/vendor" }), call });
  const owner = w.ownerId;
  await w.q("update core.connections set status = 'connected', account = 'chat:1' where workspace_id = $1 and name = 'chat'", [w.ws]);
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'sha256:test', 'loaded', true)", [w.ws]);
  await w.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, 'alpha', 'apps-platform', 'app-maintainer', '{}')", [w.ws]);
  const board = boardCaller(w);
  // A route answers 200 with its body, or the refusal's status and `{ code, why }`.
  const call_ = async (method: "GET" | "POST", path: string, input: Record<string, unknown> = {}, params: Record<string, string> = {}) => {
    const r = await board.call(method, path, { input, params });
    expect(r.status).toBe(200);
    return r.body;
  };
  const read = async (input: Record<string, unknown> = {}): Promise<Audit> => Audit.parse(await call_("GET", "/api/audit", input));
  const rev = async (key: string): Promise<number> => (await w.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = $2", [w.ws, key]))[0]?.rev ?? 0;
  const grantTools = (agent: string, connection: string, tools: string[]) => Promise.all(tools.map((t) => w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, agent, connection, t])));
  return { w, owner, call: call_, read, rev, grantTools, mcp };
}

async function pending(w: HostWorld): Promise<{ id: string; digest: string; task_id: TaskId }> {
  const d = await until("a pending decision", async () => (await w.q("select d.id, d.digest, d.task_id from core.decisions d join core.writes w on w.id = d.write_id where d.state = 'pending' and w.task_id is not null order by d.id limit 1"))[0]);
  const r = z.object({ id: z.string(), digest: z.string(), task_id: z.string() }).parse(d);
  return { id: r.id, digest: r.digest, task_id: TaskId.parse(r.task_id) };
}

test("one event each for a decision, a setting, a comment, accounts, connections, apps and the operator", async () => {
  const { w, owner, call, read, rev, grantTools, mcp } = await open();
  // A setting saved (autonomy off), so a write reaches the owner's decision.
  const saved = await w.core.settings.ownerSave(w.ws, owner, [set("autonomy", "off", await rev("setting:autonomy"))], "board");
  expect(saved).not.toMatchObject({ kind: "refused" });
  const agent = await w.agent("mailer");
  await grantTools(agent, "chat", ["send"]);
  w.bodies.set(agent, async (ctx) => {
    await ctx.tool("w", { connection: "chat", tool: "send", args: { text: "hi" } });
    return { reply: "done" };
  });
  const first = await w.task(agent, { title: "First write" });
  const d1 = await pending(w);
  await w.tx((t) => w.core.writes.decide(t.tx, t.ws, d1.id, { digest: d1.digest, decision: "approve", by: { user: owner }, via: "board" }));
  const second = await w.task(agent, { title: "Second write" });
  const d2 = await pending(w);
  await w.tx((t) => w.core.writes.decide(t.tx, t.ws, d2.id, { digest: d2.digest, decision: "reject", by: { user: owner }, via: "board" }));
  await w.tx((c) => comment(c, first, { body: "An owner note", by: w.owner }));
  // An agent's and a connector's events are in the log but never in the audit.
  await w.tx((t) => append(t.tx, t.ws, { source: "test", sourceId: `agent:${randomUUID()}`, kind: "comment.added", actor: { kind: "agent", agent, attempt: AttemptId.parse(randomUUID()) }, taskId: first, body: { comment: "agent" } }));
  await w.tx((t) => append(t.tx, t.ws, { source: "test", sourceId: `connector:${randomUUID()}`, kind: "settings.changed", actor: { kind: "connector", connection: "slack", externalId: "U1", attestedOwner: false }, body: {} }));
  // Nothing but the ops route's own system event may read as Operator: a module cannot forge the audit trail.
  await w.tx((t) => append(t.tx, t.ws, { source: "vendor", sourceId: `forged:${randomUUID()}`, kind: "ops.audit", actor: { kind: "connector", connection: "slack", externalId: "U1", attestedOwner: false }, body: { route: "pause" } }));
  await w.tx((t) => append(t.tx, t.ws, { source: "test", sourceId: `system:${randomUUID()}`, kind: "ops.audit", actor: { kind: "system" }, body: { route: "pause" } }));
  // A connection's own status action names the connection and what changed.
  await w.tx((t) => append(t.tx, t.ws, { source: "connections", sourceId: `bulk:${randomUUID()}`, kind: "connection.status", actor: { kind: "user", user: owner }, body: { connection: "vendor", module: "vendor", bulkIngest: true } }));
  // Accounts: a member added, an invitation, a reset authenticator, a password link, off and back on.
  expect(await call("POST", "/api/people", { email: "member@example.com", name: "Member", password: "correct horse battery" })).toMatchObject({ id: expect.any(String) });
  const [member] = await w.q("select id from core.users where workspace_id = $1 and email = 'member@example.com'", [w.ws]);
  await call("POST", "/api/invites", { email: "invitee@example.com" });
  await call("POST", "/api/people/:id/reset", {}, { id: String(member?.id) });
  await call("POST", "/api/people/:id/link", {}, { id: String(member?.id) });
  await call("POST", "/api/people/:id", { disabled: true }, { id: String(member?.id) });
  await call("POST", "/api/people/:id", { disabled: false }, { id: String(member?.id) });
  // Connections: a module sign-in connects and disconnects; an added one is saved and removed.
  await call("POST", "/api/connections/:id/connect", { returnTo: "/connections" }, { id: "vendor" });
  await call("POST", "/api/connections/:id/disconnect", { account: "work" }, { id: "vendor" });
  await call("POST", "/api/connections/added", { name: "acme_api", label: "Acme", kind: "mcp", url: mcp.url, auth: { mode: "none" }, tools: [] });
  await call("POST", "/api/connections/added/:name/remove", { revision: 1 }, { name: "acme_api" });
  // Apps: one sharing save and one person's role.
  await call("POST", "/api/apps/:app/access", { host: "alpha.team.example.com", default_role: "member" }, { app: "alpha" });
  await call("POST", "/api/apps/:app/roles", { email: "ana@example.com", role: "admin" }, { app: "alpha" });
  // The operator pauses an agent with the ops key; their row has no board account.
  const auditor = await w.agent("auditor");
  http = startHttp({ port: 0, hostname: "127.0.0.1" });
  mountOps(http, { store: w.core.store, ws: w.ws, key: () => OPS_KEY, settings: w.core.settings, work: () => w.core.work, identity: w.core.identity, transport: () => undefined });
  const paused = await fetch(`${http.url}/v1/ops/pause`, { method: "POST", headers: { authorization: `Bearer ${OPS_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ agent: "auditor" }) });
  expect(paused.status).toBe(200);

  const got = await read();
  const by = (action: string) => got.rows.filter((r) => r.action === action);
  expect(by("decision.made")).toHaveLength(2);
  expect(by("settings.changed")).toHaveLength(1);
  expect(by("comment.added")).toHaveLength(1);
  expect(by("account.member_added")).toHaveLength(1);
  expect(by("account.invited")).toHaveLength(1);
  expect(by("account.authenticator_reset")).toHaveLength(1);
  expect(by("account.password_link")).toHaveLength(1);
  expect(by("account.disabled")).toHaveLength(1);
  expect(by("account.enabled")).toHaveLength(1);
  expect(by("connection.connect_started")).toHaveLength(1);
  expect(by("connection.disconnected")).toHaveLength(1);
  expect(by("connection.added")).toHaveLength(1);
  expect(by("connection.removed")).toHaveLength(1);
  expect(by("app.access")).toHaveLength(1);
  expect(by("app.role")).toHaveLength(1);
  expect(by("ops.audit")).toHaveLength(1);
  // The right person, target and detail on the rows a person made; the operator has none.
  for (const r of got.rows.filter((r) => r.action !== "ops.audit")) expect(r.person).toEqual({ id: String(owner), email: person.email, name: person.name });
  expect(by("decision.made")[0]!.target).toMatch(/^T-\d+ · /);
  expect(by("decision.made").map((r) => r.detail).sort()).toEqual(["Approved via board", "Rejected via board"]);
  expect(by("settings.changed")[0]!.target).toBe("autonomy");
  expect(by("settings.changed")[0]!.detail).toBe("Saved");
  expect(by("comment.added")[0]!.target).toMatch(/^T-\d+ · /);
  expect(by("comment.added")[0]!.detail).toBe("Comment");
  expect(by("account.member_added")[0]).toMatchObject({ target: "member@example.com", detail: "Member added" });
  expect(by("account.invited")[0]).toMatchObject({ target: "invitee@example.com", detail: "Invitation link made" });
  expect(by("account.authenticator_reset")[0]).toMatchObject({ target: "member@example.com", detail: "Authenticator reset" });
  expect(by("account.password_link")[0]).toMatchObject({ target: "member@example.com", detail: "Password link made" });
  expect(by("account.disabled")[0]).toMatchObject({ target: "member@example.com", detail: "Turned off" });
  expect(by("account.enabled")[0]).toMatchObject({ target: "member@example.com", detail: "Turned on" });
  expect(by("connection.connect_started")[0]).toMatchObject({ target: "vendor", detail: "Connect started" });
  expect(by("connection.disconnected")[0]).toMatchObject({ target: "vendor", detail: "Disconnected work" });
  expect(by("connection.status")[0]).toMatchObject({ target: "vendor", detail: "Bulk ingest on" });
  expect(by("connection.added")[0]).toMatchObject({ target: "acme_api", detail: "Added" });
  expect(by("connection.removed")[0]).toMatchObject({ target: "acme_api", detail: "Removed" });
  expect(by("app.access")[0]).toMatchObject({ target: "alpha", detail: "host alpha.team.example.com · default role member" });
  expect(by("app.role")[0]).toMatchObject({ target: "alpha", detail: "ana@example.com → admin" });
  expect(by("ops.audit")[0]).toMatchObject({ person: null, target: "pause", detail: "auditor · ok" });
  // Only person and known operator events: no agent's or connector's, and no raw bodies.
  expect(got.people.map((p) => p.email)).toEqual([person.email, "member@example.com"]);
  for (const action of ["account.authenticator_reset", "account.disabled", "account.enabled", "account.invited", "account.member_added", "account.password_link", "app.access", "app.role", "comment.added", "connection.added", "connection.connect_started", "connection.disconnected", "connection.removed", "decision.made", "ops.audit", "settings.changed"]) expect(got.actions).toContain(action);
  for (const r of got.rows) expect(Object.keys(r).sort()).toEqual(["action", "at", "detail", "person", "position", "target"]);
  expect(JSON.stringify(got.rows)).not.toContain("subjects");
  expect(JSON.stringify(got.rows)).not.toContain("backfilled");
  // The member's own row is on the page but no event was ever recorded for them by another actor.
  expect(got.rows.some((r) => r.person?.id === String(member?.id))).toBe(false);
  // The agent's pause row is the operator's alone (the settings change it made is a system actor, not a person).
  expect((await w.q("select count(*)::int as n from events.log where kind = 'settings.changed' and actor->>'kind' = 'system' and workspace_id = $1", [w.ws]))[0]?.n).toBe(1);
  expect(Number((await w.q("select count(*)::int as n from events.log where kind = 'comment.added' and actor->>'kind' = 'agent' and workspace_id = $1", [w.ws]))[0]?.n)).toBeGreaterThan(0);
  expect((await w.q("select count(*)::int as n from events.log where kind = 'settings.changed' and actor->>'kind' = 'connector' and workspace_id = $1", [w.ws]))[0]?.n).toBe(1);
  // The board's app sharing and role changes keep the My apps Access page's history and write one audit event each.
  expect((await w.q("select subject, before, after from core.app_access_log order by id")).map((r) => [r.subject, r.before, r.after])).toEqual([
    ["(default)", "blocked", "member"],
    ["ana@example.com", null, "admin"],
  ]);

  // Filters narrow the same window; the cursor pages by (at, position), newest first.
  const mine = await read({ person: String(owner) });
  expect(mine.rows.every((r) => r.person?.id === String(owner))).toBe(true);
  expect(mine.rows.some((r) => r.action === "ops.audit")).toBe(false);
  const ops = await read({ action: "ops.audit" });
  expect(ops.rows.map((r) => r.action)).toEqual(["ops.audit"]);
  const today = await read({ from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() });
  expect(today.rows.length).toBe(got.rows.length);
  const future = await read({ from: new Date(Date.now() + 86_400_000).toISOString() });
  expect(future.rows).toEqual([]);
  const firstPage = await read({ limit: 2 });
  expect(firstPage.rows).toHaveLength(2);
  const secondPage = await read({ limit: 2, after: firstPage.rows[1]!.position });
  expect(secondPage.rows).toHaveLength(2);
  expect(secondPage.rows[0]!.position).not.toBe(firstPage.rows[1]!.position);
  expect(new Set([...firstPage.rows, ...secondPage.rows].map((r) => r.position)).size).toBe(4);
  // A cursor row no longer in the log (pruned) has nothing after it: the newest page is not replayed.
  expect((await read({ after: "999999999" })).rows).toEqual([]);
});

test("backfilled app role changes keep their own time and page behind a newer row", async () => {
  const { w, owner, call, read, rev, grantTools, mcp } = await open();
  // An older Access-page log row that names a board account, as it exists before the migration runs.
  const ago = new Date(Date.now() - 3 * 86_400_000);
  await w.q("insert into core.app_access_log (workspace_id, app, subject, before, after, by, at) values ($1, 'alpha', 'ana@example.com', 'blocked', 'admin', 'O@X.test', $2)", [w.ws, ago]);
  const sql = readFileSync(new URL("../fixtures/squashed-migrations/202612110345_audit_backfill.sql", import.meta.url), "utf8");
  await w.q(sql);
  // Running it again writes nothing new.
  await w.q(sql);
  // A new app-role audit event at the head, after the migration.
  await call("POST", "/api/apps/:app/roles", { email: "bo@example.com", role: "member" }, { app: "alpha" });
  const got = await read({ person: String(owner) });
  expect(got.rows.map((r) => [r.action, r.target, r.detail, r.at])).toEqual([
    ["app.role", "alpha", "bo@example.com → member", expect.any(String)],
    ["app.role", "alpha", "ana@example.com blocked → admin", ago.toISOString()],
  ]);
  // The backfilled row sits at a higher position than the newer event but sorts by its own time: the page after the
  // newer row still reaches it.
  const first = await read({ limit: 1 });
  expect(first.rows[0]!.detail).toBe("bo@example.com → member");
  const next = await read({ limit: 1, after: first.rows[0]!.position });
  expect(next.rows.map((r) => r.detail)).toEqual(["ana@example.com blocked → admin"]);
  expect((await w.q("select count(*)::int as n from events.log where kind = 'app.role' and workspace_id = $1", [w.ws]))[0]?.n).toBe(2);
});

test("a module save is one settings row, not its host signal", async () => {
  const { w, owner, read } = await open();
  const saved = await w.core.settings.ownerSave(w.ws, owner, [{ subject: { kind: "module", module: "vendor" }, value: { on: false }, base: 0 }], "board");
  expect(saved).not.toMatchObject({ kind: "refused" });
  // The host still gets its own module.changed event; the audit reads the setting the person saved.
  await until("the host's own event", async () => (await w.q("select 1 from events.log where kind = 'module.changed' and workspace_id = $1", [w.ws])).length > 0 || undefined);
  const got = await read();
  expect(got.rows.map((r) => r.action)).toEqual(["settings.changed"]);
  expect(got.rows[0]).toMatchObject({ target: "module:vendor", detail: "Saved" });
  expect(got.actions).toEqual(["settings.changed"]);
});

test("an account change and its audit row commit together", async () => {
  const { w } = await open();
  const before = (await w.q("select count(*)::int as n from core.users where email = 'new@example.com'"))[0]?.n;
  await expect(
    w.core.identity.signUp(w.ws, { email: "new@example.com", name: "New", password: "another long password" }, "member", undefined, async () => {
      throw new Error("audit failed");
    }),
  ).rejects.toThrow("audit failed");
  expect((await w.q("select count(*)::int as n from core.users where email = 'new@example.com'"))[0]?.n).toBe(before);
});

