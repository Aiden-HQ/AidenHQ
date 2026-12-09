import { afterEach, expect, test } from "bun:test";
import { AgentId } from "../../src/kinds/index.ts";
import { seedDefault, type Change } from "../../src/settings/index.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const setting = (key: string, value: unknown, base: number): Change => ({ subject: { kind: "setting", key }, value, base });

async function open() {
  w = await settingsWorld();
  return w;
}

test("defaults are not stored", async () => {
  const x = await open();
  expect(await x.q("select * from core.settings")).toEqual([]);
  const all = await x.s.read(x.ws);
  const byKey = new Map(all.map((r) => [r.key, r]));
  expect(byKey.get("setting:spend_day_usd")).toMatchObject({ value: 50, default: 50, rev: 0, overridden: false });
  expect(byKey.get("setting:autonomy")?.value).toBe("full");
});

test("save applies and records before and after", async () => {
  const x = await open();
  const saved = await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 80, 0)], "board");
  expect(saved).toMatchObject({ rev: { "setting:spend_day_usd": 1 } });
  expect(await x.value("spend_day_usd")).toBe(80);
  const [change] = await x.q("select before, before_inherited, after, rev from core.revision_changes");
  expect(change).toEqual({ before: 50, before_inherited: true, after: 80, rev: 1 });
  const [rev] = await x.q("select via, by, authority from core.revisions");
  expect(rev).toEqual({ via: "board", by: x.owner, authority: "owner" });
  const [ev] = await x.events("settings.changed");
  expect(ev.body.subjects).toEqual(["setting:spend_day_usd"]);
});

test("concurrent saves never overwrite", async () => {
  const x = await open();
  await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 60, 0)], "board");
  const gate = Promise.withResolvers<void>();
  const race = (v: number) => gate.promise.then(() => x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", v, 1)], "board"));
  const both = Promise.all([race(70), race(90)]);
  gate.resolve();
  const results = await both;
  const won = results.filter((r) => !("kind" in r));
  const lost = results.filter((r) => "kind" in r);
  expect(won).toHaveLength(1);
  const winner = await x.value("spend_day_usd");
  expect(lost[0]).toMatchObject({ code: "stale_base", subject: "setting:spend_day_usd", value: winner, rev: 2 });
});

test("a multi-subject save is all or nothing, and a stale second subject commits nothing", async () => {
  const x = await open();
  await x.s.ownerSave(x.ws, x.ownerId, [setting("task_usd", 5, 0)], "board");
  const events = (await x.q("select count(*)::int as n from events.log"))[0].n;
  // spend_day_usd (fresh, base 0) sorts before task_usd (stale, base 0 against rev 1).
  const r = await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 70, 0), setting("task_usd", 7, 0)], "board");
  expect(r).toMatchObject({ code: "stale_base", subject: "setting:task_usd", value: 5, rev: 1 });
  expect(await x.value("spend_day_usd")).toBe(50);
  expect(await x.rev("setting:spend_day_usd")).toBe(0);
  expect(await x.q("select count(*)::int as n from core.revisions")).toEqual([{ n: 1 }]);
  expect((await x.q("select count(*)::int as n from events.log"))[0].n).toBe(events);
});

test("an invalid value is refused with the declaration's rule", async () => {
  const x = await open();
  const cases: [string, unknown, string][] = [
    ["spend_day_usd", 0, "spend_day_usd must be a number above 0 and at most 100,000"],
    ["computers_max", 2.5, "computers_max must be a whole number"],
    ["time_format", "13h", "time_format: one of 12h, 24h"],
    ["oidc_issuer", "http://x.example.com", "oidc_issuer must match"],
    ["agent_signature", "costs $5", "agent_signature: plain values only"],
    ["deadman_url", "https://localhost/x", "deadman_url: a public host name"],
    ["oidc_require_mfa", "yes", "oidc_require_mfa: true or false"],
    ["model_picks", ["x"], "model_picks: a map"],
    ["channels", ["slack", true], "channels: a list of text matching"],
    ["channels", [42], "channels: a list of text matching"],
  ];
  for (const [key, value, why] of cases) {
    const r = await x.s.ownerSave(x.ws, x.ownerId, [setting(key, value, 0)], "board");
    expect(r).toMatchObject({ code: "invalid", subject: `setting:${key}` });
    expect("why" in r ? r.why : "").toContain(why);
  }
  expect(await x.q("select * from core.revisions")).toEqual([]);
});

