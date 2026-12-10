import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importLegacy } from "../../src/cutover/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, paperclipSnapshot, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { emptyDb, withDb } from "../harness.ts";

type Db = Awaited<ReturnType<typeof withDb>>;

describe("projects, markers, memory and Board state", () => {
  let db: Db;
  let wh: Awaited<ReturnType<typeof emptyDb>>;
  let mini: LegacyMini;
  const ws = WorkspaceId.parse(randomUUID());
  const owner = randomUUID();
  const agent = randomUUID();
  // Legacy (Paperclip) issue id → new task id; `mine` is the owner's, `theirs` an agent's.
  const issues = { mine: randomUUID(), theirs: randomUUID(), gone: randomUUID() };
  const tasks = { mine: randomUUID(), theirs: randomUUID() };
  const q = (sql: string, p: unknown[] = []) => db.owner.pool.query(sql, p).then((r) => r.rows);
  const final = () => importLegacy(db.store, db.owner, { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: wh.url }, "final", { now: () => new Date("2026-12-10T00:00:00Z"), settings: createSettings(db.store, NO_MODULES), only: ["projects", "markers", "memory", "board"] });

  beforeAll(async () => {
    db = await withDb();
    wh = await emptyDb();
    mini = buildLegacyMini({ stores: ["data/kernel/kernel.db", "data/modules/intake/intake/intake.db", "data/board/board.sqlite"] });
    await db.owner.tx(async (tx) => {
      await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
      await tx.query("insert into core.users (workspace_id, id, email, name, role) values ($1, $2, 'o@example.test', 'Owner', 'owner')", [ws, owner]);
      await tx.query("insert into core.agents (workspace_id, id, key, name, model) values ($1, $2, 'chief-of-staff', 'Aiden', 'm')", [ws, agent]);
      for (const [n, id, user] of [[1, tasks.mine, owner], [2, tasks.theirs, null]] as const)
        await tx.query(
          `insert into core.tasks (workspace_id, id, number, title, assignee_agent_id, assignee_user_id, created_by, created_authority)
           values ($1, $2, $3, 't', $4, $5, '{"kind":"system"}', 'owner')`,
          [ws, id, n, user ? null : agent, user],
        );
      await tx.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'user', 'legacy-owner', $2)", [ws, owner]);
      for (const k of ["mine", "theirs"] as const) await tx.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', $2, $3)", [ws, issues[k], tasks[k]]);
      await paperclipSnapshot(tx, "cutover_pc");
      await tx.query("insert into cutover_pc.projects (id, name) values (gen_random_uuid(), 'AidenHQ'), (gen_random_uuid(), 'Personal')");
      const label = randomUUID();
      await tx.query("insert into cutover_pc.labels (id, name, color) values ($1, 'bug', 'red')", [label]);
      await tx.query("insert into cutover_pc.issue_labels (issue_id, label_id) values ($1, $2), ($3, $2)", [issues.mine, label, issues.gone]);
      const company = randomUUID();
      await tx.query("insert into cutover_pc.companies (id, name, status, issue_prefix) values ($1, 'work', 'active', 'WOR')", [company]);
      for (const [n, id] of [[7, issues.theirs], [8, issues.gone]] as const)
        await tx.query(
          `insert into cutover_pc.issues (id, company_id, issue_number, identifier, title, description, status, created_at, updated_at)
           values ($1, $2, $3, $4, 't', '', 'todo', now(), now())`,
          [id, company, n, `WOR-${n}`],
        );
    });
    // The legacy Steward's snoozes of brief lines, by task identifier: one live, one expired, one of an unimported task.
    const steward = join(mini.root, "data/modules/fleet-steward/steward");
    mkdirSync(steward, { recursive: true });
    writeFileSync(join(steward, "state.json"), JSON.stringify({ followup_snoozes: JSON.stringify({ "WOR-7": "2026-12-30T00:00:00.000Z", "WOR-8": "2026-12-30T00:00:00.000Z", "WOR-9": "2026-12-01T00:00:00.000Z" }), detector: "{}" }));
    mini.insert("data/kernel/kernel.db", "project_repos", { company: "c", repo: "aiden-hq/aidenhq", project: "AidenHQ", product: 1 });
    mini.insert("data/kernel/kernel.db", "project_repos", { company: "c", repo: "aiden-hq/aidenhq-distro", project: "AidenHQ", product: 0 });
    mini.insert("data/modules/intake/intake/intake.db", "markers", { conv: "slack:C1:1.0", task: issues.mine, at: 1, open: 1, key: "slack|author|U9", author: "U9", name: "Dana" });
    mini.insert("data/modules/intake/intake/intake.db", "markers", { conv: "slack:C1:2.0", task: issues.theirs, at: 1, open: 0 });
    mini.insert("data/board/board.sqlite", "placements", { issue_id: issues.mine, bucket: "today", rank: 2.5, updated_at: "2026-12-01T00:00:00Z" });
    mini.insert("data/board/board.sqlite", "placements", { issue_id: issues.theirs, bucket: "today", rank: 1, updated_at: "2026-12-01T00:00:00Z" });
    mini.insert("data/board/board.sqlite", "seen", { issue_id: issues.mine, seen_at: "2026-12-05T10:00:00Z" });
    mini.insert("data/board/board.sqlite", "home_snoozes", { account_id: "legacy-owner", item_id: issues.mine, until: "2026-12-20T00:00:00Z" });
    mini.insert("data/board/board.sqlite", "home_snoozes", { account_id: "legacy-owner", item_id: issues.theirs, until: "2026-12-01T00:00:00Z" });
    mini.insert("data/board/board.sqlite", "home_snoozes", { account_id: "legacy-owner", item_id: `${issues.theirs}:2026-12-01`, until: "2026-12-20T00:00:00Z" });
    mini.insert("data/board/board.sqlite", "home_snoozes", { account_id: "someone-else", item_id: issues.theirs, until: "2026-12-20T00:00:00Z" });
    const memDir = join(mini.root, "data/kernel/memory/agents");
    mkdirSync(memDir, { recursive: true });
    const long = `${"word ".repeat(120)}end`;
    writeFileSync(
      join(memDir, "chief-of-staff.json"),
      JSON.stringify({ facts: [{ date: "2026-11-20", src: "WOR-12", fact: "Owner prefers Dubai mornings." }, { date: "2026-11-21", src: "WOR-13", fact: long }], forgotten: ["0123456789abcdef"] }),
    );
    writeFileSync(join(memDir, "retired-bot.json"), JSON.stringify({ facts: [{ date: "2026-11-20", src: "WOR-1", fact: "x" }], forgotten: [] }));
  });
  afterAll(async () => {
    mini.close();
    await db.drop();
    await wh.drop();
  });

  test("imports projects, markers, memory and Board state, and a re-run changes nothing", async () => {
    const report = await final();
    expect(await q("select name, repos from core.projects order by name")).toEqual([
      { name: "AidenHQ", repos: ["aiden-hq/aidenhq", "aiden-hq/aidenhq-distro"] },
      { name: "Personal", repos: [] },
    ]);
    // The open conversation's marker, and Intake's filing of it with the sender its rules read.
    expect(await q("select marker, task_id, filer, evidence from core.task_markers where workspace_id = $1 order by filer nulls first", [ws])).toEqual([
      { marker: "source:slack:C1:1.0", task_id: tasks.mine, filer: null, evidence: null },
      { marker: `intake:conv:${createHash("sha256").update("slack:C1:1.0").digest("hex").slice(0, 32)}`, task_id: tasks.mine, filer: "intake", evidence: { conv: "slack:C1:1.0", key: "slack|author|U9", author: "U9", name: "Dana" } },
    ]);
    const facts = await q("select fact, src, day::text from core.memory where agent_id = $1 order by day", [agent]);
    expect(facts[0]).toEqual({ fact: "Owner prefers Dubai mornings.", src: "WOR-12", day: "2026-11-20" });
    expect(facts[1]?.fact.length).toBeLessThanOrEqual(500);
    expect(facts[1]?.fact.endsWith("word")).toBe(true);
    expect(await q("select mark from core.memory_tombstones where agent_id = $1", [agent])).toEqual([{ mark: "0123456789abcdef" }]);
    expect(report.listed.filter((l) => l.kind !== "skipped").map((l) => l.kind).sort()).toEqual(["memory", "memory_cut"]);
    // A bucket only on the owner's task (an agent's task has none); the label on the imported task only.
    expect(await q("select id, bucket, bucket_rank, labels from core.tasks order by number")).toEqual([
      { id: tasks.mine, bucket: "today", bucket_rank: 2.5, labels: ["bug"] },
      { id: tasks.theirs, bucket: null, bucket_rank: null, labels: [] },
    ]);
    expect(await q("select task_id, at from core.task_reads")).toEqual([{ task_id: tasks.mine, at: new Date("2026-12-05T10:00:00Z") }]);
    expect(await q("select ref, until from core.snoozes order by until")).toEqual([
      { ref: `task:${tasks.mine}`, until: new Date("2026-12-20T00:00:00Z") },
      { ref: `task:${tasks.theirs}`, until: new Date("2026-12-30T00:00:00Z") },
    ]);
    expect(await q("select count(*)::int n from events.log")).toEqual([{ n: 0 }]);

    const before = await q("select (select count(*) from core.memory) m, (select count(*) from core.task_markers) k, (select count(*) from core.labels) l, (select count(*) from core.projects) p");
    await final();
    expect(await q("select (select count(*) from core.memory) m, (select count(*) from core.task_markers) k, (select count(*) from core.labels) l, (select count(*) from core.projects) p")).toEqual(before);
  });

  test("an unreadable Steward state is listed and leaves the rest of the Board import standing", async () => {
    writeFileSync(join(mini.root, "data/modules/fleet-steward/steward/state.json"), "{not json");
    const report = await final();
    expect(report.listed.filter((l) => l.kind === "brief_snoozes").map((l) => l.ref)).toEqual(["data/modules/fleet-steward/steward/state.json"]);
    expect(await q("select ref from core.snoozes where ref = $1", [`task:${tasks.mine}`])).toHaveLength(1);
  });
});
