import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { effective, narrowest, pinFor, resolveOffers, wideningProblem } from "../../src/policy/index.ts";
import { hostWorld, loadOnce, type HostWorld } from "../modhost-world.ts";
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// Offers: what a module declares, what the owner narrows, what a call reads, and how an upgrade never widens a cell.

const OBJECT = "{ type: object }";
const outside = (tool: string, max: string, extra = "") => `      ${tool}: { version: 1, max: ${max}, credential: owner, release: conversation, args: ${OBJECT}, releases: "Releases ${tool}.", result: ${OBJECT}${extra} }`;
/** One official module `name`: an agent `helper` with the given offers over a worker connection `vend` (slots, book, peek). */
function module(root: string, name: string, o: { offers: string; outside?: string[]; agent?: string; extraAgents?: string; grants?: string }) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "offers"), { recursive: true });
  const agent = o.agent ?? "helper";
  mkdirSync(join(dir, "agents", agent), { recursive: true });
  writeFileSync(join(dir, "agents", agent, "AGENTS.md"), "# Helper\n\nYou help.\n");
  writeFileSync(join(dir, "offers", "scheduling.md"), "Find a time with the owner.\n");
  writeFileSync(join(dir, "offers", "notes.md"), "Share the owner's notes.\n");
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: ${name}
title: ${name}
description: A module that offers services.
agents:
  ${agent}:
    name: ${name} helper
    description: Helps.
    connections: { ${name}c: [slots, book, peek]${o.grants ?? ""} }
    offers:
${o.offers}
${o.extraAgents ?? ""}
connections:
  ${name}c:
    transport: { kind: http, base: "https://vendor.invalid", auth: { kind: none } }
    tools: { read: [slots, peek, book] }
    outside:
${(o.outside ?? [outside("slots", "anyone"), outside("book", "team")]).join("\n")}
`,
  );
}
const offer = (name: string, o: { to?: string; uses?: string; when?: string; brief?: string; version?: number } = {}, conn = "democ") =>
  `      ${name}:
        version: ${o.version ?? 1}
        to: ${o.to ?? "anyone"}
        brief: offers/${o.brief ?? "scheduling"}.md
