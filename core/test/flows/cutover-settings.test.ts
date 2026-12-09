import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { fileVault } from "../../src/modhost/index.ts";
import { computersOpts, repoSettings } from "../../src/runtime/index.ts";
import { importLegacy, legacyOffered, newInCore, stageCopy, verifyImport, type ImportReport } from "../../src/cutover/index.ts";
import { AgentId, TaskId, type AgentId as AgentIdT } from "../../src/kinds/index.ts";
import { reserveKeyed } from "../../src/policy/index.ts";
import { pendingStep, startScheduler, type PendingState } from "../../src/work/index.ts";
import { buildLegacyMini, paperclipSnapshot, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { fakeVault, moduleFacts, orgPorts, OWN, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { resetChecks, sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

let mini: LegacyMini | undefined;
afterEach(() => {
  mini?.close();
  mini = undefined;
});

// The file's worlds, one open at a time (the tests that switch organisations come last): the Paperclip snapshot's tables stand in both. A test starts from how
// they booted: no modules, grants, schedules or import record, and the snapshot's tables (the ones a test fills) empty.
const PAPERCLIP = ["agents", "routines", "routine_triggers"].map((t) => `"cutover_pc"."${t}"`);
const CUTOVER = ["deferred_fks", "idmap", "obligations", "report", "runs", "seqmap"].map((t) => `cutover.${t}`);
// What these journeys write: agents and their grants, modules, schedules, the tasks a schedule files, the settings' revisions and the import's own record.
const CORE = ["agents", "grants", "tools", "modules", "schedules", "tasks", "inputs", "pending", "wakes", "work_items", "subscriptions", "task_markers", "attempts", "effects", "spend_imported", "task_spend_pruned", "revisions", "revision_changes", "workspaces"].map((t) => `core.${t}`);
const tables = () => [...CORE, ...CUTOVER, ...PAPERCLIP];
const reset = async (w: SettingsWorld, _organisations?: boolean) => {
  w.facts.length = 0;
  w.ceilings.clear();
  w.validateCalls.length = 0;
  w.setValidator(async () => ({ ok: true }));
  await resetChecks(w);
};
const snapshot = async (w: SettingsWorld) => {
  await w.db.owner.tx((tx) => paperclipSnapshot(tx, "cutover_pc"));
  return w;
};
const org: { vault: ReturnType<typeof fakeVault> } = { vault: fakeVault() };
const shared = sharedWorld(
  async (organisations: boolean) => snapshot(await settingsWorld(organisations ? { ports: orgPorts({ share: (set: { secret: string; value: string }[], unset: { secret: string }[]) => org.vault.share(set, unset) } as never) } : {})),
  reset,
  { key: (organisations: boolean) => (organisations ? "org" : "default"), tables },
);
const fresh = () => shared(false);
const freshOrg = () => shared(true);

const KERNEL = "data/kernel/kernel.db";
const write = (path: string, text: string) => (mkdirSync(join(path, ".."), { recursive: true }), writeFileSync(path, text));

// A legacy root with its compiled config, the instance checkout its `.env` names, and an empty Paperclip snapshot.
async function open(o: { env?: string; modules?: { name: string; enabled: boolean }[]; instance?: string; profile?: string; grants?: unknown; modulesFacts?: ReturnType<typeof moduleFacts>[] } = {}) {
  const world = await fresh();
  for (const m of o.modulesFacts ?? []) await world.addModule(m, true);
  mini = buildLegacyMini({ stores: [KERNEL] });
  const root = mini.root;
  const inst = mkdtempSync(join(tmpdir(), "legacy-inst-"));
  write(join(root, ".env"), `AIDENHQ_INSTANCE_DIR=${inst}\n${o.env ?? ""}`);
  write(join(inst, "instance.yaml"), o.instance ?? "settings: {}\n");
  if (o.profile !== undefined) write(join(inst, "owner/profile.md"), o.profile);
  write(join(root, "config/modules.json"), JSON.stringify(o.modules ?? []));
  if (o.grants) write(join(root, "config/grants/grants.json"), JSON.stringify(o.grants));
  const run = (extra: { ciRunners?: string } = {}): Promise<ImportReport> => importLegacy(world.core.store, world.db.owner, { root, pcSchema: "cutover_pc", warehouseUrl: world.db.url }, "final", { now: () => new Date(), settings: world.s, only: ["settings", "grants", "pauses", "schedules", "spend"], ...extra });
  return { w: world, mini, root, run };
}

test("settings import only differences", async () => {
  const x = await open({
    modulesFacts: [
      moduleFacts("kit", { settings: { kit_mode: { title: "Mode", default: "a" }, kit_other: { title: "Other", default: "b" } } }),
      moduleFacts("off"),
    ],
    modules: [
      { name: "kit", enabled: true },
      { name: "off", enabled: false },
      { name: "gone", enabled: true },
    ],
    instance: "settings:\n  kit_mode: a\n  kit_other: z\n  mystery: 1\n  exposure: tailscale\n",
  });
  await x.w.q("update core.modules set enabled = false where name = 'off'");
  await x.w.q("update core.modules set enabled = false where name = 'kit'");
  const report = await x.run();
  // kit_mode equals its default (no row, no revision, not overridden); kit_other differs; kit was off and legacy had it on.
  expect(await x.w.value("kit_mode")).toBe("a");
  expect(await x.w.rev("setting:kit_mode")).toBe(0);
  expect(await x.w.value("kit_other")).toBe("z");
  expect(await x.w.q("select via from core.revisions order by seq")).toEqual([{ via: "import" }, { via: "import" }]);
  expect((await x.w.q("select enabled from core.modules where name = 'kit'"))[0].enabled).toBe(true);
  expect((await x.w.q("select enabled from core.modules where name = 'off'"))[0].enabled).toBe(false);
  expect(report.listed.map((l) => `${l.kind}:${l.ref}`)).toEqual(expect.arrayContaining(["module:gone", "setting:mystery", "host_setting:exposure"]));
  // A second run changes nothing.
  await x.run();
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(2);
});

test("the owner's profile and decisions carry from the instance repo's owner/profile.md", async () => {
  const profile = "## How the owner works\n\nShort answers.\n\n## Owner decisions\n\n- No Friday deploys. (2026-12-01)\n";
  const x = await open({ profile });
  await x.run();
  expect(await x.w.value("owner_profile")).toBe(profile);
});

// The cutover imports a staged copy of legacy, never the live checkout: the profile must travel in it (the owner's standing decisions
// once never reached the core because the copy staged only instance.yaml and apps.yaml).
test("the staged copy carries the owner's profile; the import saves it and the verification names a core that lacks it", async () => {
  const profile = "Sudo is allowed on the host.\n\n## Owner decisions\n\n- No Friday deploys. (2026-12-01)\n- Releases wait for the owner. (2026-12-02)\n";
  const x = await open({ profile });
  const staged = mkdtempSync(join(tmpdir(), "legacy-staged-"));
  await stageCopy({ from: x.root, to: staged, now: new Date() });
  expect(readFileSync(join(staged, "instance/owner/profile.md"), "utf8")).toBe(profile);
  const src = { root: staged, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url };
  const check = async () => (await verifyImport(x.w.db.owner, src)).checks.find((c) => c.name === "profile");
  expect(await check()).toMatchObject({ ok: false });
  await importLegacy(x.w.core.store, x.w.db.owner, src, "final", { now: () => new Date(), settings: x.w.s, only: ["settings"] });
  expect(await x.w.value("owner_profile")).toBe(profile);
  expect(await check()).toMatchObject({ ok: true });
  // Carried by the import: the startup repair is marked done, so it never restores a decision the owner removes later.
  expect((await x.w.q("select 1 from cutover.report where kind = 'repair' and ref = 'owner_profile'")).length).toBe(1);
  await x.w.q("delete from core.settings where workspace_id = $1 and key = 'owner_profile'", [x.w.ws]);
  expect((await check())?.detail).toContain("owner_profile");
});

test("the staged copy carries the profile as the pinned instance commit holds it", async () => {
  const x = await open({ profile: "## Owner decisions\n\n- At the commit. (2026-12-01)\n" });
  const inst = readFileSync(join(x.root, ".env"), "utf8").match(/AIDENHQ_INSTANCE_DIR=(.*)/)?.[1] ?? "";
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-C", inst, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).exitCode).toBe(0);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  const sha = Bun.spawnSync(["git", "-C", inst, "rev-parse", "HEAD"]).stdout.toString().trim();
  write(join(inst, "owner/profile.md"), "## Owner decisions\n\n- Edited after the commit. (2026-12-02)\n");
  const staged = mkdtempSync(join(tmpdir(), "legacy-staged-"));
  await stageCopy({ from: x.root, to: staged, now: new Date(), instanceSha: sha });
  expect(readFileSync(join(staged, "instance/owner/profile.md"), "utf8")).toContain("At the commit");
});

test("a numeric chat id a legacy list held unquoted is carried as text", async () => {
  const x = await open({
    modulesFacts: [moduleFacts("chat", { settings: { chat_exclude_chats: { title: "Excluded", default: [], pattern: "^-?[0-9]{1,20}$" } } })],
    modules: [{ name: "chat", enabled: true }],
    instance: "settings:\n  chat_exclude_chats: [12, -100345, '77']\n",
  });
  const report = await x.run();
  expect(await x.w.value("chat_exclude_chats")).toEqual(["12", "-100345", "77"]);
  expect(report.listed.map((l) => l.ref)).not.toContain("chat_exclude_chats");
});

test("legacy's bare maintainer_repos list is carried as the github module's { repos } object", async () => {
  const entries = [{ repo: "acme/api", security_prs: true, triage: "new+backlog", actions: { duplicate: "close", invalid: "label", fixed: "label" }, no_reply_days: 1 }, "acme/web", { repo: "acme/docs", actions: null, triage_cap_per_author_day: null, fix_label: 7 }, { repo: "acme/a", fix_label: true }, { repo: "acme/b", fix_label: null }];
  const kit = moduleFacts("gh", { settings: { maintainer_repos: { title: "Repos", type: "object", default: { repos: [] } } } });
  const x = await open({ modulesFacts: [kit], modules: [{ name: "gh", enabled: true }], instance: `settings:\n  maintainer_repos: ${JSON.stringify(entries)}\n` });
  const report = await x.run();
  expect(await x.w.value("maintainer_repos")).toEqual({ repos: [entries[0], entries[1], { repo: "acme/docs", fix_label: "7" }, { repo: "acme/a", fix_label: "true" }, { repo: "acme/b", fix_label: "null" }] });
  expect(report.listed.map((l) => l.ref)).not.toContain("maintainer_repos");
});

test("a maintainer_repos value that is not legacy's list is left as it is, so the setting refuses it", async () => {
  const kit = moduleFacts("gh", { settings: { maintainer_repos: { title: "Repos", type: "object", default: { repos: [] } } } });
  const x = await open({ modulesFacts: [kit], modules: [{ name: "gh", enabled: true }], instance: "settings:\n  maintainer_repos: nonsense\n" });
  const report = await x.run();
  expect(await x.w.value("maintainer_repos")).toEqual({ repos: [] });
  expect(report.listed.map((l) => l.ref)).toContain("maintainer_repos");
});

test("Slack's events mode is what legacy used: its own slack_events, else legacy's default, Socket Mode", async () => {
  const slack = () => [moduleFacts("slack", { settings: { slack_events: { title: "Slack events", default: "socket", values: ["socket", "http"] } } })];
  const hosted = await open({ modulesFacts: slack(), modules: [{ name: "slack", enabled: true }], instance: "settings:\n  slack_events: http\n" });
  await hosted.run();
  expect(await hosted.w.value("slack_events")).toBe("http");
  mini?.close();
  const socket = await open({ modulesFacts: slack(), modules: [{ name: "slack", enabled: true }] });
  await socket.run();
  expect(await socket.w.value("slack_events")).toBe("socket");
});

test("legacy's front door for shared apps becomes the new core's settings; what has no home is listed", async () => {
  const identity = { header: "x-front-identity", issuer: "https://auth.example.test", jwks_url: "https://auth.example.test/jwks", auth_method: "okta" };
  const x = await open({
    instance: `settings:\n  edge:\n    identity: ${JSON.stringify(identity)}\n    team_domain: team.cloudflareaccess.com\n    front: { address: 100.64.0.1, port: 8443 }\n    my_apps: { host: aidenhq-apps.app.example.test, aud: aud-apps }\n    previews: true\n    test_user: { email: canary@aidenhq.test, apps: [site] }\n`,
  });
  const report = await x.run();
  // Legacy's sign-in for shared apps was Cloudflare Access when app_login was unset.
  expect(await x.w.value("app_login")).toBe("access");
  expect(await x.w.value("app_identity")).toEqual(identity);
  expect(await x.w.value("access_team")).toBe("team.cloudflareaccess.com");
  // The front door's listener: legacy's { address, port } is the new core's `<address>:<port>`, a host setting the updater applies.
  expect(await x.w.value("app_front")).toBe("100.64.0.1:8443");
  // The My apps host, as legacy named it.
  expect(await x.w.value("my_apps")).toEqual({ host: "aidenhq-apps.app.example.test", aud: "aud-apps" });
  // The identity app_page_canary signs in as, and its apps, carried as they were.
  expect(await x.w.value("test_user")).toEqual({ email: "canary@aidenhq.test", apps: ["site"] });
  expect((await x.w.q("select r.host_state from core.revisions r join core.revision_changes c on c.revision_id = r.id where c.subject_key = 'setting:app_front'"))[0]).toEqual({ host_state: "pending" });
  // Pull request previews, a host setting too (the tunnel routes each shared app's *.<host>).
  expect(await x.w.value("app_previews")).toBe(true);
  expect(report.listed.filter((l) => l.ref.startsWith("edge.")).map((l) => l.ref)).toEqual([]);
  expect(report.listed.some((l) => l.ref === "edge")).toBe(false);
  await x.run();
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(7);
});

test("a front door identity whose keys aren't https is refused and listed, never saved", async () => {
  const identity = { header: "x-front-identity", issuer: "https://auth.example.test", jwks_url: "http://auth.example.test/jwks" };
  const x = await open({ instance: `settings:\n  app_login: header-jwt\n  edge:\n    identity: ${JSON.stringify(identity)}\n` });
  const report = await x.run();
  expect(await x.w.value("app_identity")).toBeNull();
  expect(report.listed.find((l) => l.ref === "app_identity")?.why).toContain("https");
});

test("an app_login legacy set is carried as it is, with no edge", async () => {
  const x = await open({ instance: "settings:\n  app_login: password\n" });
  await x.run();
  expect(await x.w.value("app_login")).toBe("password");
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(0);
});

test("imported grants never widen: a tool beyond the manifest is listed, not carried", async () => {
  // The owner's own grants are the connections instance.yaml overrides name: only those are carried.
  const x = await open({ instance: "overrides:\n  agents:\n    scout:\n      connections:\n        conn?: [read1]\n" });
  // Its module is loaded: the manifest's grants are what the import may narrow, never widen.
  await x.w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'scouting', 'official', '', 'loaded')", [x.w.ws]);
  const a: AgentIdT = await x.w.agent("scout", false, "scouting");
  await x.w.tool("conn", "read1", "read");
  await x.w.tool("conn", "write1", "write");
  await x.w.grantTools(a, "conn", ["read1"]);
  const legacy = (tools: string[]) => ({ agents: { [randomUUID()]: { key: "scout", tools: { conn: tools } } } });
  const put = (g: unknown) => write(join(x.root, "config/grants/grants.json"), JSON.stringify(g));
  const granted = async () => (await x.w.q("select tool from core.grants where agent_id = $1 order by tool", [a])).map((r) => r.tool);

  // An unknown tool is listed and dropped; what is left equals the default, so nothing is saved.
  put(legacy(["read1", "retired_tool"]));
  const report = await x.run();
  expect(report.listed.map((l) => l.ref)).toContain("scout:conn.retired_tool");
  expect(await granted()).toEqual(["read1"]);
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(0);

  // A tool beyond what the manifest gives is listed and not carried; the rest is, and the import goes on.
  put(legacy(["read1", "write1"]));
  const beyond = await x.run();
  expect(beyond.listed.find((l) => l.ref === "scout:conn.write1")?.why).toContain("not carried");
  expect(await granted()).toEqual(["read1"]);

  // A narrower legacy set is carried.
  await x.w.grantTools(a, "conn", ["write1"]);
  put(legacy(["read1"]));
  await x.run();
  expect(await granted()).toEqual(["read1"]);
  expect(await x.w.q("select via from core.revisions")).toEqual([{ via: "import" }]);

  // An agent no loaded module declares (its module off or refused, or none) holds nothing: its legacy grants are listed, not
  // carried, and the import goes on.
  await x.w.agent("orphan");
  put({ agents: { [randomUUID()]: { key: "scout", tools: { conn: ["read1"] } }, [randomUUID()]: { key: "orphan", tools: { conn: ["read1", "write1"] } } } });
  const off = await x.run();
  expect(off.listed.find((l) => l.ref === "orphan")?.why).toContain("its module is not loaded");
  expect(await x.w.q("select 1 from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'orphan'")).toEqual([]);
});

test("an agent's legacy overrides carry as its own fields, and what the core has no place for is listed", async () => {
  const x = await open({
    instance: "overrides:\n  all:\n    skills: { add: [kit.style] }\n  agents:\n    steward:\n      max_parallel: 6\n      timeout_sec: 3600\n      heartbeat: 6\n      skills: { add: [library.owner-taste], remove: [kit.style] }\n    reviewer:\n      max_parallel: 40\n      reasoning_effort: low\n      computer: true\n",
  });
  const steward = await x.w.agent("steward");
  const reviewer = await x.w.agent("reviewer");
  await x.w.q("update core.agents set model = 'openrouter/~vendor/model-a', effort = 'high' where id = $1", [reviewer]);
  const checkIn = (await x.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, '{}', '7 */4 * * *', 'UTC', now(), 'kit.steward-check-in', 'kit') returning id", [x.w.ws, steward]))[0].id;
  const imp = () => importLegacy(x.w.core.store, x.w.db.owner, { root: x.root, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url }, "final", { now: () => new Date(), settings: x.w.s, only: ["agent_overrides"] });
  const report = await imp();
  expect((await x.w.q("select max_parallel from core.agents where id = $1", [steward]))[0].max_parallel).toBe(6);
  expect((await x.w.q("select models from core.agents where id = $1", [reviewer]))[0].models).toEqual({ openrouter: { model: "~vendor/model-a", effort: "low" } });
  expect((await x.w.q("select cron, paused from core.schedules where id = $1", [checkIn]))[0]).toEqual({ cron: "42 */6 * * *", paused: false });
  const refs = report.listed.filter((l) => l.ref.startsWith("overrides.agents.")).map((l) => l.ref).sort();
  // A value the core refuses (max_parallel above 10), a retired field and a skill not in effect are each listed, never dropped quietly.
  expect(refs).toEqual(["overrides.agents.reviewer.computer", "overrides.agents.reviewer.max_parallel", "overrides.agents.steward.skills", "overrides.agents.steward.timeout_sec"]);
  expect(await x.w.q("select value from core.settings where key = 'agent_skills_all'")).toEqual([{ value: ["kit.style"] }]);
  // A skill every agent gets, removed from one, still reaches it: listed with the add the core has no override for.
  expect(report.listed.find((l) => l.ref === "overrides.agents.steward.skills")?.why).toContain("library.owner-taste, kit.style");
  expect(report.counts["agent_overrides"]).toEqual({ legacy: 8, imported: 4, dropped: { not_carried: 4 } });
  // Again: nothing new is saved.
  const revs = (await x.w.q("select count(*)::int as n from core.revisions"))[0].n;
  await imp();
  expect((await x.w.q("select count(*)::int as n from core.revisions"))[0].n).toBe(revs);
});

test("a migrated install is onboarded: Home shows it no Get started and no first teammate", async () => {
  const x = await open();
  const imp = () => importLegacy(x.w.core.store, x.w.db.owner, { root: x.root, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url }, "final", { now: () => new Date(), settings: x.w.s, only: ["onboarded"] });
  expect((await x.w.q("select onboarded_at from core.workspaces"))[0].onboarded_at).toBeNull();
  await imp();
  const [first] = await x.w.q("select onboarded_at from core.workspaces");
  expect(first.onboarded_at).toBeInstanceOf(Date);
  // Running again keeps the first mark.
  await imp();
  expect((await x.w.q("select onboarded_at from core.workspaces"))[0].onboarded_at).toEqual(first.onboarded_at);
});

test("a legacy module's own default grant is not carried as the owner's: the manifest's tools reach the agent", async () => {
  const x = await open();
  await x.w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'scouting', 'official', '', 'loaded')", [x.w.ws]);
  const a: AgentIdT = await x.w.agent("scout", false, "scouting");
  await x.w.tool("conn", "read1", "read");
  await x.w.tool("conn", "write1", "write");
  await x.w.grantTools(a, "conn", ["read1", "write1"]);
  // Legacy never gave the agent write1 (its runner did that work), and the owner overrode nothing: the new manifest's grant stands.
  write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: { [randomUUID()]: { key: "scout", tools: { conn: ["read1"] } } }, routine_keys: {} }));
  await x.run();
  expect((await x.w.q("select tool from core.grants where agent_id = $1 order by tool", [a])).map((r) => r.tool)).toEqual(["read1", "write1"]);
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(0);
});