test("undo refuses when a later save touched it, and undo of an undo is a redo", async () => {
  const x = await open();
  const a = await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 80, 0)], "board");
  const b = await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 90, 1)], "board");
  if ("kind" in a || "kind" in b) throw new Error("saves refused");
  expect(await x.s.undo(x.ws, a.revision, x.ownerId)).toMatchObject({ code: "changed_since", subject: "setting:spend_day_usd" });
  const u = await x.s.undo(x.ws, b.revision, x.ownerId);
  expect(u).toMatchObject({ rev: { "setting:spend_day_usd": 3 } });
  expect(await x.value("spend_day_usd")).toBe(80);
  if ("kind" in u) throw new Error("undo refused");
  await x.s.undo(x.ws, u.revision, x.ownerId);
  expect(await x.value("spend_day_usd")).toBe(90);
  expect((await x.q("select undoes from core.revisions order by seq")).map((r) => r.undoes)).toEqual([null, null, b.revision, u.revision]);
});

test("reset to default deletes the row, and undo brings the explicit value back", async () => {
  const x = await open();
  await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", 80, 0)], "board");
  const reset = await x.s.ownerSave(x.ws, x.ownerId, [setting("spend_day_usd", null, 1)], "board");
  expect(await x.q("select * from core.settings")).toEqual([]);
  expect(await x.value("spend_day_usd")).toBe(50);
  if ("kind" in reset) throw new Error("reset refused");
  await x.s.undo(x.ws, reset.revision, x.ownerId);
  expect(await x.value("spend_day_usd")).toBe(80);
});

test("undo restores inheritance", async () => {
  const x = await open();
  const agent = await x.agent("intake");
  const models = { kind: "agent" as const, agent, field: "models" as const };
  const pick = (model: string) => ({ openrouter: { model, effort: "high" } });
  await x.core.store.tx((tx) => seedDefault(tx, x.ws, models, pick("a")));
  const saved = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: models, value: pick("b"), base: 0 }], "board");
  if ("kind" in saved) throw new Error(saved.why);
  await x.s.undo(x.ws, saved.revision, x.ownerId);
  expect((await x.s.read(x.ws, [models]))[0]).toMatchObject({ value: pick("a"), overridden: false });
  expect(await x.core.store.tx((tx) => seedDefault(tx, x.ws, models, pick("c")))).toBe("written");
  expect((await x.s.read(x.ws, [models]))[0]?.value).toEqual(pick("c"));
  // A setting with a declaration default inherits again after undo too.
  const s = await x.s.ownerSave(x.ws, x.ownerId, [setting("task_usd", 3, 0)], "board");
  if ("kind" in s) throw new Error(s.why);
  await x.s.undo(x.ws, s.revision, x.ownerId);
  expect(await x.q("select * from core.settings where key = 'task_usd'")).toEqual([]);
});

test("a manifest reload keeps a saved override", async () => {
  const x = await open();
  const agent = await x.agent("intake");
  const model = { kind: "agent" as const, agent, field: "models" as const };
  const handbook = { kind: "agent" as const, agent, field: "handbook" as const };
  const seed = (s: typeof model | typeof handbook, v: unknown) => x.core.store.tx((tx) => seedDefault(tx, x.ws, s, v));
  await seed(model, { openrouter: { model: "a", effort: "high" } });
  await seed(handbook, "v1");
  await x.s.ownerSave(x.ws, x.ownerId, [{ subject: model, value: { openrouter: { model: "b", effort: "high" } }, base: 0 }], "board");
  expect(await seed(model, { openrouter: { model: "c", effort: "high" } })).toBe("kept");
  expect(await seed(handbook, "v2")).toBe("written");
  const [m, h] = await x.s.read(x.ws, [model, handbook]);
  expect(m?.value).toEqual({ openrouter: { model: "b", effort: "high" } });
  expect(h?.value).toBe("v2");
  // A reset writes the newest manifest value and inherits again.
  await x.s.ownerSave(x.ws, x.ownerId, [{ subject: model, value: null, base: 1 }], "board");
  expect((await x.s.read(x.ws, [model]))[0]?.value).toEqual({ openrouter: { model: "c", effort: "high" } });
  expect(await seed(model, { openrouter: { model: "d", effort: "high" } })).toBe("written");
});

