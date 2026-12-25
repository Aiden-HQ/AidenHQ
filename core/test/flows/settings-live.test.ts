import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import { moduleScope, NO_MODULES, startHostApply, startSettingsView, type Catalog, type Change, type HostConfig, type HostResult, type UpdaterClient } from "../../src/settings/index.ts";
import type { Store } from "../../src/store/index.ts";
import { fixtures, hostWorld as moduleHost, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let w: SettingsWorld | undefined;
let h: HostWorld | undefined;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await w?.close();
  await h?.close();
  w = undefined;
  h = undefined;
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
  await x.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 1.5)", [x.ws]);
  expect(await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 1, 0)], "board")).toMatchObject({ rev: { "setting:spend_day_usd": 1 } });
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
  await x.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 1)", [x.ws]);
  await x.s.ownerSave(x.ws, x.ownerId, [set("task_usd", 0.05, 0)], "board");
  // The first call spends past the task's cap, so the next one on that task is refused.
  x.bodies.set(agent, async (ctx) => {
    for (const step of ["m#1", "m#2"]) await ctx.model(step, { schema: Out, estimateUsd: 0.06, call: paid(0.06) });
    return {};
  });
  const task = await x.task(agent);
  await x.settled(task);
  expect((await x.attempts(task))[0]?.why).toContain("Task spend cap reached");
  await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 0.5, 0)], "board");
  expect(await x.core.store.tx((tx) => x.core.billing.reserveKeyed(tx, x.ws, { key: "embed:1", component: "search", estimateUsd: 0.02 }))).toMatchObject({ code: "spend_limit" });
});

test("the day limit is install-wide", async () => {
  const x = (w = await settingsWorld());
  const other = crypto.randomUUID();
  await x.db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [other]));
  await x.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'old', 'old', 'settled', 1)", [x.ws]);
  await x.s.ownerSave(x.ws, x.ownerId, [set("spend_day_usd", 0.5, 0)], "board");
  const ws2 = z.uuid().brand<"WorkspaceId">().parse(other);
  expect(await x.core.store.tx((tx) => x.core.billing.reserveKeyed(tx, ws2, { key: "embed:2", component: "search", estimateUsd: 0.02 }))).toMatchObject({ code: "spend_limit" });
});

test("a repository setting saves a pasted github.com address as owner/name, a text of repositories or a list, and refuses another host", async () => {
  const x = (w = await settingsWorld());
  const pattern = "^[\\w.-]+/[\\w.-]+( [\\w.-]+/[\\w.-]+)*$";
  await x.addModule(moduleFacts("repos", { settings: { repos_text: { title: "Repos", default: "", pattern, repo: true }, repos_list: { title: "Repos", type: "array", default: [], pattern: "^[\\w.-]+/[\\w.-]+$", repo: true }, repos_plain: { title: "Plain", default: "", pattern: "^[\\w.-]+/[\\w.-]+$" } } }), true);
  const saved = await x.s.ownerSave(x.ws, x.ownerId, [set("repos_text", " https://github.com/acme/api/ acme/web.git git@github.com:acme/ops.git ", await x.rev("setting:repos_text")), set("repos_list", ["https://github.com/acme/api/pull/3", "acme/web"], await x.rev("setting:repos_list"))], "board");
  if ("kind" in saved) throw new Error(saved.why);
  const rows = await x.q("select key, value from core.settings where workspace_id = $1 and key in ('repos_text', 'repos_list') order by key", [x.ws]);
  expect(rows.map((r: { key: string; value: unknown }) => [r.key, r.value])).toEqual([["repos_list", ["acme/api", "acme/web"]], ["repos_text", "acme/api acme/web acme/ops"]]);
  const other = await x.s.ownerSave(x.ws, x.ownerId, [set("repos_text", "https://gitlab.com/acme/api", await x.rev("setting:repos_text"))], "board");
  expect(other).toMatchObject({ kind: "refused" });
  // A setting that doesn't declare `repo` keeps the pattern's own rule.
  expect(await x.s.ownerSave(x.ws, x.ownerId, [set("repos_plain", "https://github.com/acme/api", await x.rev("setting:repos_plain"))], "board")).toMatchObject({ kind: "refused" });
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

test("a reload that finishes after a newer one keeps the newer snapshot", async () => {
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const catalog: Catalog = { decl: () => undefined, all: () => [] };
  type Row = { workspace_id: string; key: string; value: unknown };
  let rows: Row[] = [];
  let reads = 0;
  const pending: (() => void)[] = [];
  let notify: ((payload: string) => void) | undefined;
  const store = {
    pool: {
      // The first read is the view's initial load; every later reload waits until this test lets it finish.
      query: async () => {
        const snapshot = [...rows];
        if (reads++ > 0) await new Promise<void>((resolve) => pending.push(resolve));
        return { rows: snapshot };
      },
    },
    listen: async (_channel: string, h: { notify(payload: string): void; reconnected(): void }) => {
      notify = (payload) => h.notify(payload);
      return { close: async () => {} };
    },
  } as unknown as Store; // as: the view reads only the pool's query and listen
  const view = await startSettingsView(store, () => catalog, { backstopMs: 60_000 });
  const heard: string[] = [];
  const off = view.onChange((_w, keys) => heard.push(...keys));
  try {
    rows = [{ workspace_id: ws, key: "graf_url", value: "https://old.example.com" }];
    notify?.(ws);
    rows = [{ workspace_id: ws, key: "graf_url", value: "https://new.example.com" }];
    notify?.(ws);
    // Release the newest pending reload first, until both have applied: with overlapping loads the older snapshot lands
    // last and stays stale; serialised, the follow-up reload reads the new row after the first has applied.
    for (let n = 0; n < 2; n++) {
      await until("a reload reads its rows", async () => pending.length > 0);
      pending.pop()?.();
      await until("the reload applies", async () => heard.length >= n + 1);
    }
    expect(view.get(ws, "graf_url")).toBe("https://new.example.com");
  } finally {
    off();
    await view.close();
  }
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
  const host = startHostApply(x.core.store, { modules: () => x.facts }, u.client, { pollMs: 3_600_000, startup: false });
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
  const host = startHostApply(x.core.store, { modules: () => x.facts }, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => host.close());
  u.box.down = true;
  const tz = await x.s.ownerSave(x.ws, x.ownerId, [set("auto_update", "off", await x.rev("setting:auto_update"))], "board");
  const off = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module: "ext" }, value: { on: false }, base: await x.rev("module:ext") }], "board");
  if ("kind" in tz || "kind" in off) throw new Error("save refused");
  u.box.down = false;
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled])).toEqual([[tz.revision, ["ext"]], [off.revision, []]]);
});