test("an owner's old list narrows only what legacy offered: a tool new in the core stays granted, through the staged copy, and verification accepts it", async () => {
  const x = await open({ instance: "overrides:\n  agents:\n    scout:\n      connections:\n        conn?: [read1]\n" });
  await x.w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'scouting', 'official', '', 'loaded')", [x.w.ws]);
  const a: AgentIdT = await x.w.agent("scout", false, "scouting");
  await x.w.tool("conn", "read1", "read");
  await x.w.tool("conn", "write1", "write");
  await x.w.tool("conn", "learn1", "destructive");
  await x.w.grantTools(a, "conn", ["read1", "write1", "learn1"]);
  // Legacy's own module offered read1 and write1; learn1 did not exist, so the owner's list could not have left it out.
  write(join(x.root, "modules/scouting/module.yaml"), "name: scouting\nconnections:\n  conn:\n    tools:\n      read: [ read1 ]\n      write: [ write1 ]\n");
  write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: { [randomUUID()]: { key: "scout", tools: { conn: ["read1"] } } }, routine_keys: {} }));
  // The import reads the staged copy, as the cutover does: the module definitions travel in it.
  const staged = mkdtempSync(join(tmpdir(), "legacy-staged-"));
  await stageCopy({ from: x.root, to: staged, now: new Date() });
  expect(readFileSync(join(staged, "modules/scouting/module.yaml"), "utf8")).toContain("write: [ write1 ]");
  const r = await importLegacy(x.w.core.store, x.w.db.owner, { root: staged, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url }, "final", { now: () => new Date(), settings: x.w.s, only: ["grants"] });
  expect(r.listed.map((l) => l.ref)).not.toContain("scout:conn.learn1");
  const granted = async () => (await x.w.q("select tool from core.grants where agent_id = $1 order by tool", [a])).map((g) => g.tool);
  expect(await granted()).toEqual(["learn1", "read1"]);
  // The verification, which refuses an effective grant wider than the legacy one, accepts the new tool and still refuses an old one the owner left out.
  const wider = async () => (await verifyImport(x.w.db.owner, { root: staged, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url })).checks.map((c) => c.detail).join(" ");
  expect(await wider()).not.toContain("wider than its legacy grants");
  await x.w.grantTools(a, "conn", ["read1", "write1", "learn1"]);
  expect(await wider()).toContain("grant scout conn.write1: wider than its legacy grants");
  // A tool the owner's list left out that legacy did offer stays revoked, and one a legacy tool was renamed into is not new.
  expect(newInCore(legacyOffered(staged), "conn", "write1")).toBe(false);
  expect(newInCore(legacyOffered(staged), "conn", "learn1")).toBe(true);
  expect(newInCore(legacyOffered(staged), "other", "anything")).toBe(false);
});

