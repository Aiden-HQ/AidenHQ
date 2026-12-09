import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { reportStatus } from "../../src/modhost/index.ts";
import { moduleScope, NO_MODULES, startHostApply, type Change, type HostConfig, type HostResult, type UpdaterClient } from "../../src/settings/index.ts";
import { until } from "../until.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let w: SettingsWorld | undefined;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await w?.close();
  w = undefined;
});
const Out = z.object({ say: z.string() });
const set = (key: string, value: unknown, base: number): Change => ({ subject: { kind: "setting", key }, value, base });
const paid = (usd: number) => async () => ({ value: { say: "hi" }, receipt: { model: "m", costUsd: usd, tokens: {} } });

// One model step of `usd` on a fresh task; resolves to the attempt's end.
async function modelRun(x: SettingsWorld, agent: Parameters<SettingsWorld["task"]>[0], usd: number) {
  x.bodies.set(agent, async (ctx) => (await ctx.model("m#1", { schema: Out, estimateUsd: usd, call: paid(usd) }), {}));
  const task = await x.task(agent);
  await x.settled(task);
  return (await x.attempts(task))[0];
}

test("a settings change applies live with undo", async () => {
  const x = (w = await settingsWorld());
  const agent = await x.agent("a");
  expect(await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 1, 0)], "board")).toMatchObject({ rev: { "setting:spend_day_usd": 1 } });
  expect((await modelRun(x, agent, 0.9))?.state).toBe("done");
  expect((await modelRun(x, agent, 0.2))?.why).toContain("spend_limit");
  const raised = await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 2, 1)], "board");
  expect((await modelRun(x, agent, 0.2))?.state).toBe("done");
  if ("kind" in raised) throw new Error(raised.why);
  await x.s.undo(x.ws, raised.revision, x.ownerId);
  expect(await x.value("spend_day_usd")).toBe(1);
  expect((await modelRun(x, agent, 0.2))?.why).toContain("spend_limit");
});

test("a saved limit binds the next reservation", async () => {
  const x = (w = await settingsWorld());
  const agent = await x.agent("a");
  await x.s.ownerSave(x.ws, x.ownerId, [set("task_usd", 0.05, 0)], "board");
  expect((await modelRun(x, agent, 0.06))?.why).toContain("Task spend cap reached");
  await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 0.01, 0)], "board");
  expect(await x.core.store.tx((tx) => x.core.billing.reserveKeyed(tx, x.ws, { key: "embed:1", component: "search", estimateUsd: 0.02 }))).toMatchObject({ code: "spend_limit" });
});

test("the day limit is install-wide", async () => {
  const x = (w = await settingsWorld());
  const other = crypto.randomUUID();
  await x.db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [other]));
  await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 0.01, 0)], "board");
  const ws2 = z.uuid().brand<"WorkspaceId">().parse(other);
  expect(await x.core.store.tx((tx) => x.core.billing.reserveKeyed(tx, ws2, { key: "embed:2", component: "search", estimateUsd: 0.02 }))).toMatchObject({ code: "spend_limit" });
});

test("a day of spend starts at the owner's midnight", async () => {
  const x = (w = await settingsWorld());
  await x.s.ownerSave(x.ws, x.ownerId, [set("timezone", "Pacific/Kiritimati", 0)], "board");
  await x.core.store.tx((tx) => x.core.billing.reserveKeyed(tx, x.ws, { key: "embed:tz", component: "search", estimateUsd: 0.01 }));
  const [row] = await x.q("select to_char(day, 'YYYY-MM-DD') as day from core.spend where effect_key = 'embed:tz'");
  expect(row.day).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Kiritimati" }).format(new Date()));
});

test("a module worker sees its setting change without a restart", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(moduleFacts("kit", { settings: { kit_mode: { title: "Mode", default: "a" } } }), true);
  await x.addModule(moduleFacts("other", { settings: { other_mode: { title: "Mode", default: "a" } } }), true);
  const mine = moduleScope("kit", x.facts, x.s.catalog(x.ws));
  const pushed: string[][] = [];
  const off = x.core.view.onChange((ws, keys) => {
    const own = keys.filter(mine);
    if (ws === x.ws && own.length) pushed.push(own);
  });
  cleanups.push(async () => off());
  await x.s.ownerSave(x.ws, x.ownerId, [set("other_mode", "b", 0)], "board");
  await x.s.ownerSave(x.ws, x.ownerId, [set("kit_mode", "b", 0)], "board");
  await until("kit hears its key", async () => pushed.length > 0);
  expect(pushed).toEqual([["kit_mode"]]);
  expect(x.core.view.get(x.ws, "kit_mode")).toBe("b");
  expect(mine("other_mode")).toBe(false);
});

