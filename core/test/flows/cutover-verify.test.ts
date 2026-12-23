import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { connectionDir } from "../../src/modhost/index.ts";
import { importLegacy, NO_CONSUMER, pgDumpSchema, verifyImport, writeVerifyReport, type ModuleImports } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { append } from "../../src/events/index.ts";
import { comment } from "../../src/work/index.ts";
import { dropImportedTemplate, importedWorld, INTAKE, KERNEL, VAPID_PAIR, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

const verify = (i: Imported) => verifyImport(i.owner, i.src, { vault: i.vault });
// Runs the tail's module step again with Intake's import answering `value` (a fix to one importer is re-run this way).
const rerunModules = (i: Imported, value: unknown) => {
  const modules: ModuleImports = { ...i.deps.modules, invoke: async () => ({ ok: true, value }) };
  return importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), modules, only: ["modules"] });
};
// The one check a mutation breaks (and any other that sees the same fact): it fails, nothing else does, and its detail names the row.
// Only a check that stops the move fails the report.
const STOPS = ["permissions", "approvals", "repeats", "sequence"];
async function breaks(i: Imported, name: string, row: string, also: string[] = []) {
  const report = await verify(i);
  expect(report.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([...also, name]);
  expect(report.checks.find((c) => c.name === name)?.detail).toContain(row);
  expect(report.ok).toBe(![...also, name].some((n) => STOPS.includes(n)));
}

describe("import verification", () => {
  test("a clean import passes, and its report replaces the last one", async () => {
    open = await importedWorld();
    const report = await verify(open);
    expect(report.checks.map((c) => [c.name, c.ok])).toEqual(["permissions", "approvals", "repeats", "sequence", "counts", "references", "devices", "history", "obligations", "offsets", "warehouse", "credentials", "apps", "runs", "profile", "census"].map((n) => [n, true]));
    await writeVerifyReport(open.owner, report);
    await writeVerifyReport(open.owner, report);
    expect(await open.q("select ref, why from cutover.report where kind = 'verify' order by ref")).toHaveLength(16);
  });

  test("an orphan comment fails references", async () => {
    open = await importedWorld();
    await open.q("delete from core.comments");
    await breaks(open, "references", open.pc.comment);
  });

  test("a widened grant fails permissions", async () => {
    open = await importedWorld();
    await open.q("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, id, 'chat', 'delete' from core.agents where key = 'engineer'");
    await breaks(open, "permissions", "grant engineer chat.delete");
  });

  test("a TOTP row that does not decrypt fails permissions", async () => {
    open = await importedWorld();
    await open.q(`update auth.two_factor set secret = 'not-a-ciphertext'`);
    await breaks(open, "permissions", "does not decrypt");
  });

  test("an imported session row fails permissions", async () => {
    open = await importedWorld();
    await open.q(`insert into auth.session ("expiresAt", token, "updatedAt", "userId") select now() + interval '1 day', 't', now(), id from core.users`);
    await breaks(open, "permissions", "sessions are not carried");
  });

  test("an expired credential that holds only a refresh token cannot be refreshed", async () => {
    open = await importedWorld();
    open.vault.put(`${connectionDir(open.w.ws, "chat")}/me.json`, JSON.stringify({ access_token: "tok", refresh_token: "r", expires_at: 1 }));
    await breaks(open, "credentials", "expired and cannot be refreshed");
  });

  test("a changed password stops the move; a lost Web Push subscription and a lost pairing are recorded", async () => {
    open = await importedWorld();
    await open.q(`update auth.account set password = 'changed'`);
    await open.q("delete from core.push_subscriptions");
    await open.q("delete from core.connection_owners");
    const { ok, checks } = await verify(open);
    const detail = (name: string) => checks.find((c) => c.name === name)?.detail ?? "";
    expect(ok).toBe(false);
    expect(detail("permissions")).toContain("differs from legacy");
    for (const part of ["web push d1: no subscription", "channel pairing USLACK"]) expect(detail("devices")).toContain(part);
  });

  test("a lost task mapping fails references", async () => {
    open = await importedWorld();
    await open.q("delete from cutover.idmap where kind = 'task'");
    await breaks(open, "references", `task ${open.pc.issue}: not imported`);
  });

  test("Web Push keys that differ from legacy are recorded", async () => {
    open = await importedWorld();
    await open.q("update core.push_subscriptions set p256dh = 'other'");
    await breaks(open, "devices", "web push d1: its keys differ");
  });

  test("a held original routed for delivery stops the move", async () => {
    open = await importedWorld();
    open.mini.exec(KERNEL.replace("kernel/kernel", "kernel/events"), "update events set held = 1 where seq = 11");
    await breaks(open, "repeats", "event 11: a held original routed for delivery");
  });

  test("a carried warehouse table that vanished fails the warehouse check", async () => {
    open = await importedWorld();
    await open.owner.pool.query("drop table src_tst.item");
    await breaks(open, "warehouse", "src_tst.item");
  });

  test("a reader ahead of its checkpoint is recorded; one behind it stops the move", async () => {
    open = await importedWorld();
    await open.q("update core.subscriptions set position = 3 where owner_kind = 'module'");
    await breaks(open, "offsets", "translates to 2");
    await open.q("update core.subscriptions set position = 1 where owner_kind = 'module'");
    await breaks(open, "repeats", "translates to 2");
  });

  test("a reader with no carried position fails offsets, unless the import listed it as having no consumer", async () => {
    open = await importedWorld();
    const [r] = await open.q("select legacy_id from cutover.idmap where kind = 'reader' limit 1");
    await open.q("delete from cutover.idmap where kind = 'reader' and legacy_id = $1", [r.legacy_id]);
    await breaks(open, "offsets", `reader ${r.legacy_id}: no subscription carries it`);
    await open.q("insert into cutover.report (workspace_id, stage, kind, ref, why) select id, 'tail', 'reader', $1, $2 from core.workspaces", [r.legacy_id, NO_CONSUMER]);
    expect((await verify(open)).checks.find((c) => c.name === "offsets")?.ok).toBe(true);
  });

  test("a held line the import commented is not an event that acts", async () => {
    open = await importedWorld();
    const { w } = open;
    const [task] = await w.q("select id from core.tasks limit 1");
    await w.tx((x) => comment(x, task.id, { body: "held", by: { kind: "system" }, effect: { key: "import:summon-line:1:x", item: "import:summon-line:1" }, hold: true }));
    expect((await verify(open)).checks.find((c) => c.name === "history")).toEqual({ name: "history", ok: true, stop: false, detail: "ok" });
  });

  test("an undisposed wake fails obligations", async () => {
    open = await importedWorld();
    open.mini.insert(KERNEL, "wakes", { key: "w2", task: open.pc.issue, agent: open.pc.eng, cause: "late", at: Date.now(), state: "open" });
    await breaks(open, "obligations", "wake w2: no obligation");
  });

  test("an Intake offered item with no obligation fails obligations", async () => {
    open = await importedWorld();
    await open.q("delete from cutover.obligations where store = $1", [INTAKE]);
    await breaks(open, "obligations", `${INTAKE} pending.offered: legacy has 1, obligations 0`);
  });

  test("a cursor above the head fails offsets", async () => {
    open = await importedWorld();
    await open.q("update core.subscriptions set position = 99 where owner_kind = 'module'");
    await breaks(open, "offsets", "past the head");
  });

  test("a source row past the shared sequence stops the move, in a table copied from legacy without workspace_id too", async () => {
    open = await importedWorld();
    await open.owner.pool.query("create table src_tst.copied (id text primary key, seq bigint not null)");
    await open.owner.pool.query("insert into src_tst.copied values ('c1', (select last_value + 100 from src_meta.seq))");
    await breaks(open, "sequence", "src_tst.copied: seq");
  });

  test("an imported event without a route fails offsets", async () => {
    open = await importedWorld();
    await open.q("delete from core.event_routes where position = 2");
    // History sees the same event with no route: nothing accounts for it.
    await breaks(open, "offsets", "event 2: imported without a route", ["history"]);
  });

  test("a warehouse row deleted in legacy but still present fails the warehouse check", async () => {
    open = await importedWorld();
    await open.legacy.store.pool.query("delete from src_tst.item where id = 'i1'");
    await breaks(open, "warehouse", "src_tst.item");
  });

  test("a missing credential fails credentials", async () => {
    open = await importedWorld();
    open.vault.all.delete(`${connectionDir(open.w.ws, "chat")}/me.json`);
    await breaks(open, "credentials", "chat/me: no credential in the vault");
  });

  test("an expired credential with no refresh token fails credentials", async () => {
    open = await importedWorld();
    open.vault.put(`${connectionDir(open.w.ws, "chat")}/me.json`, JSON.stringify({ access_token: "tok", expires_at: 1 }));
    await breaks(open, "credentials", "expired and cannot be refreshed");
  });

  test("a drop reason off the allow-list fails counts", async () => {
    open = await importedWorld();
    await open.q(`update cutover.runs set counts = jsonb_set(counts, '{events}', '{"legacy": 1, "imported": 0, "dropped": {"because": 1}}') where stage = 'tail'`);
    await breaks(open, "counts", `drop reason "because"`);
  });

  test("an importer that accounts for fewer legacy rows than it read fails counts, naming its kind", async () => {
    open = await importedWorld();
    await rerunModules(open, { counts: { pending: { read: 3, carried: 1, skipped: { "refs not readable": 1 } } } });
    await breaks(open, "counts", "tail.modules intake.pending: read 3 legacy rows and accounted for 2 (carried 1, skipped 1): 1 lost");
  });

  test("a step outside the row-for-row ones that loses rows fails counts", async () => {
    open = await importedWorld();
    await open.q(`update cutover.runs set counts = jsonb_set(counts, '{settings}', '{"legacy": 5, "imported": 3, "dropped": {"refused": 1}}') where stage = 'final'`);
    await breaks(open, "counts", "final.settings: read 5 legacy rows and accounted for 4");
  });

  test("an import step that never ran fails counts", async () => {
    open = await importedWorld();
    await open.q(`update cutover.runs set counts = counts - 'grants' where stage = 'final'`);
    await breaks(open, "counts", "final.grants: never completed");
  });

  test("an explicit skip passes, and the report lists it with how many rows it left out", async () => {
    open = await importedWorld();
    const report = await rerunModules(open, { counts: { pending: { read: 3, carried: 1, skipped: { "refs not readable": 2 } } } });
    expect(report.listed).toContainEqual({ kind: "skipped", ref: "tail.modules: intake.pending: refs not readable", why: "2 legacy rows not carried" });
    expect((await verify(open)).checks.find((c) => c.name === "counts")).toEqual({ name: "counts", ok: true, stop: false, detail: "ok" });
  });

  test("a legacy table of a source a module serves, with rows no importer reads, fails counts; a scope, an unserved source or an empty one is listed", async () => {
    open = await importedWorld();
    // `src_mail` is Intake's source in the new core; `src_old` is no module's.
    await open.legacy.store.pool.query(`create schema src_mail; create table src_mail.verdict (id text primary key); insert into src_mail.verdict values ('a'), ('b');
      create table src_mail.scope (scope text primary key); insert into src_mail.scope values ('inbox');
      create table src_mail.empty (id text primary key);
      create schema src_old; create table src_old.thing (id text primary key); insert into src_old.thing values ('x')`);
    const report = await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), dumpSchema: pgDumpSchema, modules: open.deps.modules, only: ["warehouse"] });
    const why = Object.fromEntries(report.listed.filter((l) => l.kind === "warehouse_table").map((l) => [l.ref, l.why]));
    expect(why["src_mail.verdict"]).toBe("2 rows: module intake serves src_mail and declares no legacy_import for this table: its rows are not carried");
    expect(why["src_mail.scope"]).toStartWith("1 row: the legacy source writer's sync position");
    expect(why["src_old.thing"]).toBe("1 row: no table of that name in the new core");
    expect(why["src_mail.empty"]).toStartWith("0 rows:");
    await breaks(open, "counts", "tail.warehouse src_mail.verdict: read 2 legacy rows and accounted for 0 (carried 0, skipped 0): 2 lost");
    expect((await verify(open)).checks.find((c) => c.name === "counts")?.detail).not.toContain("src_old.thing");
  });

  test("an event that is neither routed, a notice nor a self-task's fails history", async () => {
    open = await importedWorld();
    const { w } = open;
    await w.tx((x) => append(x.tx, x.ws, { source: "attesting", sourceId: "stray", kind: "message", actor: { kind: "system" }, body: {} }));
    await breaks(open, "history", "not an imported event");
  });

  test("the Board's Today refresh in the held kernel is no history of its own", async () => {
    open = await importedWorld();
    await open.w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: "board.today:1:1", kind: "board.today", actor: { kind: "system" }, body: {} }));
    expect((await verify(open)).checks.find((c) => c.name === "history")).toEqual({ name: "history", ok: true, stop: false, detail: "ok" });
    // A module's own event of that kind is no Board refresh.
    await open.w.tx((x) => append(x.tx, x.ws, { source: "attesting", sourceId: "today", kind: "board.today", actor: { kind: "system" }, body: {} }));
    await breaks(open, "history", "(board.today): not an imported event");
  });

  test("legacy's VAPID pair is carried, and another pair fails credentials", async () => {
    open = await importedWorld();
    expect(JSON.parse(open.vault.get("vapid.json") ?? "{}")).toEqual({ ...VAPID_PAIR, subject: "mailto:owner@example.test" });
    open.vault.put("vapid.json", JSON.stringify({ ...VAPID_PAIR, publicKey: "BOther", subject: "mailto:owner@example.test" }));
    await breaks(open, "credentials", "VAPID key pair is not legacy's");
  });

  test("a missing VAPID key fails credentials", async () => {
    open = await importedWorld();
    open.vault.all.delete("vapid.json");
    await breaks(open, "credentials", "no vapid.json in the vault");
  });

  test("a finished run that was not imported fails runs", async () => {
    open = await importedWorld();
    await open.q("delete from core.model_outputs where work_item = 'import-run-j-recent'");
    await open.q("delete from core.attempts where id = 'import-run-j-recent'");
    await breaks(open, "runs", "run j-recent: not imported");
  });
});