test("each schedule line stands where its own legacy trigger stood; a trigger that never fired starts as a new line", async () => {
  const x = await open();
  const a = await x.w.agent("cron");
  const far = new Date("3000-01-01T00:00:00Z");
  const line = async (key: string, cron: string) =>
    (await x.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module, paused) values ($1, $2, '{}', $3, 'UTC', $4, $5, 'kit', true) returning id", [x.w.ws, a, cron, far, key]))[0].id as string;
  const weekly = await line("kit.digest", "0 9 * * 5");
  const daily = await line("kit.digest#2", "0 9 * * *");
  const r = randomUUID();
  const friday = new Date("2026-12-04T09:00:00Z");
  await x.w.db.owner.tx(async (tx) => {
    await tx.query("insert into cutover_pc.routines (id, status) values ($1, 'paused')", [r]);
    await tx.query("insert into cutover_pc.routine_triggers (id, routine_id, kind, enabled, cron_expression, last_fired_at) values ($1, $2, 'schedule', true, '0 9 * * 5', $3), ($4, $2, 'schedule', true, '0 9 * * *', null)", [randomUUID(), r, friday, randomUUID()]);
  });
  write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: {}, routine_keys: { [r]: "digest" } }));
  await x.run();
  const at = async (id: string) => (await x.w.q("select last_slot from core.schedules where id = $1", [id]))[0].last_slot;
  expect(await at(weekly)).toEqual(friday);
  expect(await at(daily)).toBeNull();
});