test("a setting whose condition changes reads as its default and is reported", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(moduleFacts("graf", { settings: { graf_source: { title: "Source", default: "local", values: ["local", "cloud"] }, graf_url: { title: "URL", type: "url", when: { graf_source: "cloud" } } } }), true);
  await x.s.ownerSave(x.ws, x.ownerId, [set("graf_url", "https://graf.example.com", 0)], "board");
  await until("the view loads", async () => x.core.view.get(x.ws, "graf_url") === undefined);
  const heard: string[][] = [];
  const off = x.core.view.onChange((_ws, keys) => heard.push(keys));
  cleanups.push(async () => off());
  await x.s.ownerSave(x.ws, x.ownerId, [set("graf_source", "cloud", 0)], "board");
  await until("graf_url applies", async () => x.core.view.get(x.ws, "graf_url") === "https://graf.example.com");
  expect(heard.flat()).toContain("graf_url");
});

test("the view survives a dropped listener", async () => {
  const x = (w = await settingsWorld());
  await x.db.owner.tx((tx) => tx.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and query ilike 'listen%core_settings%'"));
  await x.s.ownerSave(x.ws, x.ownerId, [set("summon", "off", 0)], "board");
  await until("the view sees the save", async () => x.core.view.get(x.ws, "summon") === "off");
});

// A stand-in for phase 7's updater: `answer` decides each push; `down` makes every call fail like a closed socket.
function fakeUpdater() {
  const pushes: HostConfig[] = [];
  const box: { down: boolean; answer: (b: HostConfig) => Promise<HostResult>; last?: HostResult } = { down: false, answer: async (b) => ({ revision: b.revision, state: "applied" }) };
  const client: UpdaterClient = {
    async config(b) {
      if (box.down) throw new Error("updater socket closed");
      pushes.push(b);
      const r = await box.answer(b);
      box.last = r;
      return r;
    },
    async status() {
      if (box.down) throw new Error("updater socket closed");
      return box.last ? { config: box.last } : {};
    },
  };
  return { client, pushes, box };
}
async function hostWorld() {
  const x = (w = await settingsWorld());
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, NO_MODULES, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  const states = async () => (await x.q("select id, host_state, undoes from core.revisions order by seq")).map((r) => ({ id: r.id, state: r.host_state, undoes: r.undoes }));
  const save = async (key: string, value: unknown) => {
    const r = await x.s.ownerSave(x.ws, x.ownerId, [set(key, value, await x.rev(`setting:${key}`))], "board");
    if ("kind" in r) throw new Error(r.why);
    return r.revision;
  };
  return { x, u, host, states, save };
}

test("a failed host apply undoes itself", async () => {
  const { x, u, host, states, save } = await hostWorld();
  u.box.answer = async (b) => ({ revision: b.revision, state: b.exposure === "public" ? "failed" : "applied", detail: "no certificate" });
  const r1 = await save("exposure", "public");
  await host.kick();
  await until("the undo settles", async () => (await states()).length === 2 && (await states())[1]?.state === "applied");
  expect(await states()).toEqual([
    { id: r1, state: "failed", undoes: null },
    { id: expect.any(String), state: "applied", undoes: r1 },
  ]);
  expect(await x.q("select * from core.settings where key = 'exposure'")).toEqual([]);
  expect((await x.events("notice.owner")).map((e) => e.body)).toEqual([{ kind: "alert", text: "A settings change failed on the server: no certificate. It was undone." }]);
});

test("a failed rollback is never rolled back again", async () => {
  const { x, u, host, states, save } = await hostWorld();
  u.box.answer = async (b) => ({ revision: b.revision, state: "failed", detail: "host is broken" });
  const r1 = await save("exposure", "public");
  await host.kick();
  const s = await states();
  expect(s.map((r) => r.state)).toEqual(["failed", "failed"]);
  expect(s[1]?.undoes).toBe(r1);
  expect((await x.events("notice.owner")).map((e) => e.body)).toEqual([
    { kind: "alert", text: "A settings change failed on the server: host is broken. It was undone." },
    { kind: "alert", text: "Undoing a settings change failed on the server: host is broken." },
  ]);
});

test("a failed apply rolls back to what the host last ran, never a skipped value", async () => {
  const { x, u, host, states, save } = await hostWorld();
  u.box.down = true;
  const r1 = await save("exposure", "tailscale");
  const r2 = await save("exposure", "public");
  u.box.answer = async (b) => ({ revision: b.revision, state: b.exposure === "public" ? "failed" : "applied" });
  u.box.down = false;
  await host.kick();
  const s = await states();
  expect(s.slice(0, 2)).toEqual([
    { id: r1, state: "superseded", undoes: null },
    { id: r2, state: "failed", undoes: null },
  ]);
  expect(s[2]).toMatchObject({ undoes: r2, state: "applied" });
  expect(await x.q("select * from core.settings where key = 'exposure'")).toEqual([]);
  expect(u.pushes.map((p) => p.exposure)).toEqual(["public", null]);
});

test("a failed foreign switch is never pushed again inside an unrelated revision", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(moduleFacts("ext", { foreign: true }), false);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  u.box.down = true;
  const on = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module: "ext" }, value: { on: true }, base: await x.rev("module:ext") }], "board");
  const off = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", "off", await x.rev("setting:auto_update"))], "board");
  if ("kind" in on || "kind" in off) throw new Error("save refused");
  u.box.answer = async (b) => ({ revision: b.revision, state: b.foreign_enabled.includes("ext") ? "failed" : "applied" });
  u.box.down = false;
  await host.kick();
  // The switch fails and rolls back; the unrelated revision is pushed with the module off, then the rollback.
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled])).toEqual([[on.revision, ["ext"]], [off.revision, []], [expect.any(String), []]]);
  expect((await x.q("select host_state from core.revisions order by seq")).map((r) => r.host_state)).toEqual(["failed", "applied", "applied"]);
});