const CHATS = { title: "Excluded chats", default: [] as string[], pattern: "^-?[0-9]{1,20}$" };
const adapter = () => moduleFacts("chat", { foreign: true, settings: { chat_exclude_chats: CHATS }, adapterEnv: { CHAT_EXCLUDE_CHATS: "${settings.chat_exclude_chats}" } });

test("an enabled adapter's saved setting reaches the updater as its environment, a list joined by commas", async () => {
  const x = (w = await settingsWorld());
  await x.addModule(adapter(), true);
  const u = fakeUpdater();
  const host = startHostApply(x.core.store, { modules: () => x.facts }, u.client, { pollMs: 3_600_000, startup: false });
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
  const host = startHostApply(x.core.store, { modules: () => x.facts }, u.client, { pollMs: 3_600_000 });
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
  const host = startHostApply(x.core.store, { modules: () => x.facts }, u.client, { pollMs: 3_600_000 });
  cleanups.push(() => host.close());
  await host.kick();
  await host.kick();
  expect(u.pushes.map((p) => [p.revision, p.foreign_enabled, p.foreign_env])).toEqual([["startup", ["chat"], { chat: { CHAT_EXCLUDE_CHATS: "" } }]]);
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
      r2 = await save("exposure", "local");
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
  expect(await x.value("exposure")).toBe("local");
  expect((await x.events("notice.owner"))[0]?.body).toMatchObject({ kind: "alert" });
});

test("host apply settles after a restart", async () => {
  const { x, u, host, states, save } = await hostWorld();
  // The updater applied it, then the kernel died before reading the answer.
  u.box.answer = async (b) => {
    u.box.last = { revision: b.revision, state: "applied" };
    throw new Error("kernel killed");
  };
  const r = await save("deadman_url", "https://hc.example.com/ping");
  await host.kick();
  await host.close();
  u.box.answer = async (b) => ({ revision: b.revision, state: "applied" });
  const again = startHostApply(x.core.store, NO_MODULES, u.client, { pollMs: 3_600_000, startup: false });
  cleanups.push(() => again.close());
  await again.kick();
  expect(await states()).toEqual([{ id: r, state: "applied", undoes: null }]);
  expect(u.pushes).toHaveLength(1);
});

test("a retired exposure value left in the journal is pushed as unset, so it blocks no host push", async () => {
  const { x, u, host, save } = await hostWorld();
  // The save wakes a push by itself: the updater stays away until the journal holds the retired value.
  u.box.down = true;
  const r = await save("exposure", "local");
  await x.q("update core.revision_changes set after = to_jsonb('cloudflare'::text) where workspace_id = $1 and revision_id = $2 and subject_key = 'setting:exposure'", [x.ws, r]);
  u.box.down = false;
  await host.kick();
  expect(u.pushes.at(-1)?.exposure).toBeNull();
});