test("a tool the manifests moved to another connection: the owner's revoke carries, and the connection's other tools stay", async () => {
  const x = await open({ instance: "overrides:\n  agents:\n    scout:\n      connections:\n        fleet_steward?: [fleet_check]\n" });
  await x.w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'scouting', 'official', '', 'loaded')", [x.w.ws]);
  const a: AgentIdT = await x.w.agent("scout", false, "scouting");
  await x.w.tool("core", "fleet_operate", "write");
  await x.w.tool("core", "other", "read");
  await x.w.tool("fleet_steward", "fleet_check", "read");
  await x.w.grantTools(a, "core", ["fleet_operate", "other"]);
  const granted = async () => (await x.w.q("select tool from core.grants where agent_id = $1 and connection = 'core' order by tool", [a])).map((r) => r.tool);
  const put = (tools: string[]) => write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: { [randomUUID()]: { key: "scout", tools: { fleet_steward: tools } } }, routine_keys: {} }));
  // The owner kept fleet_check and revoked fleet_operate: the revoke is carried; core.other was never legacy's to narrow.
  put(["fleet_check"]);
  await x.run();
  expect(await granted()).toEqual(["other"]);
});

test("slots across the freeze fire exactly once", async () => {
  const x = await open();
  const a = await x.w.agent("cron");
  // Legacy fired the slot before the last half-hour boundary; reopening is past that boundary and before the next, so exactly one slot is owed.
  const half = 30 * 60_000;
  const boundary = Math.floor(Date.now() / half) * half;
  const fired = new Date(boundary - half);
  const far = new Date("3000-01-01T00:00:00Z");
  const sched = async (key: string) =>
    (await x.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, $3, '*/30 * * * *', 'UTC', $4, $5, 'kit') returning id", [x.w.ws, a, JSON.stringify({ title: key }), far, key]))[0].id as string;
  // Legacy keys a routine bare; the core keys it `<module>.<key>`, and a second schedule line `<module>.<key>#2`.
  const brief = await sched("kit.brief");
  const slow = await sched("kit.slow");
  const slow2 = await sched("kit.slow#2");
  // Legacy's `heartbeat-<agent>` routine is the agent's `<module>.<agent>-check-in` now: its pause carries there.
  const checkIn = await sched("kit.cron-check-in");
  const [rBrief, rSlow, rBeat] = [randomUUID(), randomUUID(), randomUUID()];
  await x.w.db.owner.tx(async (tx) => {
    await tx.query("insert into cutover_pc.routines (id, status) values ($1, 'active'), ($2, 'paused'), ($3, 'paused')", [rBrief, rSlow, rBeat]);
    await tx.query("insert into cutover_pc.routine_triggers (id, routine_id, kind, enabled, last_fired_at) values ($1, $2, 'schedule', true, $3)", [randomUUID(), rBrief, fired]);
  });
  write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: {}, routine_keys: { [rBrief]: "brief", [rSlow]: "slow", [rBeat]: "heartbeat-cron" } }));
  await x.run();
  expect((await x.w.q("select paused from core.schedules where id = $1", [slow]))[0].paused).toBe(true);
  expect((await x.w.q("select paused from core.schedules where id = $1", [slow2]))[0].paused).toBe(true);
  expect((await x.w.q("select paused from core.schedules where id = $1", [checkIn]))[0].paused).toBe(true);
  expect((await x.w.q("select paused from core.schedules where id = $1", [brief]))[0].paused).toBe(false);
  await x.w.core.pass();
  await until("the owed slot files", async () => (await x.w.q("select 1 from core.tasks where title = 'kit.brief'")).length === 1);
  // Two more scheduler passes (not the clock's backstop): a slot filed twice would show by the second.
  await x.w.core.pass();
  await x.w.core.pass();
  const keys = (await x.w.q("select key from core.inputs where key like $1 order by key", [`schedule:${brief}:%`])).map((r) => r.key);
  // The owed slot once, plus any slot the clock reached since (a run that crosses a half-hour boundary files that one live).
  const slots: string[] = [];
  for (let t = boundary; t <= Date.now(); t += half) slots.push(`schedule:${brief}:${new Date(t).toISOString()}`);
  expect(keys).toEqual(slots);
  expect((await x.w.q("select 1 from core.tasks where title like 'kit.slow%'")).length).toBe(0);
});