test("an unrelated revision keeps a running foreign module on", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(moduleFacts("ext", { foreign: true }), true);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  u.box.down = true;
  const tz = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", "off", await x.rev("setting:auto_update"))], "board");
  const off = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module: "ext" }, value: { on: false }, base: await x.rev("module:ext") }], "board");
  if ("kind" in tz || "kind" in off) throw new Error("save refused");
  u.box.down = false;
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled])).toEqual([[tz.revision, ["ext"]], [off.revision, []]]);
});

test("a setting reset pushes its declaration default, never null over the last value", async () => {
  const { x, u, host, save } = await hostWorld();
  await save("auto_update", "off");
  await host.kick();
  const off = u.pushes.at(-1);
  expect(off?.auto_update).toBe("off");
  const reset = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", null, await x.rev("setting:auto_update"))], "board");
  if ("kind" in reset) throw new Error(reset.why);
  await host.kick();
  expect(u.pushes.find((p) => p.revision === reset.revision)?.auto_update).toBe("on");
});

const CHATS = { title: "Excluded chats", default: [] as string[], pattern: "^-?[0-9]{1,20}$" };
const adapter = () => moduleFacts("chat", { foreign: true, settings: { chat_exclude_chats: CHATS }, adapterEnv: { CHAT_EXCLUDE_CHATS: "${settings.chat_exclude_chats}" } });

test("an enabled adapter's saved setting reaches the updater as its environment, a list joined by commas", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(adapter(), true);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  const saved = await x.s.ownerSave(x.ws, x.ownerId, [set("chat_exclude_chats", ["12", "-100345"], await x.rev("setting:chat_exclude_chats"))], "board");
  if ("kind" in saved) throw new Error(saved.why);
  await host.kick();
  // The setting is a host subject of an official adapter module, so the save is pushed.
  expect(u.pushes.map((p) => [p.foreign_enabled, p.foreign_env])).toEqual([[["chat"], { chat: { CHAT_EXCLUDE_CHATS: "12,-100345" } }]]);
});

