import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { importLegacy, postReport, STEPS, verifyImport, writeVerifyReport } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { dropImportedTemplate, importedWorld, type Imported } from "../cutover-world.ts";

// The post names at most MAX_NAMED rows per section; every other row is on one Board task assigned to the owner, and the
// cut line names that task's page. A retry of the finish reuses both the task and the notice.

setDefaultTimeout(60_000);

const TITLE = "Move to the new core: what wasn't carried";
const BOARD = "https://board.test";
let open: Imported | undefined;
const savedOrigin = process.env.AIDENHQ_BOARD_ORIGIN;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
  if (savedOrigin === undefined) delete process.env.AIDENHQ_BOARD_ORIGIN;
  else process.env.AIDENHQ_BOARD_ORIGIN = savedOrigin;
});

/** 13 grants and 12 apps the post cannot name, and one verification finding that is not the owner's list. */
async function seed(i: Imported) {
  for (let n = 1; n <= 13; n++) await i.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'grant', $2, $3, 'tail') on conflict do nothing", [i.w.ws, `grant-${n}`, `beyond the manifest (${n})`]);
  for (let n = 1; n <= 12; n++) await i.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'app', $2, $3, 'tail') on conflict do nothing", [i.w.ws, `app-${n}`, `no home for it (${n})`]);
  await i.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'verify', 'check-name', 'ok: checked', 'tail') on conflict do nothing", [i.w.ws]);
}

const reportTasks = (i: Imported) => i.q("select id, number, title, body, assignee_user_id, status from core.tasks where workspace_id = $1 and title = $2", [i.w.ws, TITLE]);