test("spend limits carry over", async () => {
  const x = await open();
  const day = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString().slice(0, 10);
  const row = (d: string, agent: string, kind: string, usd: number) => x.mini.insert(KERNEL, "spend_day", { day: d, agent, kind, n: 1, nano: usd * 1e9, billed: usd * 1e9, refused: 0 });
  row(day, "", "agent", 600);
  row(day, randomUUID(), "check", 300);
  row(old, "", "agent", 5000);
  const agent = await x.w.agent("worker");
  const task = await x.w.task(agent);
  await x.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'issue-open', $2)", [x.w.ws, task]);
  x.mini.insert(KERNEL, "spend_task", { subject: "issue-open", n: 3, nano: 19e9 });
  x.mini.insert(KERNEL, "spend_task", { subject: "issue-unknown", n: 1, nano: 1e9 });
  x.mini.insert(KERNEL, "spend_task", { subject: "chat-task:2026-01-01", n: 1, nano: 1e9 });
  const report = await x.run();
  const limits = { dayUsd: 5000, monthUsd: 1000 };
  const reserve = (key: string, usd: number) => x.w.core.store.tx((tx) => reserveKeyed(tx, x.w.ws, { key, component: "test", estimateUsd: usd }, limits));
  expect(await reserve("k150", 150)).toMatchObject({ kind: "refused", code: "spend_limit" });
  expect(await reserve("k50", 50)).toMatchObject({ fresh: true });
  expect((await x.w.q("select count(*)::int as n from core.spend_imported where task_id is null"))[0].n).toBe(1);
  expect((await x.w.q("select usd::float8 as usd from core.spend_imported where task_id is null"))[0].usd).toBe(900);
  expect((await x.w.q("select usd::float8 as usd from core.spend_imported where task_id = $1", [task]))[0].usd).toBe(19);
  expect(report.listed.map((l) => l.ref)).toContain("issue-unknown");
  // The ledger view counts the imported days, not the task rows, which sit inside their day.
  expect((await x.w.q("select sum(usd)::float8 as usd from core.ledger where day = $1", [day]))[0].usd).toBeGreaterThanOrEqual(900);
  // Running again changes nothing.
  await x.run();
  expect((await x.w.q("select count(*)::int as n from core.spend_imported"))[0].n).toBe(2);
});