test("a service that serves a connection is placed only while it is connected, and a connection coming or going wakes the host apply by itself", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(moduleFacts("voice", { foreign: true, serviceSettings: ["connected_telegram_bot"] }), true);
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'channel-telegram', 'official', 'd', 'loaded', true)", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'telegram_bot', 'channel-telegram', '{}', 'needs_connect')", [x.ws]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_env])).toEqual([["startup", { voice: { connected_telegram_bot: "false" } }]]);
  await host.kick();
  expect(u.pushes).toHaveLength(1);
  const report = (status: "connected" | "needs_connect") => x.core.store.tx((tx) => reportStatus(tx, x.ws, "telegram_bot", { status }));
  // The status report alone wakes it: no kick, no poll.
  await report("connected");
  await until("the connection reaches the updater", async () => (u.pushes.at(-1)?.foreign_env?.voice?.connected_telegram_bot === "true" ? true : undefined));
  await report("needs_connect");
  await until("its loss reaches the updater", async () => (u.pushes.at(-1)?.foreign_env?.voice?.connected_telegram_bot === "false" ? true : undefined));
  // A passing problem of a connection that worked keeps the service; a connection never connected (or signed out) does not.
  await report("connected");
  await x.core.store.tx((tx) => reportStatus(tx, x.ws, "telegram_bot", { status: "problem", problem: "Telegram did not answer" }));
  await host.kick();
  expect(u.pushes.at(-1)?.foreign_env).toEqual({ voice: { connected_telegram_bot: "true" } });
  // Disconnecting a bot that was in a passing problem wakes it too.
  await report("needs_connect");
  await until("the disconnect reaches the updater", async () => (u.pushes.at(-1)?.foreign_env?.voice?.connected_telegram_bot === "false" ? true : undefined));
  await report("connected");
  await until("connected once more", async () => (u.pushes.at(-1)?.foreign_env?.voice?.connected_telegram_bot === "true" ? true : undefined));
  // A connected row of a module that is off serves nothing.
  await report("connected");
  await until("connected again", async () => (u.pushes.at(-1)?.foreign_env?.voice?.connected_telegram_bot === "true" ? true : undefined));
  await x.q("update core.modules set enabled = false where workspace_id = $1 and name = 'channel-telegram'", [x.ws]);
  await host.kick();
  expect(u.pushes.at(-1)?.foreign_env).toEqual({ voice: { connected_telegram_bot: "false" } });
});

test("a kernel that starts with nothing pending tells the updater the current state once, so a default-enabled adapter is placed", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(adapter(), true);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled, p.foreign_env])).toEqual([["startup", ["chat"], { chat: { CHAT_EXCLUDE_CHATS: "" } }]]);
});

test("an unloaded adapter is deferred until its manifest can name its environment", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'telegram', 'official', 'd', 'loaded', true)", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'telegram_account', 'telegram', '{\"kind\":\"adapter\"}', 'needs_connect')", [x.ws]);
  await x.s.ownerSave(x.ws, x.ownerId, [set("owner_email", "owner@example.test", 0)], "board");
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  // No manifest facts: its adapter_env cannot be resolved, so it is not restarted with an empty exclusion list.
  expect(u.pushes.map((p) => [p.foreign_enabled, p.reapply, p.keep_orphans, p.retain])).toEqual([[[], true, true, ["telegram"]]]);
  // An ordinary host revision while it is unresolved is marked incomplete, so the updater prunes nothing.
  const saved = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", "off", 0)], "board");
  if ("kind" in saved) throw new Error(saved.why);
  await host.kick();
  expect(u.pushes.find((p) => p.revision === saved.revision)).toMatchObject({ foreign_enabled: [], keep_orphans: true, retain: ["telegram"] });
  x.facts.push(moduleFacts("telegram", { foreign: true, adapterEnv: { OWNER_EMAIL: "${settings.owner_email}" } }));
  await host.kick();
  expect(u.pushes.map((p) => [p.foreign_enabled, p.foreign_env, p.reapply, p.keep_orphans, p.retain])).toEqual([
    [[], {}, true, true, ["telegram"]],
    [[], {}, undefined, true, ["telegram"]],
    [["telegram"], { telegram: { OWNER_EMAIL: "owner@example.test" } }, undefined, undefined, undefined],
  ]);
});