${o.when ? `        when: ${o.when}\n` : ""}        uses: { ${o.uses ?? `${conn}.slots: anyone`} }`;
const dirOf = () => mkdtempSync(join(tmpdir(), "ahq-offers-"));
const refused = async (w: HostWorld, name: string) => (await w.q("select state, why from core.modules where name = $1", [name]))[0];

let w: HostWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const notices = (h: HostWorld) => h.q("select source_id as key, body from events.log where workspace_id = $1 and kind = 'notice.owner' order by position", [h.ws]);

// ---- Pure: the minimum, the widening check, the pins.

test("the cells in force are the narrowest of module, owner, audience and capability max", () => {
  const decl = { to: "anyone" as const, uses: { "v.a": "anyone" as const, "v.b": "team" as const, "v.c": "anyone" as const } };
  const max = (t: string) => ({ "v.a": "anyone", "v.b": "team", "v.c": "team" })[t] as "team" | "anyone" | undefined;
  expect(effective(decl, undefined, max)).toEqual({ on: true, to: "anyone", uses: { "v.a": "anyone", "v.b": "team", "v.c": "team" } });
  expect(effective(decl, { to: "team", uses: { "v.b": "off" } }, max)).toEqual({ on: true, to: "team", uses: { "v.a": "team", "v.b": "off", "v.c": "team" } });
  expect(effective(decl, { on: false }, max).on).toBe(false);
  // A capability the module no longer declares drops out.
  expect(effective(decl, undefined, (t: string) => (t === "v.a" ? "anyone" : undefined)).uses).toEqual({ "v.a": "anyone" });
});

test("a saved value wider than its module is refused and a smaller one than the owner's last is not", () => {
  const ceilings = new Map([["helper", new Map([["scheduling", { to: "team" as const, uses: { "v.a": "team" as const } }]])]]);
  expect(wideningProblem(ceilings, { helper: { scheduling: { to: "anyone" } } })).toContain("team at most");
  expect(wideningProblem(ceilings, { helper: { scheduling: { uses: { "v.a": "anyone" } } } })).toContain("v.a");
  expect(wideningProblem(ceilings, { helper: { scheduling: { uses: { "v.z": "team" } } } })).toContain("doesn't use");
  expect(wideningProblem(ceilings, { nobody: {} })).toContain("offers no services");
  expect(wideningProblem(ceilings, { helper: { scheduling: { on: true, to: "team", uses: { "v.a": "team" } } } })).toBeUndefined();
});

test("a pin keeps what was open and starts a new offer or capability off", () => {
  const before = { to: "team" as const, uses: { "v.a": "team" as const } };
  expect(pinFor(undefined, before)).toEqual({ on: false });
  expect(pinFor(before, { to: "anyone", uses: { "v.a": "anyone", "v.b": "team" } })).toEqual({ to: "team", uses: { "v.a": "team", "v.b": "off" } });
  expect(pinFor(before, before)).toEqual({});
  expect(narrowest({ on: true, to: "team", uses: { "v.a": "off" } }, { to: "anyone", uses: { "v.a": "team" } })).toEqual({ on: true, to: "team", uses: { "v.a": "off" } });
});

// ---- Load.

test("an offer naming a tool without outside is refused at load", async () => {
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { uses: "democ.peek: anyone" }) });
  w = await hostWorld({ dirs: { official: root } });
  expect(await refused(w, "demo")).toMatchObject({ state: "refused", why: expect.stringContaining("declares no outside capability") });
});

test("a cell above max is refused", async () => {
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { uses: "democ.book: anyone" }) });
  w = await hostWorld({ dirs: { official: root } });
  expect(await refused(w, "demo")).toMatchObject({ state: "refused", why: expect.stringContaining("wider than its outside.max team") });
});

test("a missing or oversized brief refuses the module", async () => {
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { brief: "gone" }) });
  module(root, "big", { offers: offer("scheduling", {}, "bigc") });
  writeFileSync(join(root, "big", "offers", "scheduling.md"), "x".repeat(4_001));
  w = await hostWorld({ dirs: { official: root } });
  expect((await refused(w, "demo"))?.why).toContain("add offers/gone.md");
  expect((await refused(w, "big"))?.why).toContain("keep it under 4000");
});

test("a second owner_addressed offer is refused across modules", async () => {
  const root = dirOf();
  module(root, "first", { offers: offer("represent", { when: "owner_addressed", uses: "firstc.slots: team", to: "team" }, "firstc"), agent: "one" });
  module(root, "second", { offers: offer("represent", { when: "owner_addressed", uses: "secondc.slots: team", to: "team" }, "secondc"), agent: "two" });
  w = await hostWorld({ dirs: { official: root } });
  const states = await w.q("select name, state, why from core.modules where name in ('first', 'second') order by name");
  expect(states.filter((s) => s.state === "refused")).toHaveLength(1);
  expect(states.find((s) => s.state === "refused")?.why).toContain("one agent speaks for the owner");
});

test("a third-party offer to anyone over its own connection loads, and stays off until the owner turns it on", async () => {
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { uses: "democ.slots: anyone" }) });
  w = await hostWorld({ dirs: { official: root } });
  expect(await w.q("select 1 from core.settings where key = 'services_introduced'")).toHaveLength(1);
  const tp = join(dirOf(), "tp");
  module(dirname(tp), "tp", { offers: offer("scheduling", { uses: "tpc.slots: anyone" }, "tpc"), agent: "tphelper" });
  await loadOnce(w, { official: root, thirdParty: [tp] });
  expect((await w.q("select tier, state from core.modules where name = 'tp'"))[0]).toEqual({ tier: "third-party", state: "loaded" });
  const [agent] = await w.q("select id from core.agents where key = 'tphelper'");
  expect(await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id))).toEqual([]);
}, 60_000);

// ---- Reading.

let s: ServicesWorld;
let helper: Awaited<ReturnType<ServicesWorld["helper"]>>;
beforeAll(async () => {
  s = await servicesWorld();
  helper = await s.helper();
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);
const set = (value: unknown) => s.q("insert into core.settings (workspace_id, key, value) values ($1, 'agent_offers', $2) on conflict (workspace_id, key) do update set value = excluded.value", [s.ws, JSON.stringify(value)]);
const resolved = () => s.tx((x) => resolveOffers(x.tx, x.ws, helper));

test("the module's declaration is stored with its brief's text", async () => {
  const [row] = await s.q("select offer, version, module, to_, brief, uses from core.offers where workspace_id = $1", [s.ws]);
  expect(row).toMatchObject({ offer: "scheduling", version: 1, module: "svc", to_: "anyone", brief: "Find a time with the owner.", uses: { "svc.slots": "anyone", "svc.book": "team", "svchttp.lookup": "team" } });
});

test("resolveOffers takes min(module, owner, capability) and honours enablement", async () => {
  await s.q("delete from core.settings where workspace_id = $1 and key = 'agent_offers'", [s.ws]);
  const [full] = await resolved();
  expect(full).toMatchObject({ name: "scheduling", version: 1, to: "anyone", brief: "Find a time with the owner." });
  expect(Object.fromEntries(full?.uses.map((u) => [u.name, [u.tier, u.version, u.consequential]]) ?? [])).toEqual({ "svc.slots": ["anyone", 1, false], "svc.book": ["team", 2, true], "svchttp.lookup": ["team", 1, false] });
  await set({ helper: { scheduling: { to: "team", uses: { "svc.book": "off" } } } });
  const [narrow] = await resolved();
  expect(narrow?.to).toBe("team");
  expect(Object.fromEntries(narrow?.uses.map((u) => [u.name, u.tier]) ?? [])).toEqual({ "svc.slots": "team", "svchttp.lookup": "team" });
  await set({ helper: { scheduling: { on: false } } });
  expect(await resolved()).toEqual([]);
  // A value wider than the module (a stale row) still reads as the module's own.
  await set({ helper: { scheduling: { on: true, uses: { "svc.book": "anyone" } } } });
  expect((await resolved())[0]?.uses.find((u) => u.name === "svc.book")?.tier).toBe("team");
  await s.q("update core.agents set enabled = false where workspace_id = $1 and id = $2", [s.ws, helper]);
  expect(await resolved()).toEqual([]);
  await s.q("update core.agents set enabled = true where workspace_id = $1 and id = $2", [s.ws, helper]);
  await s.q("delete from core.settings where workspace_id = $1 and key = 'agent_offers'", [s.ws]);
});

test("a team member resolves its template's offers", async () => {
  const [{ id }] = await s.q("insert into core.agents (workspace_id, key, name, model, module, template) values ($1, 'helper-two', 'Helper two', 'role:default', 'svc', 'helper') returning id", [s.ws]);
  const mine = await s.tx((x) => resolveOffers(x.tx, x.ws, id));
  expect(mine.map((o) => o.name)).toEqual(["scheduling"]);
  await s.q("update core.agents set enabled = false where workspace_id = $1 and id = $2", [s.ws, helper]);
  expect(await s.tx((x) => resolveOffers(x.tx, x.ws, id))).toEqual([]);
  await s.q("update core.agents set enabled = true where workspace_id = $1 and id = $2", [s.ws, helper]);
});

test("the setting refuses a value wider than the module and accepts a narrower one", async () => {
  const save = async (value: unknown) => {
    const cur = (await s.core.settings.read(s.ws, [{ kind: "setting", key: "agent_offers" }]))[0];
    return s.core.settings.ownerSave(s.ws, s.ownerId, [{ subject: { kind: "setting", key: "agent_offers" }, value, base: cur?.rev ?? 0 }], "board");
  };
  expect(await save({ helper: { scheduling: { uses: { "svc.book": "anyone" } } } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ nobody: { x: {} } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ helper: { scheduling: { to: "team" } } })).toHaveProperty("revision");
  // An entry gone stale in an upgrade (its offer is no longer declared) never blocks another edit that leaves it as it was.
  await set({ helper: { scheduling: { to: "team" }, gone: { on: false } } });
  const cur = (await s.core.settings.read(s.ws, [{ kind: "setting", key: "agent_offers" }]))[0];
  expect(await s.core.settings.ownerSave(s.ws, s.ownerId, [{ subject: { kind: "setting", key: "agent_offers" }, value: { helper: { scheduling: { to: "team", on: false }, gone: { on: false } } }, base: cur?.rev ?? 0 }], "board")).toHaveProperty("revision");
  await s.q("delete from core.settings where workspace_id = $1 and key = 'agent_offers'", [s.ws]);
});

test("narrowing revokes live policies, and only that offer's", async () => {
  const p = await s.policy(helper, { conversation: "rev|1" });
  const other = await s.policy(helper, { conversation: "rev|2", offer: { name: "other", version: 1 } });
  const cur = (await s.core.settings.read(s.ws, [{ kind: "setting", key: "agent_offers" }]))[0];
  const saved = await s.core.settings.ownerSave(s.ws, s.ownerId, [{ subject: { kind: "setting", key: "agent_offers" }, value: { helper: { scheduling: { on: false } } }, base: cur?.rev ?? 0 }], "board");
  expect(saved).toHaveProperty("revision");
  const rows = await s.q("select id, revoked_at is not null as revoked from core.request_policies where workspace_id = $1 and id = any($2)", [s.ws, [p.id, other.id]]);
  expect(Object.fromEntries(rows.map((r) => [r.id, r.revoked]))).toEqual({ [p.id]: true, [other.id]: false });
});

test("turning `represent` off revokes the representative's live policies and no one else's", async () => {
  const rep = await s.policy(helper, { kind: "represent", conversation: "rep|1", offer: { name: "represent", version: 1 } });
  const svc = await s.policy(helper, { conversation: "rep|2" });
  await s.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'represent', 1, 'cos', 'owner_addressed', 'team', 'b', 'useful', 'conversation') on conflict do nothing", [s.ws, helper]);
  const save = async (value: string) => {
    const cur = (await s.core.settings.read(s.ws, [{ kind: "setting", key: "represent" }]))[0];
    return s.core.settings.ownerSave(s.ws, s.ownerId, [{ subject: { kind: "setting", key: "represent" }, value, base: cur?.rev ?? 0 }], "board");
  };
  expect(await save("on")).toHaveProperty("revision");
  expect(await s.q("select count(*)::int as n from core.request_policies where id = $1 and revoked_at is not null", [rep.id])).toEqual([{ n: 0 }]);
  expect(await save("off")).toHaveProperty("revision");
  const rows = await s.q("select id, revoked_at is not null as revoked from core.request_policies where id = any($1)", [[rep.id, svc.id]]);
  expect(Object.fromEntries(rows.map((r) => [r.id, r.revoked]))).toEqual({ [rep.id]: true, [svc.id]: false });
});

// ---- Introduction and upgrades.

test("zero offers mark nothing; the first start with offers opens them with one line; a later new offer starts off with one line", async () => {
  const none = dirOf();
  w = await hostWorld({ dirs: { official: none } });
  expect(await w.q("select 1 from core.settings where key = 'services_introduced'")).toEqual([]);
  expect(await notices(w)).toEqual([]);

  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { uses: "democ.slots: anyone, democ.book: team" }) });
  // An install already set up is told once.
  await w.q("update core.workspaces set onboarded_at = now()");
  await loadOnce(w, { official: root });
    expect(await w.q("select 1 from core.settings where key = 'services_introduced'")).toHaveLength(1);
  expect(await w.q("select 1 from core.settings where key = 'agent_offers'")).toEqual([]);
  const [agent] = await w.q("select id from core.agents where key = 'helper'");
  const open = await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id));
  expect(open.map((o) => [o.name, o.to])).toEqual([["scheduling", "anyone"]]);
  const lines = await notices(w);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.key).toBe("services:introduced");
  expect(JSON.stringify(lines[0]?.body)).toContain("scheduling (anyone)");

  // A later release adds an offer, widens an audience's cell and a new capability: all of it starts held.
  module(root, "demo", { offers: `${offer("scheduling", { to: "anyone", uses: "democ.slots: anyone, democ.book: team, democ.peek: anyone" })}\n${offer("notes", { brief: "notes", uses: "democ.slots: anyone" })}`, outside: [outside("slots", "anyone"), outside("book", "team"), outside("peek", "anyone")] });
  await loadOnce(w, { official: root });
  const after = await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id));
  expect(after.map((o) => o.name)).toEqual(["scheduling"]);
  expect(after[0]?.uses.map((u) => u.name).sort()).toEqual(["democ.book", "democ.slots"]);
  const later = await notices(w);
  expect(later).toHaveLength(2);
  expect(String(later[1]?.key)).toContain("services:available:demo:");
  expect(JSON.stringify(later[1]?.body)).toContain("notes");
  // The owner turns the new one on: it opens, and a republish with nothing new adds no line.
  await w.q("update core.settings set value = jsonb_set(value, '{helper,notes,on}', 'true') where key = 'agent_offers'");
  expect((await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id))).map((o) => o.name)).toEqual(["notes", "scheduling"]);
  await loadOnce(w, { official: root });
  expect(await notices(w)).toHaveLength(2);
}, 60_000);

test("a new install opens its first offers without announcing them", async () => {
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { uses: "democ.slots: anyone, democ.book: team" }) });
  w = await hostWorld({ dirs: { official: dirOf() } });
  await w.q("update core.workspaces set onboarded_at = null");
  await loadOnce(w, { official: root });
  expect(await w.q("select 1 from core.settings where key = 'services_introduced'")).toHaveLength(1);
  expect(await notices(w)).toEqual([]);
}, 60_000);

test("a module that widens an audience leaves the owner's narrower cell where it was", async () => {
  const none = dirOf();
  w = await hostWorld({ dirs: { official: none } });
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling", { to: "team", uses: "democ.slots: team" }) });
  await loadOnce(w, { official: root });
  const [agent] = await w.q("select id from core.agents where key = 'helper'");
  module(root, "demo", { offers: offer("scheduling", { to: "anyone", uses: "democ.slots: anyone" }) });
  await loadOnce(w, { official: root });
  const [o] = await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id));
  expect(o?.to).toBe("team");
  expect(o?.uses[0]?.tier).toBe("team");
});

test("a module that returns after being turned off keeps what its offers were", async () => {
  const none = dirOf();
  w = await hostWorld({ dirs: { official: none } });
  const root = dirOf();
  module(root, "demo", { offers: offer("scheduling") });
  await loadOnce(w, { official: root });
  const [agent] = await w.q("select id from core.agents where key = 'helper'");
  await loadOnce(w, { official: none });
  expect(await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id))).toEqual([]);
  expect(await w.q("select 1 from core.offers where module = 'demo'")).toHaveLength(1);
  await loadOnce(w, { official: root });
  expect((await w.tx((x) => resolveOffers(x.tx, x.ws, agent.id))).map((o) => o.name)).toEqual(["scheduling"]);
});

test("a module refused in the boot's final pass is never announced as an offer", async () => {
  const root = dirOf();
  const local = dirOf();
  const put = (module: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(local, module, path.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(local, module, path), text);
    }
  };
  const header = (name: string, extra: string[]) => ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} test module.`, ...extra, ""].join("\n");
  // alpha offers a service and is granted zeta's connection, so it publishes against zeta's prospective manifest; zeta then fails its
  // own publish (no handbook), and only the final pass finds alpha's required connection unmade.
  put("alpha", {
    "manifest.yaml": header("alpha", ["agents:", "  alpha-bot:", "    name: Alpha", "    connections:", "      vendor: [echo]", "    offers:", "      scheduling: { version: 1, to: team, brief: offers/scheduling.md }"]),
    "agents/alpha-bot/AGENTS.md": "You test a required connection.\n",
    "offers/scheduling.md": "Find a time.\n",
  });
  put("zeta", {
    "manifest.yaml": header("zeta", ["connections:", "  vendor:", '    transport: { kind: http, base: "https://example.com/api", auth: { kind: none } }', "    tools:", "      read: [echo]", "agents:", "  zeta-bot:", "    name: Zeta", "    reports_to: alpha-bot"]),
  });
  module(root, "other", { offers: offer("notes", { brief: "notes", uses: "otherc.slots: anyone" }, "otherc"), agent: "second" });
  w = await hostWorld({ dirs: { official: root, local } });
  expect(w.host.registry.refused.get("alpha")).toContain("agent alpha-bot is granted vendor, which no loaded module declares");
  // Boot again as an install already set up, which is the one told about services.
  await w.q("delete from core.settings where key = 'services_introduced'");
  await w.q("update core.workspaces set onboarded_at = now()");
  await loadOnce(w, { official: root, local });
  const lines = await notices(w);
  expect(lines).toHaveLength(1);
  expect(JSON.stringify(lines[0]?.body)).toContain("other helper");
  expect(JSON.stringify(lines[0]?.body)).not.toContain("Alpha");
}, 60_000);