test("retention prunes imported spend and keeps a task's total", async () => {
  const x = await open();
  const agent = await x.w.agent("worker");
  const task = await x.w.task(agent);
  const old = new Date(Date.now() - 70 * 86_400_000).toISOString().slice(0, 10);
  await x.w.q("insert into core.spend_imported (workspace_id, day, agent_id, task_id, usd) values ($1, $2, null, null, 5), ($1, $2, null, $3, 7)", [x.w.ws, old, task]);
  const sch = startScheduler(x.w.core.store, { engine: x.w.core.engine, now: () => new Date(), attests: () => false });
  await sch.retention();
  await sch.close();
  expect((await x.w.q("select 1 from core.spend_imported")).length).toBe(0);
  expect((await x.w.q("select usd::float8 as usd from core.task_spend_pruned where task_id = $1", [task]))[0].usd).toBe(7);
});

test("work.abandoned carries the dropped range", () => {
  const agent = AgentId.parse(randomUUID());
  const p: PendingState = {
    agent,
    task: TaskId.parse(randomUUID()),
    revision: 4n,
    acked: 1n,
    dueAt: new Date(0),
    liveRun: null,
    item: { id: "work:1", fromRev: 1n, toRev: 4n, originKey: "k" },
    seq: 1,
    fails: 1,
    failedRev: 4n,
  };
  const { effects } = pendingStep(p, { kind: "enqueue", due: new Date(0), now: new Date(1) });
  expect(effects).toContainEqual({ kind: "event", event: "work.abandoned", body: { item: "work:1", from_rev: 1, to_rev: 4 } });
});

test("a legacy list is carried as the one text its setting declares, and the reverse", async () => {
  const x = await open({
    modulesFacts: [moduleFacts("kit", { settings: { kit_text: { title: "Text", type: "string", default: "" }, kit_list: { title: "List", type: "array", default: [] } } })],
    modules: [{ name: "kit", enabled: true }],
    instance: "settings:\n  kit_text: [AGR, TRM, 'PT']\n  kit_list: 'a, b ,c'\n",
  });
  const report = await x.run();
  expect(await x.w.value("kit_text")).toBe("AGR,TRM,PT");
  expect(await x.w.value("kit_list")).toEqual(["a", "b", "c"]);
  expect(report.listed.map((l) => l.ref)).not.toContain("kit_text");
});

test("a routine's legacy state carries both ways, with the times the instance set", async () => {
  const x = await open({ instance: "overrides:\n  routines:\n    sweep:\n      schedules:\n        - { schedule: '0 6 * * *', timezone: UTC, label: daily }\n    odd:\n      schedules:\n        - { schedule: 'twice a fortnight' }\n    quiet:\n      schedules: []\n    zoned:\n      schedules:\n        - { schedule: '0 7 * * *', timezone: Mars/Olympus }\n" });
  const a = await x.w.agent("cron");
  const far = new Date("3000-01-01T00:00:00Z");
  const sched = async (key: string, cron: string, paused: boolean) =>
    (await x.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module, paused) values ($1, $2, $3, $4, 'Asia/Dubai', $5, $6, 'kit', $7) returning id", [x.w.ws, a, JSON.stringify({ title: key }), cron, far, key, paused]))[0].id as string;
  // The manifest ships the sweep paused and at the times legacy's instance had replaced; legacy ran both routines.
  const sweep = await sched("sweep", "0 9-19/2 * * 1-5", true);
  const odd = await sched("odd", "0 9 * * *", true);
  const quiet = await sched("quiet", "0 9 * * *", false);
  const zoned = await sched("zoned", "0 9 * * *", false);
  const [rSweep, rOdd, rQuiet, rZoned] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await x.w.db.owner.tx((tx) => tx.query("insert into cutover_pc.routines (id, status) values ($1, 'active'), ($2, 'active'), ($3, 'active'), ($4, 'active')", [rSweep, rOdd, rQuiet, rZoned]));
  write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: {}, routine_keys: { [rSweep]: "sweep", [rOdd]: "odd", [rQuiet]: "quiet", [rZoned]: "zoned" } }));
  const report = await x.run();
  expect(await x.w.q("select paused, cron, tz from core.schedules where id = $1", [sweep])).toEqual([{ paused: false, cron: "0 6 * * *", tz: "UTC" }]);
  // Times that can't be said are listed and leave the manifest's, and the routine still runs.
  expect(await x.w.q("select paused, cron, tz from core.schedules where id = $1", [odd])).toEqual([{ paused: false, cron: "0 9 * * *", tz: "Asia/Dubai" }]);
  // The instance removed the routine's timed runs: they stay paused. A zone the clock can't read leaves the times untouched.
  expect(await x.w.q("select paused, cron from core.schedules where id = $1", [quiet])).toEqual([{ paused: true, cron: "0 9 * * *" }]);
  expect(await x.w.q("select paused, cron, tz from core.schedules where id = $1", [zoned])).toEqual([{ paused: false, cron: "0 9 * * *", tz: "Asia/Dubai" }]);
  expect(report.listed.filter((l) => l.kind === "schedule").map((l) => l.ref).sort()).toEqual(["odd", "quiet", "zoned"]);
});

test("an agent the owner paused in legacy stays off", async () => {
  const x = await open();
  const held: AgentIdT = await x.w.agent("held");
  const free: AgentIdT = await x.w.agent("free");
  for (const [agent, holds] of [[held, ["manual"]], [free, []]] as const) {
    const pcId = randomUUID();
    await x.w.db.owner.pool.query("insert into cutover_pc.agents (id, name, status, lifecycle_holds) values ($1, 'a', 'paused', $2)", [pcId, JSON.stringify(holds)]);
    await x.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'agent', $2, $3)", [x.w.ws, pcId, agent]);
  }
  await x.run();
  expect((await x.w.q("select key, enabled from core.agents where id = any($1) order by key", [[held, free]])).map((r) => [r.key, r.enabled])).toEqual([["free", true], ["held", false]]);
});