test("an unloaded local module's service gets its saved own settings", async () => {
  const x = (w = await settingsWorld());
  const image = `registry.example/echo@sha256:${"1".repeat(64)}`;
  const rev = crypto.randomUUID();
  await x.q("insert into core.revisions (workspace_id, id, by, authority, via, host_state) values ($1, $2, '{\"kind\":\"system\"}', 'owner', 'import', 'applied')", [x.ws, rev]);
  await x.q(
    "insert into core.revision_changes (workspace_id, revision_id, subject_key, subject, before, before_inherited, after, rev) values ($1, $2, 'setting:local_greeting', '{\"kind\":\"setting\",\"key\":\"local_greeting\"}', null, true, '\"hi\"'::jsonb, 1)",
    [x.ws, rev],
  );
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, services) values ($1, 'echo', 'local', 'd', 'loaded', true, $2)", [
    x.ws,
    JSON.stringify({ echo: { image, port: 8080, env: { GREETING: "${settings.local_greeting}" }, volume: false, limits: { memory: "128m", cpus: 0.25, pids: 64 } } }),
  ]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  expect(u.pushes.at(-1)?.module_services).toEqual([
    { module: "echo", service: "echo", tier: "local", image, port: 8080, env: { GREETING: "hi" }, volume: false, limits: { memoryMb: 128, cpus: 0.25, pids: 64 } },
  ]);
});

test("disabling an unloaded adapter removes it rather than marking the set incomplete", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'telegram', 'official', 'd', 'loaded', true)", [x.ws]);
  await x.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'telegram_account', 'telegram', '{\"kind\":\"adapter\"}', 'needs_connect')", [x.ws]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  const off = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module: "telegram" }, value: { on: false }, base: await x.rev("module:telegram") }], "board");
  if ("kind" in off) throw new Error(off.why);
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled, p.keep_orphans])).toEqual([[off.revision, [], undefined]]);
});

test("a reapply that fails is retried although its signature did not change", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'monitoring', 'official', 'd', 'loaded', true)", [x.ws]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  const sent = u.pushes.length;
  u.box.down = true;
  await host.reconcile();
  u.box.down = false;
  await host.kick();
  expect(u.pushes.length).toBe(sent + 1);
  expect(u.pushes.at(-1)?.reapply).toBe(true);
});

test("a module change replays the complete host state even when its signature is unchanged", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, services) values ($1, 'monitoring', 'official', 'd', 'loaded', true, $2)", [
    x.ws,
    JSON.stringify({ prometheus: { image: "prometheus", port: 9090, limits: { memory: "128m", cpus: 1 } } }),
  ]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  await host.reconcile();
  expect(u.pushes.map((p) => [p.foreign_enabled, p.reapply])).toEqual([[["monitoring"], true], [["monitoring"], true]]);
});

test("a startup push names an enabled module from core.modules even before the module host has loaded it", async () => {
  const x = (w = await settingsWorld());
  // Its row is what the apply has to preserve; the registry has no facts for it yet.
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, services) values ($1, 'monitoring', 'official', 'd', 'loaded', true, $2)", [
    x.ws,
    JSON.stringify({ prometheus: { image: "prometheus", port: 9090, env: { OWNER: "${settings.owner_email}" }, limits: { memory: "128m", cpus: 1 } } }),
  ]);
  await x.s.ownerSave(x.ws, x.ownerId, [set("owner_email", "owner@example.test", 0)], "board");
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  expect(u.pushes.filter((p) => p.revision === "startup").map((p) => [p.revision, p.foreign_enabled, p.foreign_env, p.reapply])).toEqual([["startup", ["monitoring"], { monitoring: { owner_email: "owner@example.test" } }, true]]);
});

test("disabling the last enabled module still removes its services before it loads", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, services) values ($1, 'monitoring', 'official', 'd', 'loaded', true, $2)", [
    x.ws,
    JSON.stringify({ prometheus: { image: "prometheus", port: 9090, limits: { memory: "128m", cpus: 1 } } }),
  ]);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts, ceilingOf: async (_tx, _ws, _a, tools) => tools }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  u.box.down = true;
  const off = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module: "monitoring" }, value: { on: false }, base: await x.rev("module:monitoring") }], "board");
  if ("kind" in off) throw new Error(off.why);
  u.box.down = false;
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled])).toEqual([[off.revision, []]]);
});