test("schedule change recomputes next_at in the same transaction", async () => {
  const x = await open();
  const agent = await x.agent("cos");
  const [row] = await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"brief\"}', '0 9 * * *', 'UTC', now() + interval '1 hour') returning id", [x.ws, agent]);
  const cron = { kind: "schedule" as const, schedule: row.id, field: "cron" as const };
  const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cron, value: "0 * * * *", base: 0 }], "board");
  expect(r).toMatchObject({ rev: { [`schedule:${row.id}:cron`]: 1 } });
  const [after] = await x.q("select next_at from core.schedules where id = $1", [row.id]);
  expect(after.next_at.getUTCMinutes()).toBe(0);
  expect(after.next_at.getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cron, value: "not cron", base: 1 }], "board")).toMatchObject({ code: "invalid" });
  const fast = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cron, value: "* * * * * *", base: 1 }], "board");
  expect(fast).toMatchObject({ code: "invalid" });
  expect("why" in fast ? fast.why : "").toContain("cron");
});

test("a routine with no cron line resumes", async () => {
  const x = await open();
  const agent = await x.agent("watcher");
  const [row] = await x.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at, paused) values ($1, $2, '{\"title\":\"events\"}', $3, true) returning id", [x.ws, agent, new Date(8.64e15)]);
  const paused = { kind: "schedule" as const, schedule: row.id, field: "paused" as const };
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: paused, value: false, base: 0 }], "board")).toMatchObject({ rev: { [`schedule:${row.id}:paused`]: 1 } });
  expect((await x.q("select paused, cron from core.schedules where id = $1", [row.id]))[0]).toEqual({ paused: false, cron: null });
  // It has no time to edit: a cron saved on it is refused, never a schedule that silently stops.
  const cron = { kind: "schedule" as const, schedule: row.id, field: "cron" as const };
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cron, value: "0 9 * * *", base: 0 }], "board")).toMatchObject({ code: "invalid" });
});

test("a routine's model is the owner's pick over its module's, and a reset returns to the module's", async () => {
  const x = await open();
  const agent = await x.agent("cos");
  const [row] = await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"brief\"}', '0 9 * * *', 'UTC', now() + interval '1 hour') returning id", [x.ws, agent]);
  const model = { kind: "schedule" as const, schedule: row.id, field: "model" as const };
  const stored = async () => (await x.q("select model from core.schedules where id = $1", [row.id]))[0]?.model;
  const seed = (v: string) => x.core.store.tx((tx) => seedDefault(tx, x.ws, model, v));
  expect(await seed("role:checker")).toBe("written");
  expect(await stored()).toBe("role:checker");
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: model, value: "openai/gpt-5", base: 0 }], "board")).toMatchObject({ rev: { [`schedule:${row.id}:model`]: 1 } });
  // A module reload keeps the owner's pick; Reset (null) returns to what the module declares.
  expect(await seed("role:advisor")).toBe("kept");
  expect(await stored()).toBe("openai/gpt-5");
  await x.s.ownerSave(x.ws, x.ownerId, [{ subject: model, value: null, base: 1 }], "board");
  expect(await stored()).toBe("role:advisor");
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: model, value: "has spaces", base: 2 }], "board")).toMatchObject({ code: "invalid" });
});

test("an edited schedule keeps the loader's day rule", async () => {
  const x = await open();
  const agent = await x.agent("cos");
  const [row] = await x.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{\"title\":\"brief\"}', '0 9 * * *', 'UTC', now() + interval '1 hour') returning id", [x.ws, agent]);
  // The first Monday of the month at 09:00: days 1-7 AND a Monday, as the schedule parser writes it.
  const cron = { kind: "schedule" as const, schedule: row.id, field: "cron" as const };
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: cron, value: "0 9 1-7 * 1", base: 0 }], "board")).toMatchObject({ rev: { [`schedule:${row.id}:cron`]: 1 } });
  const [after] = await x.q("select next_at from core.schedules where id = $1", [row.id]);
  expect([after.next_at.getUTCDay(), after.next_at.getUTCDate() <= 7]).toEqual([1, true]);
});