test("a My apps host that isn't a DNS name is refused and listed, never saved", async () => {
  const x = await open({ instance: "settings:\n  edge:\n    my_apps: { host: Not_A_Host }\n" });
  const report = await x.run();
  expect(await x.w.value("my_apps")).toBeNull();
  expect(report.listed.find((l) => l.ref === "my_apps")?.why).toContain("my_apps must be");
});

test("a My apps host with a null audience (legacy's password mode) is carried without one", async () => {
  const x = await open({ instance: "settings:\n  edge:\n    my_apps: { host: apps.example.test, aud: null }\n" });
  await x.run();
  expect(await x.w.value("my_apps")).toEqual({ host: "apps.example.test" });
});

test("legacy's CI runners carry: the per-org count the cutover verb passes, the runner group and the fleet org as instance settings", async () => {
  const x = await open({
    modulesFacts: [
      moduleFacts("ci", { settings: { ci_runners: { title: "Runners", default: "" }, ci_org_runner_group: { title: "Group", default: "" }, ci_runner_repos: { title: "Repos", default: "Aiden-HQ/AidenHQ" } } }),
      moduleFacts("github", { settings: { github_fleet_org: { title: "Fleet org", default: "" } } }),
    ],
    modules: [{ name: "ci", enabled: true }, { name: "github", enabled: true }],
    instance: "settings:\n  ci_org_runner_group: ex44\n  github_fleet_org: aidenhq-alpha\n",
  });
  await x.run({ ciRunners: "aidenhq-alpha:4 Aiden-HQ:1" });
  expect(await x.w.value("ci_runners")).toBe("aidenhq-alpha:4 Aiden-HQ:1");
  expect(await x.w.value("ci_org_runner_group")).toBe("ex44");
  expect(await x.w.value("github_fleet_org")).toBe("aidenhq-alpha");
  // The same count again is no change.
  const revs = (await x.w.q("select 1 from core.revisions")).length;
  await x.run({ ciRunners: "aidenhq-alpha:4 Aiden-HQ:1" });
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(revs);
});

test("runner counts with no ci_runners setting in the new core are listed, never dropped quietly", async () => {
  const x = await open({ modules: [] });
  const report = await x.run({ ciRunners: "aidenhq-alpha:2" });
  expect(report.listed).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "setting", ref: "ci_runners", why: expect.stringContaining("aidenhq-alpha:2") })]));
});

test("the timezone and auto-update legacy ran carry as settings", async () => {
  const x = await open({ instance: "settings:\n  timezone: Asia/Dubai\n  auto_update: \"no\"\n" });
  await x.run();
  expect(await x.w.value("timezone")).toBe("Asia/Dubai");
  // Legacy read anything but "off" as on.
  expect(await x.w.value("auto_update")).toBe("on");
});

test("the model provider and picks legacy's model step chose carry once its sign-in is there; a provider not connected is listed", async () => {
  const x = await open();
  write(join(x.root, "data/kernel/provider.json"), JSON.stringify({ provider: "chatgpt", picks: { chatgpt: { default: { model: "m-1", effort: "high" } } }, privacy_ack: "x", ready: "y" }));
  const report = await importLegacy(x.w.core.store, x.w.db.owner, { root: x.root, pcSchema: "cutover_pc", warehouseUrl: x.w.db.url }, "tail", { now: () => new Date(), settings: x.w.s, only: ["models"] });
  expect(await x.w.value("model_picks")).toEqual({ chatgpt: { default: { model: "m-1", effort: "high" } } });
  expect(report.listed).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "setting", ref: "model_provider" })]));
});

test("the instance repo, the product repo and the agents org carry from legacy's .env and instance.yaml, and the kernel's computers read them as settings", async () => {
  const x = await open({ env: "AIDENHQ_INSTANCE_REPO=acme-agents/instance\nAIDENHQ_PRODUCT_REPO=acme/product\n", modulesFacts: [moduleFacts("github", { settings: { github_fleet_org: { title: "Fleet org", default: "" }, github_product_repo: { title: "Product repo" } } })], instance: "settings:\n  github_fleet_org: acme-agents\n" });
  const report = await x.run();
  expect(await x.w.value("instance_repo")).toBe("acme-agents/instance");
  expect(await x.w.value("github_product_repo")).toBe("acme/product");
  const get = (k: string) => x.w.core.view.get(x.w.ws, k);
  await until("the view holds the carried repos", async () => get("instance_repo") === "acme-agents/instance" && get("github_product_repo") === "acme/product" && get("github_fleet_org") === "acme-agents");
  // What runKernel hands the computers: the pin, the push scope and the module proposals all call the same `instanceRepo`.
  const dir = mkdtempSync(join(tmpdir(), "cutover-repos-"));
  const sb = computersOpts({ AIDENHQ_COMPUTER_IMAGE: "img", AIDENHQ_LAUNCHER_URL: "http://127.0.0.1:1", AIDENHQ_LAUNCHER_BOX_URL: "http://10.231.10.1:8200", AIDENHQ_LAUNCHER_KEY_FILE: join(dir, "key") }, { vault: fileVault(join(dir, "vault")), models: { catalog: () => "cold" } as never, dataDir: dir, ...repoSettings(get) });
  expect(sb?.publish?.instanceRepo()).toBe("acme-agents/instance");
  expect(sb?.publish?.productRepo()).toBe("acme/product");
  expect(sb?.scope.agentsOrgs()).toEqual(["acme-agents", "local"]);
  expect([sb?.scope.listed("acme-agents/instance"), sb?.scope.listed("acme-agents/app")]).toEqual([false, true]);
  expect(report.listed.filter((l) => ["instance_repo", "github_product_repo", "github_fleet_org"].includes(l.ref))).toEqual([]);
});

test("instance.yaml's product_repo wins over .env's, and a repo name the setting refuses is listed, not carried", async () => {
  const x = await open({ env: "AIDENHQ_INSTANCE_REPO=not a repo\nAIDENHQ_PRODUCT_REPO=acme/env\n", modulesFacts: [moduleFacts("github", { settings: { github_product_repo: { title: "Product repo" } } })], instance: "settings:\n  product_repo: acme/product\n" });
  const report = await x.run();
  expect(await x.w.value("github_product_repo")).toBe("acme/product");
  expect(await x.w.value("instance_repo")).toBe("local/aidenhq-instance");
  expect(report.listed.map((l) => `${l.kind}:${l.ref}`)).toContain("setting:instance_repo");
});