test("a failed apply rolls back only the subjects it still holds", async () => {
  const { x, u, host, states } = await hostWorld();
  u.box.down = true;
  const both = await x.s.ownerSave(x.ws, x.ownerId, [set("exposure", "public", 0), set("auto_update", "off", 0)], "board");
  if ("kind" in both) throw new Error(both.why);
  const later = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", "on", 1)], "board");
  if ("kind" in later) throw new Error(later.why);
  u.box.answer = async (b) => ({ revision: b.revision, state: b.revision === both.revision ? "failed" : "applied" });
  u.box.down = false;
  await host.kick();
  // exposure goes back; auto_update keeps the newer save.
  expect(await x.q("select key from core.settings where key in ('exposure', 'auto_update') order by key")).toEqual([{ key: "auto_update" }]);
  expect(await x.value("auto_update")).toBe("on");
  expect((await states()).find((r) => r.id === both.revision)?.state).toBe("failed");
});

test("an answer for another revision settles nothing", async () => {
  const { u, host, states, save } = await hostWorld();
  u.box.answer = async () => ({ revision: "someone-else", state: "failed", detail: "stale" });
  const r = await save("deadman_url", "https://hc.example.com/ping");
  await host.kick();
  expect(await states()).toEqual([{ id: r, state: "pending", undoes: null }]);
});

test("an updater that returns alone is caught up", async () => {
  const { u, host, states, save } = await hostWorld();
  u.box.down = true;
  const r = await save("deadman_url", "https://hc.example.com/ping");
  await host.kick();
  expect(await states()).toEqual([{ id: r, state: "pending", undoes: null }]);
  u.box.down = false;
  await host.kick();
  expect(await states()).toEqual([{ id: r, state: "applied", undoes: null }]);
  expect(u.pushes.map((p) => p.deadman_url)).toEqual(["https://hc.example.com/ping"]);
});

test("an old invalid setting never undoes an unrelated newer save", async () => {
  const { x, u, host, states, save } = await hostWorld();
  u.box.down = true;
  const r1 = await save("exposure", "public");
  const r2 = await save("auto_update", "off");
  u.box.answer = async (b) => ({ revision: b.revision, state: b.exposure === "public" ? "failed" : "applied" });
  u.box.down = false;
  await host.kick();
  const s = await states();
  expect(s.find((r) => r.id === r1)?.state).toBe("failed");
  expect(s.find((r) => r.id === r2)?.state).toBe("applied");
  expect(u.pushes.find((p) => p.revision === r2)).toMatchObject({ auto_update: "off" });
  expect(u.pushes.find((p) => p.revision === r2)?.exposure).toBeNull();
  expect(await x.value("auto_update")).toBe("off");
});

test("a stale failure never undoes a newer save", async () => {
  const { x, u, host, states, save } = await hostWorld();
  let r2 = "";
  u.box.answer = async (b) => {
    if (b.exposure === "tailscale") {
      // A newer save lands while the updater is still applying r1.
      r2 = await save("exposure", "cloudflare");
      return { revision: b.revision, state: "failed" };
    }
    return { revision: b.revision, state: "applied" };
  };
  const r1 = await save("exposure", "tailscale");
  await host.kick();
  await host.kick();
  const s = await states();
  expect(s).toEqual([
    { id: r1, state: "failed", undoes: null },
    { id: r2, state: "applied", undoes: null },
  ]);
  expect(await x.value("exposure")).toBe("cloudflare");
  expect((await x.events("notice.owner"))[0]?.body).toMatchObject({ kind: "alert" });
});

test("host apply settles after a restart", async () => {
  const { x, u, host, states, save } = await hostWorld();
  // The updater applied it, then the kernel died before reading the answer.
  u.box.answer = async (b) => {
    u.box.last = { revision: b.revision, state: "applied" };
    throw new Error("kernel killed");
  };
  const r = await save("domain", "agents.example.com");
  await host.kick();
  await host.close();
  u.box.answer = async (b) => ({ revision: b.revision, state: "applied" });
  const again = startHostApply(x.core.store, NO_MODULES, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => again.close());
  await again.kick();
  expect(await states()).toEqual([{ id: r, state: "applied", undoes: null }]);
  expect(u.pushes).toHaveLength(1);
});