describe("the import report's task", () => {
  test("one owner task holds every listed row, and the post's cut line names its page; a retry files neither twice", async () => {
    open = await importedWorld();
    process.env.AIDENHQ_BOARD_ORIGIN = BOARD;
    await seed(open);
    const [owner] = await open.q("select id from core.users where workspace_id = $1 and role = 'owner'", [open.w.ws]);
    expect(owner?.id).toBeString();
    const listed = await open.q("select count(*)::int as n from cutover.report where workspace_id = $1 and kind <> 'verify' and kind <> 'archive'", [open.w.ws]);
    const n = Number(listed[0]?.n);

    const text = await postReport(open.owner);

    const tasks = await reportTasks(open);
    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    expect(task).toMatchObject({ title: TITLE, assignee_user_id: owner?.id, status: "open" });
    const body = String(task?.body);
    expect(body).toContain("## app");
    expect(body).toContain("## grant");
    for (let k = 1; k <= 13; k++) expect(body).toContain(`grant-${k}: beyond the manifest (${k})`);
    for (let k = 1; k <= 12; k++) expect(body).toContain(`app-${k}: no home for it (${k})`);
    expect(body).not.toContain("check-name");
    expect(body.indexOf("## app")).toBeLessThan(body.indexOf("## grant"));

    const link = `${BOARD}/#/t/T-${task?.number}`;
    expect(text).toContain(`Every item, one by one: ${link}`);
    const [told] = await open.q("select body from events.log where source = 'import' and source_id = 'report'");
    expect((told?.body as { text?: string })?.text).toContain(`Every item, one by one: ${link}`);
    expect(n).toBeGreaterThan(10);

    await postReport(open.owner);
    expect(await reportTasks(open)).toHaveLength(1);
    expect(await open.q("select count(*)::int as n from events.log where source = 'import' and source_id = 'report'")).toEqual([{ n: 1 }]);
  });

  test("every step that may fail does, and the move still passes: each is listed, and Aiden gets one task to finish them", async () => {
    open = await importedWorld();
    const optional = STEPS.filter((s) => !s.must && s.stage !== "pre");
    const runs = optional.map((s) => s.run);
    for (const s of optional) s.run = async () => Promise.reject(new Error(`${s.name} broke`));
    try {
      for (const stage of ["final", "tail"] as const)
        await importLegacy(open.w.core.store, open.owner, open.src, stage, { ...open.deps, now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), only: optional.filter((s) => s.stage === stage).map((s) => s.name) });
    } finally {
      optional.forEach((s, i) => (s.run = runs[i]!));
    }
    const left = await open.q("select ref, why from cutover.report where kind = 'left_behind' order by ref");
    expect(left.map((r) => r.ref)).toEqual(optional.map((s) => `${s.stage}.${s.name}`).sort());
    // Rows that never came: a check finds them missing, and does not stop the move either.
    await open.q("delete from core.comments");
    const report = await verifyImport(open.owner, open.src, { vault: open.vault });
    expect(report.checks.filter((c) => c.stop && !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    await writeVerifyReport(open.owner, report);
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toContain("references");

    const [chief] = await open.q("select id from core.agents where key = 'chief-of-staff' and enabled");
    expect(chief).toBeDefined();
    const deps = { engine: open.w.core.engine, now: () => new Date(), attests: () => false };
    await postReport(open.owner, deps);
    await postReport(open.owner, deps);
    const tasks = await open.q("select assignee_agent_id, body from core.tasks where title = 'Finish what the move to the new core left behind'");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.assignee_agent_id).toBe(chief?.id);
    expect(String(tasks[0]?.body)).toContain("tail.modules: modules broke");
    // The owner's own list has them too, so an install with no chief of staff is still told.
    const owners = String((await reportTasks(open))[0]?.body);
    for (const body of [String(tasks[0]?.body), owners]) for (const name of failed) expect(body).toContain(`${name}: failed:`);
  });

  test("report values render literally, even HTML-like text and a code fence", async () => {
    open = await importedWorld();
    await open.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'grant', 'grant-<draft>', 'kept <b>bold</b> and a fence', 'tail')", [open.w.ws]);
    await open.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'app', 'app-fence', 'text with ``` inside', 'tail')", [open.w.ws]);
    await postReport(open.owner);
    const [task] = await reportTasks(open);
    const body = String(task?.body);
    const grant = body.slice(body.indexOf("## grant"), body.indexOf("## pairing"));
    expect(grant).toStartWith("## grant\n\n```\n");
    expect(grant).toEndWith("grant-<draft>: kept <b>bold</b> and a fence\n```\n\n");
    expect(body).toContain("## app\n\n````\napp-fence: text with ``` inside\n````");
  });

  test("a single row cut at MAX_LINE points at the task holding it whole", async () => {
    open = await importedWorld();
    process.env.AIDENHQ_BOARD_ORIGIN = BOARD;
    const why = `beyond the manifest: ${"x".repeat(300)}`;
    await open.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'grant', 'grant-long', $2, 'tail')", [open.w.ws, why]);
    const text = await postReport(open.owner);
    const [task] = await reportTasks(open);
    const link = `${BOARD}/#/t/T-${task?.number}`;
    expect(String(task?.body)).toContain(why);
    expect(text).toContain(`Every item, one by one: ${link}`);
  });

  test("the post groups by kind in plain words, naming what needs the owner first", async () => {
    open = await importedWorld();
    process.env.AIDENHQ_BOARD_ORIGIN = BOARD;
    const add = (kind: string, ref: string, why: string) => open!.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, $2, $3, $4, 'tail')", [open!.w.ws, kind, ref, why]);
    await add("connection", "slack/main", "its sign-in expired in legacy: connect it again");
    await add("secret", "grafana/token", "not carried: the vault holds none; paste it again");
    await add("setting", "organisation", "github: not in the catalogue; choose it again in Settings → Connections");
    for (let k = 1; k <= 3; k++) await add("agent", `old-${k}`, "retired");
    for (let k = 1; k <= 40; k++) await add("run", `run-${k}`, "not carried");
    await add("agent", "x-1", "retired");
    await add("mystery_kind", "m", "odd");
    const text = await postReport(open.owner);
    expect(text).not.toContain("were not carried as they were");
    const [a] = await open.q("select count(*)::int as n from cutover.report where workspace_id = $1 and kind in ('connection', 'secret', 'scope', 'setting')", [open.w.ws]);
    const needs = text.indexOf(`Needs you (${a?.n})`);
    expect(needs).toBeGreaterThanOrEqual(0);
    expect(text).toContain("- connection slack/main: its sign-in expired in legacy: connect it again");
    expect(text).toContain("- secret grafana/token:");
    expect(text).toContain("- setting organisation:");
    const rest = text.indexOf("Changed from how legacy had it");
    expect(rest).toBeGreaterThan(needs);
    expect(text).toContain("retired agents, kept disabled");
    expect(text).toContain("- 40 runs left out because their task or agent was not imported");
    expect(text).toContain("- 1 mystery_kind item");
    expect(text.indexOf("retired agents, kept disabled")).toBeLessThan(text.indexOf("- 40 runs"));
    // The needs-you lines are named, the changed-by-kind lines are counts only.
    expect(text).not.toContain("run-1:");
  });

  test("with no board origin the cut line points at the Board", async () => {
    open = await importedWorld();
    delete process.env.AIDENHQ_BOARD_ORIGIN;
    await seed(open);
    const listed = await open.q("select count(*)::int as n from cutover.report where workspace_id = $1 and kind <> 'verify' and kind <> 'archive'", [open.w.ws]);
    const n = Number(listed[0]?.n);
    const text = await postReport(open.owner);
    expect(text).toContain("Every item, one by one on the Board");
    expect(await reportTasks(open)).toHaveLength(1);
  });

  test("a workspace with no owner files no task and keeps the report's own wording", async () => {
    open = await importedWorld();
    await seed(open);
    // A bare test workspace: nobody holds the owner role, so there is no one to assign the list to.
    await open.q("update core.users set role = 'member' where workspace_id = $1 and role = 'owner'", [open.w.ws]);
    const listed = await open.q("select count(*)::int as n from cutover.report where workspace_id = $1 and kind <> 'verify' and kind <> 'archive'", [open.w.ws]);
    const n = Number(listed[0]?.n);
    const text = await postReport(open.owner);
    expect(text).toContain("Every item, one by one in the import report.");
    expect(await reportTasks(open)).toEqual([]);
  });

  test("the whole post stays inside one owner notice however many long rows there are, and still files the task", async () => {
    open = await importedWorld();
    process.env.AIDENHQ_BOARD_ORIGIN = BOARD;
    const add = (kind: string, ref: string, why: string) => open!.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, $2, $3, $4, 'tail')", [open!.w.ws, kind, ref, why]);
    for (let k = 1; k <= 14; k++) await add("connection", `conn-${k}`, `connect it again: ${"y".repeat(300)}`);
    for (let k = 1; k <= 12; k++) await add("archive", `archive-${k}`, `kept: ${"z".repeat(300)}`);
    const text = await postReport(open.owner);
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toContain("Every item, one by one:");
    expect(await reportTasks(open)).toHaveLength(1);
  });

  test("a clipped archive row points at the full list even when no row is left out", async () => {
    open = await importedWorld();
    process.env.AIDENHQ_BOARD_ORIGIN = BOARD;
    await open.q("delete from cutover.report where workspace_id = $1 and kind = 'archive'", [open.w.ws]);
    await open.q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'archive', 'store.db', $2, 'tail')", [open.w.ws, `kept: ${"t".repeat(300)}`]);
    const text = await postReport(open.owner);
    expect(text).toContain("…the full list: ");
  });
});