test("a legacy product fork and a module fork are listed as dropped, never carried", async () => {
  const x = await open({
    instance: "product: " + "a".repeat(40) + "\nproduct_fork: { source: github, repo: acme-bot/AidenHQ, sha: " + "c".repeat(40) + ", upstream_pr: https://github.com/Aiden-HQ/AidenHQ/pull/412 }\nmodules:\n  - slack\n  - { id: meetings, fork: { source: github, repo: acme-bot/AidenHQ, sha: " + "d".repeat(40) + " }, upstream_pr: https://github.com/Aiden-HQ/AidenHQ/pull/413 }\nsettings: {}\n",
  });
  const report = await x.run();
  const forks = report.listed.filter((l) => l.kind === "fork");
  expect(forks.map((l) => l.ref).sort()).toEqual(["meetings", "product"]);
  expect(forks.find((l) => l.ref === "product")?.why).toContain(`at ${"c".repeat(12)} (upstream https://github.com/Aiden-HQ/AidenHQ/pull/412)`);
  expect(forks.find((l) => l.ref === "meetings")?.why).toContain(`at ${"d".repeat(12)} (upstream https://github.com/Aiden-HQ/AidenHQ/pull/413)`);
  expect(forks.every((l) => l.why.includes("forks are dropped"))).toBe(true);
});

test("a fresh install holds instance_repo at legacy setup's default, written once as the setting's own default", async () => {
  const x = await open();
  expect(await x.w.value("instance_repo")).toBe("local/aidenhq-instance");
  expect(await x.w.rev("setting:instance_repo")).toBe(0);
});

test("legacy's two Intake routines carry as one, paused only if both were; a retired one is listed with its reason", async () => {
  const x = await open();
  const a = await x.w.agent("inbox-agent");
  const far = new Date("3000-01-01T00:00:00Z");
  const work = (await x.w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, '{\"title\":\"w\"}', '0 * * * *', 'UTC', $3, 'intake.intake-work', 'intake') returning id", [x.w.ws, a, far]))[0].id as string;
  const [day0, judgment, routing] = [randomUUID(), randomUUID(), randomUUID()];
  const run = async (day0Status: string) => {
    await x.w.db.owner.tx(async (tx) => {
      await tx.query("delete from cutover_pc.routines");
      await tx.query("insert into cutover_pc.routines (id, status) values ($1, $2), ($3, 'paused'), ($4, 'active')", [day0, day0Status, judgment, routing]);
    });
    write(join(x.root, "config/grants/grants.json"), JSON.stringify({ agents: {}, routine_keys: { [day0]: "inbox-day0", [judgment]: "intake-judgment", [routing]: "routing-review" } }));
    return x.run();
  };
  // One running: the routine runs.
  const report = await run("active");
  expect((await x.w.q("select paused from core.schedules where id = $1", [work]))[0].paused).toBe(false);
  expect(report.listed).toContainEqual({ kind: "schedule", ref: "routing-review", why: "retired: dropped deliberately in the core rebuild" });
  // Both paused: it stays paused.
  await run("paused");
  expect((await x.w.q("select paused from core.schedules where id = $1", [work]))[0].paused).toBe(true);
});

test("legacy's per-channel approval setting carries into the one every channel obeys, never widening it", async () => {
  const x = await open({ instance: "settings:\n  whatsapp_decide: standard\n" });
  const report = await x.run();
  expect(await x.w.value("push_decide")).toBe("standard");
  expect(report.listed.map((l) => l.ref)).toContain("whatsapp_decide");
});

// The organisation legacy's board had chosen: its meta row becomes the `organisation` setting, and the switch writes the
// catalogue's shared clients into the vault (the credentials step then carries the owner's own pastes over them).
const BOARD = "data/board/board.sqlite";
async function tail(organisation: string | undefined) {
  const vault = fakeVault();
  org.vault = vault;
  const world = await freshOrg();
  mini = buildLegacyMini({ stores: [KERNEL, BOARD] });
  if (organisation) mini.insert(BOARD, "meta", { key: "organisation", value: organisation });
  mini.insert(BOARD, "meta", { key: "organisation_client:glean", value: "acme" });
  const root = mini.root;
  const run = () => importLegacy(world.core.store, world.db.owner, { root, pcSchema: "cutover_pc", warehouseUrl: world.db.url }, "tail", { now: () => new Date(), settings: world.s, only: ["organisation"] });
  return { w: world, vault, run };
}

test("the cutover keeps the legacy organisation selected and its shared clients bound", async () => {
  const x = await tail("acme");
  const report = await x.run();
  expect(await x.w.value("organisation")).toBe("acme");
  expect(x.vault.values).toEqual({ glean_client_id: "acme-glean", jira_client_id: "acme-jira" });
  expect(report.counts.organisation).toMatchObject({ legacy: 1, imported: 1 });
  expect(await x.w.q("select via from core.revisions order by seq")).toEqual([{ via: "import" }]);
  // A second run changes nothing, and the owner's own values were kept aside for a return to own apps.
  await x.run();
  expect((await x.w.q("select 1 from core.revisions")).length).toBe(1);
  const [cur] = await x.w.s.read(x.w.ws, [{ kind: "setting", key: "organisation" }]);
  expect(await x.w.s.ownerSave(x.w.ws, x.w.ownerId, [{ subject: { kind: "setting", key: "organisation" }, value: "", base: cur?.rev ?? 0 }], "board")).not.toHaveProperty("kind");
  expect(x.vault.values).toEqual(OWN);
});

test("an organisation the new catalogue lacks is listed, not carried", async () => {
  const x = await tail("gone");
  const report = await x.run();
  expect(await x.w.value("organisation")).toBe("");
  expect(x.vault.values).toEqual(OWN);
  expect(report.counts.organisation).toMatchObject({ legacy: 1, imported: 0 });
  expect(report.listed.filter((l) => l.kind !== "skipped")).toEqual([expect.objectContaining({ kind: "setting", ref: "organisation" })]);
  expect(report.listed).toContainEqual({ kind: "skipped", ref: "tail.organisation: refused", why: "1 legacy row not carried" });
});

test("a legacy board that chose no organisation carries none", async () => {
  const x = await tail(undefined);
  expect(Object.values((await x.run()).counts.organisation ?? {})).toEqual([0, 0, {}]);
  expect(await x.w.value("organisation")).toBe("");
});