test("the timezone takes only a named zone", async () => {
  const x = await open();
  const tz = (value: string) => x.s.ownerSave(x.ws, x.ownerId, [setting("timezone", value, 0)], "board");
  expect(await tz("+05:30")).toMatchObject({ code: "invalid" });
  expect(await tz("Not/AZone")).toMatchObject({ code: "invalid" });
  expect(await tz("Asia/Tokyo")).toMatchObject({ rev: { "setting:timezone": 1 } });
});

test("a repeated effect key returns the stored revision", async () => {
  const x = await open();
  const b = { changes: [setting("summon", "off", 0)], by: x.owner, authority: "owner" as const, via: "import" as const, effectKey: "import:summon" };
  const one = await x.s.save(x.ws, b);
  const two = await x.s.save(x.ws, b);
  expect(two).toEqual(one);
  expect(await x.q("select count(*)::int as n from core.revisions")).toEqual([{ n: 1 }]);
});

test("a grant save keeps the third-party ceiling", async () => {
  const x = await open();
  await x.tool("code", "session", "destructive");
  await x.tool("code", "read_file", "read");
  const thirdParty = await x.agent("kit-agent");
  const official = await x.agent("engineer");
  x.ceilings.set(thirdParty, new Set(["code.read_file"]));
  const grant = (agent: typeof official) => ({ subject: { kind: "grant" as const, agent, connection: "code" }, value: ["session"], base: 0 });
  expect(await x.s.ownerSave(x.ws, x.ownerId, [grant(thirdParty)], "board")).toMatchObject({ code: "above_ceiling" });
  expect(await x.q("select * from core.grants where agent_id = $1", [thirdParty])).toEqual([]);
  expect(await x.s.ownerSave(x.ws, x.ownerId, [grant(official)], "board")).toMatchObject({ rev: { [`grant:${official}:code`]: 1 } });
  expect((await x.q("select tool from core.grants where agent_id = $1", [official])).map((r) => r.tool)).toEqual(["session"]);
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ ...grant(official), value: ["nope"], base: 1 }], "board")).toMatchObject({ code: "invalid" });
});

test("a local source pin saves through the module kind", async () => {
  const x = await open();
  await x.addModule(moduleFacts("roadmap", { tier: "local" }));
  const pin = { repo: "acme/instance", path: "modules/roadmap", sha: "a".repeat(40), digest: `sha256:${"b".repeat(64)}` };
  const subject = { kind: "module" as const, module: "roadmap" };
  const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject, value: { on: true, source: pin }, base: 0 }], "board");
  expect(r).toMatchObject({ rev: { "module:roadmap": 1 } });
  expect(await x.q("select enabled, source from core.modules where name = 'roadmap'")).toEqual([{ enabled: true, source: pin }]);
  expect((await x.events("module.changed"))[0].body).toEqual({ module: "roadmap", on: true, source: pin });
  // A marketplace pin is a third-party module's form, not a local one's.
  const wrong = { on: true, source: { marketplace: "aidenhq", url: "https://github.com/acme/m.git", path: "roadmap", sha: "c".repeat(40) } };
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject, value: wrong, base: 1 }], "board")).toMatchObject({ code: "invalid" });
});

test("undo restores an explicit value nobody seeded, and both spellings of an id share one counter", async () => {
  const x = await open();
  const agent = await x.agent("helper");
  const name = { kind: "agent" as const, agent, field: "name" as const };
  const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: name, value: "Helper Two", base: 0 }], "board");
  if ("kind" in r) throw new Error(r.why);
  // The same agent spelled in capitals is the same subject: its base is stale.
  const upper = { ...name, agent: AgentId.parse(agent.toUpperCase()) };
  expect(await x.s.ownerSave(x.ws, x.ownerId, [{ subject: upper, value: "Helper Three", base: 0 }], "board")).toMatchObject({ code: "stale_base", rev: 1 });
  expect(await x.s.undo(x.ws, r.revision, x.ownerId)).toMatchObject({ rev: { [`agent:${agent}:name`]: 2 } });
  expect((await x.q("select name from core.agents where id = $1", [agent]))[0].name).toBe("helper");
  // A reset of an unknown setting is refused, not recorded.
  expect(await x.s.ownerSave(x.ws, x.ownerId, [setting("no_such_key", null, 0)], "board")).toMatchObject({ code: "not_found" });
});