test("no updater reads as waiting, never applying forever", async () => {
  const x = (w = await settingsWorld());
  const none = startHostApply(x.core.store, NO_MODULES, undefined);
  cleanups.push(() => none.close());
  await x.s.ownerSave(x.ws, x.ownerId, [set("timezone", "Asia/Dubai", 0)], "board");
  await none.kick();
  expect((await x.s.revisions(x.ws, { limit: 5 }))[0]?.host_state).toBe("pending");
});

// A module subscription naming `core` hears `settings.changed` for the settings that module declares, and only those keys.
function eventModules(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-settings-events-"));
  const heard = `export default { ops: { subscriber: async (_rest, input, ctx) => { for (const e of input.events) await ctx.db.query("insert into heard (kind, body) values ($1, $2)", [e.kind, JSON.stringify(e.body)]); return []; } } };`;
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    mkdirSync(join(dir, name, "migrations"), { recursive: true });
    const manifest = `settings:\n  ${name}_level:\n    title: ${name} level\n    type: number\n    writers: [owner]\n    default: 1\nsubscribes:\n  core:\n    handler: on_core\n    filter:\n      kind: [settings.changed]`;
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\n${manifest}\n`);
    writeFileSync(join(dir, name, "migrations", "0001_heard.sql"), "create table heard (n bigserial primary key, kind text not null, body jsonb not null);\n");
    writeFileSync(join(dir, name, "src", "main.ts"), heard);
  }
  return dir;
}

test("a module hears settings.changed for its own setting keys only", async () => {
  h = await moduleHost({ dirs: { official: eventModules() }, livenessMs: 10_000 });
  const x = h;
  const save = async (changes: Record<string, number>) => {
    const subjects = Object.keys(changes).map((key) => ({ kind: "setting" as const, key }));
    const revs = await x.core.settings.read(x.ws, subjects);
    const r = await x.core.settings.ownerSave(x.ws, x.ownerId, Object.entries(changes).map(([key, value], i) => ({ subject: { kind: "setting" as const, key }, value, base: revs[i]?.rev ?? 0 })), "board");
    if ("kind" in r && r.kind === "refused") throw new Error(JSON.stringify(r));
  };
  const heard = async (name: string) => (await x.db.owner.pool.query(`select kind, body->'keys' as keys from "mod_${name}".heard order by n`)).rows;
  const caughtUp = async () => {
    const head = Number((await x.q("select position from events.heads"))[0]?.position);
    const subs = await x.q("select position from core.subscriptions where module in ('alpha', 'beta')");
    return subs.length === 2 && subs.every((s) => Number(s.position) >= head) ? true : undefined;
  };
  await save({ alpha_level: 2 });
  await until("alpha hears its setting", async () => ((await heard("alpha")).length ? true : undefined), 30_000);
  await until("both subscriptions pass the save", caughtUp, 30_000);
  expect(await heard("alpha")).toEqual([{ kind: "settings.changed", keys: ["alpha_level"] }]);
  expect(await heard("beta")).toEqual([]);
  // One save of both: each hears only its own key.
  await save({ alpha_level: 3, beta_level: 4 });
  await until("both subscriptions pass the second save", async () => ((await heard("beta")).length ? caughtUp() : undefined), 30_000);
  expect(await heard("alpha")).toEqual([{ kind: "settings.changed", keys: ["alpha_level"] }, { kind: "settings.changed", keys: ["alpha_level"] }]);
  expect(await heard("beta")).toEqual([{ kind: "settings.changed", keys: ["beta_level"] }]);
}, 120_000);

test("close waits for a module settings change still applying, so it never touches an ended pool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-teardown-"));
  cpSync(join(fixtures, "services", "svc"), join(dir, "svc"), { recursive: true });
  h = await moduleHost({ dirs: { local: dir } });
  const x = h;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let called = false;
  let applied = false;
  x.host.settingsChanged = async () => {
    called = true;
    await gate;
    applied = true;
  };
  try {
    const rev = (await x.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:svc_greeting'", [x.ws]))[0]?.rev ?? 0;
    await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "svc_greeting" }, value: "hey", base: rev }], "board");
    await until("the module host is applying the change", async () => called);
    let closed = false;
    const closing = x.close().then(() => (closed = true));
    // sleep: a negative proof: close() must stay pending while the change holds the gate, and there is no state to wait for.
    await Promise.race([closing, new Promise((r) => setTimeout(r, 500))]);
    expect(closed).toBe(false);
    release();
    await closing;
    h = undefined;
    expect(applied).toBe(true);
  } finally {
    release();
  }
});