test("no updater reads as waiting, never applying forever", async () => {
  const x = (w = await settingsWorld());
  const none = startHostApply(x.core.store, NO_MODULES, undefined);
  cleanups.push(() => none.close());
  await x.s.ownerSave(x.ws, x.ownerId, [set("timezone", "Asia/Dubai", 0)], "board");
  await none.kick();
  expect((await x.s.revisions(x.ws, { limit: 5 }))[0]?.host_state).toBe("pending");
});

test("every hostname an app or My apps is shared at reaches the updater, and a Board change of one is pushed with nothing pending", async () => {
  const x = (w = await settingsWorld());
  await x.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'd', 'loaded', true)", [x.ws]);
  const app = (name: string) => x.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, $2, 'apps-platform', 'agent', '{}')", [x.ws, name]);
  await app("roadmap");
  await app("velocity");
  const share = (name: string, host: string) => x.q("insert into core.app_access (workspace_id, app, host) values ($1, $2, $3)", [x.ws, name, host]);
  await share("roadmap", "roadmap.other.test");
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, NO_MODULES, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  // The startup push names the shared host; a settled state is not pushed again.
  expect(u.pushes.map((p) => [p.revision, p.app_hosts])).toEqual([["startup", ["roadmap.other.test"]]]);
  await host.kick();
  expect(u.pushes).toHaveLength(1);
  // An app shared elsewhere on the Board: no settings revision, yet the routes follow.
  await share("velocity", "velocity.third.test");
  await host.kick();
  expect(u.pushes.at(-1)?.app_hosts).toEqual(["roadmap.other.test", "velocity.third.test"]);
  expect(u.pushes).toHaveLength(2);
  // A refused push is tried again at the next pass, and a disabled app's host leaves.
  u.box.answer = async (b) => ({ revision: b.revision, state: "failed", detail: "no" });
  await x.q("update core.apps set enabled = false where workspace_id = $1 and name = 'velocity'", [x.ws]);
  await host.kick();
  u.box.answer = async (b) => ({ revision: b.revision, state: "applied" });
  await host.kick();
  expect(u.pushes.map((p) => p.app_hosts?.join(","))).toEqual(["roadmap.other.test", "roadmap.other.test,velocity.third.test", "roadmap.other.test", "roadmap.other.test"]);
  // My apps rides along as a host setting; the Board's own hostname never does.
  const r = await x.s.ownerSave(x.ws, x.ownerId, [set("my_apps", { host: "aidenhq-apps.app.example.test" }, await x.rev("setting:my_apps"))], "board");
  if ("kind" in r) throw new Error(r.why);
  await host.kick();
  expect(u.pushes.at(-1)?.app_hosts).toEqual(["aidenhq-apps.app.example.test", "roadmap.other.test"]);
  // A shared name no tunnel can route (a label over 63 characters) is never pushed, so it can't fail an unrelated apply.
  await x.q("update core.apps set enabled = true where workspace_id = $1 and name = 'velocity'", [x.ws]);
  await x.q("update core.app_access set host = $3 where workspace_id = $1 and app = $2", [x.ws, "velocity", `${"a".repeat(64)}.test`]);
  await share("velocity", `${"a".repeat(64)}.test`).catch(() => undefined);
  await host.kick();
  expect(u.pushes.at(-1)?.app_hosts).toEqual(["aidenhq-apps.app.example.test", "roadmap.other.test"]);
  // Pull request previews on: each shared app's pr-<n>.<host> through one wildcard rule (never My apps').
  const p = await x.s.ownerSave(x.ws, x.ownerId, [set("app_previews", true, await x.rev("setting:app_previews"))], "board");
  if ("kind" in p) throw new Error(p.why);
  await host.kick();
  expect(u.pushes.at(-1)?.app_hosts).toEqual(["aidenhq-apps.app.example.test", "roadmap.other.test", "*.roadmap.other.test"]);
});
