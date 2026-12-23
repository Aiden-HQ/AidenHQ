import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cutoverPart, agentOverridesFinal, pgDumpSchema, TASK_STEPS, teamsFinal, type StepCtx } from "../../src/cutover/index.ts";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { close, comment } from "../../src/work/index.ts";
import { buildLegacyMini, paperclipSnapshot, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { external, world, type World } from "../fixture.ts";
import { until } from "../until.ts";

const KERNEL = "data/kernel/kernel.db";
const STORAGE = "data/paperclip/instances/default/data/storage";

// A Paperclip snapshot with the instance's company `work` (WOR) and an archived bake-off (BAK) whose numbers collide,
// one board user (the owner, by email), and agents keyed by the grants table or the setup marker.
type Setup = { w: World; mini: LegacyMini; ctx: StepCtx; pc: { work: string; bak: string; user: string; chief: string; eng: string; old: string }; core: { chief: AgentId; eng: AgentId } };
let open: Setup | undefined;
afterEach(async () => {
  open?.mini.close();
  await open?.w.close();
  open = undefined;
});

async function setup(stores: string[] = []): Promise<Setup> {
  const w = await world({ parts: { cutover: cutoverPart } });
  const mini = buildLegacyMini({ stores: [KERNEL, ...stores] });
  const core = { chief: await w.agent("chief-of-staff"), eng: await w.agent("engineer") };
  const pc = { work: randomUUID(), bak: randomUUID(), user: "pcuser-1", chief: randomUUID(), eng: randomUUID(), old: randomUUID() };
  const file = (rel: string, text: string) => {
    mkdirSync(dirname(join(mini.root, rel)), { recursive: true });
    writeFileSync(join(mini.root, rel), text);
  };
  file("config/paperclip.yaml", "company:\n  name: work\n");
  file("config/grants/grants.json", JSON.stringify({ agents: { [pc.chief]: { key: "chief-of-staff" }, [pc.eng]: { key: "engineer" } } }));
  await w.db.owner.tx(async (tx) => {
    await paperclipSnapshot(tx, "cutover_pc");
    await tx.query("insert into cutover_pc.companies (id, name, status, issue_prefix) values ($1, 'work', 'active', 'WOR'), ($2, 'bakeoff', 'archived', 'BAK')", [pc.work, pc.bak]);
    await tx.query(`insert into cutover_pc."user" (id, name, email) values ($1, 'Owner', 'O@x.test')`, [pc.user]);
    const agent = (id: string, name: string, meta: unknown) =>
      tx.query("insert into cutover_pc.agents (id, company_id, name, status, metadata, created_at) values ($1, $2, $3, 'idle', $4, now())", [id, pc.work, name, JSON.stringify(meta)]);
    await agent(pc.chief, "Aiden", { setupKey: "aidenhq:chief-of-staff" });
    await agent(pc.eng, "Engineer", { setupKey: "aidenhq:engineer" });
    await agent(pc.old, "Old Scout", { setupKey: "aidenhq:old-scout" });
    await tx.query("insert into core.projects (workspace_id, name) values ($1, 'AidenHQ')", [w.ws]);
  });
  const ctx: StepCtx = { store: w.core.store, owner: w.db.owner, ws: w.ws, src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: "" }, stage: "final", now: () => new Date(), dumpSchema: pgDumpSchema, settings: createSettings(w.core.store, NO_MODULES) };
  open = { w, mini, ctx, pc, core };
  return open;
}

type IssueRow = { n: number; status: string; company?: string; parent?: string; project?: string; agent?: string; user?: string; byUser?: boolean; description?: string };
async function issue(s: Setup, i: IssueRow): Promise<string> {
  const id = randomUUID();
  await s.w.db.owner.tx(async (tx) => {
    const project = i.project ? (await tx.query("insert into cutover_pc.projects (id, company_id, name) values (gen_random_uuid(), $1, $2) returning id", [s.pc.work, i.project])).rows[0].id : null;
    await tx.query(
      `insert into cutover_pc.issues (id, company_id, issue_number, identifier, title, description, status, parent_id, project_id, assignee_agent_id, assignee_user_id, created_by_user_id, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $12, $6, $7, $8, $9, $10, $11, now() - interval '2 days', now() - interval '1 day')`,
      [id, i.company ?? s.pc.work, i.n, `${i.company === s.pc.bak ? "BAK" : "WOR"}-${i.n}`, `task ${i.n}`, i.status, i.parent ?? null, project, i.agent ?? null, i.user ?? null, i.byUser ? s.pc.user : null, i.description ?? "body"],
    );
  });
  return id;
}
async function pcComment(s: Setup, issueId: string, c: { body: string; user?: boolean; agent?: string; deleted?: boolean; at?: number }): Promise<string> {
  const id = randomUUID();
  await s.w.db.owner.tx((tx) =>
    tx.query(
      `insert into cutover_pc.issue_comments (id, company_id, issue_id, author_agent_id, author_user_id, body, created_at, deleted_at)
       values ($1, $2, $3, $4, $5, $6, now() - make_interval(secs => $7), $8)`,
      [id, s.pc.work, issueId, c.agent ?? null, c.user ? s.pc.user : null, c.body, c.at ?? 0, c.deleted ? new Date() : null],
    ),
  );
  return id;
}
const run = async (s: Setup) => {
  const out: Record<string, unknown> = {};
  for (const step of TASK_STEPS) out[step.name] = await step.run(s.ctx);
  return out;
};
const taskByNumber = async (s: Setup, n: number) => (await s.w.q("select * from core.tasks where workspace_id = $1 and number = $2", [s.w.ws, n]))[0];

describe("cutover tasks", () => {
  test("tasks, threads and attachments round-trip", async () => {
    const s = await setup();
    const parent = await issue(s, { n: 5, status: "done", project: "AidenHQ", agent: s.pc.eng, byUser: true });
    const child = await issue(s, { n: 7, status: "blocked", parent, user: s.pc.user });
    await issue(s, { n: 5, status: "done", company: s.pc.bak });
    await issue(s, { n: 8, status: "todo", agent: s.pc.eng, byUser: true, description: "filed\n<!-- aidenhq-module:intake -->" });
    const ownerWords = await pcComment(s, parent, { body: "please ship", user: true, at: 30 });
    await pcComment(s, parent, { body: "[wake] relayed\n\n<!-- aidenhq:job=kernel -->", user: true, at: 20 });
    await pcComment(s, parent, { body: "shipped", agent: s.pc.eng, at: 10 });
    const gone = await pcComment(s, child, { body: "oops", user: true, deleted: true });
    const bytes = Buffer.from("png-bytes");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = `${s.pc.work}/issues/${parent}/2026/11/13/shot.png`;
    mkdirSync(dirname(join(s.mini.root, STORAGE, key)), { recursive: true });
    writeFileSync(join(s.mini.root, STORAGE, key), bytes);
    await s.w.db.owner.tx(async (tx) => {
      const asset = randomUUID();
      await tx.query("insert into cutover_pc.assets (id, company_id, provider, object_key, content_type, byte_size, sha256, original_filename) values ($1, $2, 'local_disk', $3, 'image/png', $4, $5, 'shot.png')", [asset, s.pc.work, key, bytes.length, sha]);
      await tx.query("insert into cutover_pc.issue_attachments (id, company_id, issue_id, asset_id, issue_comment_id, created_at) values (gen_random_uuid(), $1, $2, $3, $4, now())", [s.pc.work, parent, asset, ownerWords]);
    });

    const counts = await run(s);
    expect(counts.tasks).toEqual({ legacy: 4, imported: 3, dropped: { "archived company": 1 } });
    const p = await taskByNumber(s, 5);
    const c = await taskByNumber(s, 7);
    expect([p.status, c.status]).toEqual(["done", "open"]);
    expect(c.parent_id).toBe(p.id);
    expect(p.project_id).toBeTruthy();
    expect(p.assignee_agent_id).toBe(s.core.eng);
    expect(c.assignee_user_id).toBe(s.w.ownerId);
    expect(p.created_authority).toBe("owner");
    const filed = await taskByNumber(s, 8);
    expect([filed.created_authority, filed.created_by.kind]).toEqual(["external", "system"]);
    const comments = await s.w.q("select body, authority, author from core.comments where task_id = $1 order by at", [p.id]);
    expect(comments.map((r) => [r.body.slice(0, 6), r.authority, r.author.kind])).toEqual([
      ["please", "owner", "user"],
      ["[wake]", "external", "system"],
      ["shippe", "external", "agent"],
    ]);
    expect(await s.w.q("select 1 from core.comments where task_id = $1", [c.id])).toHaveLength(0);
    const [att] = await s.w.q("select a.sha256, a.bytes, a.name, c.body from core.attachments a join core.comments c on c.id = a.comment_id where a.task_id = $1", [p.id]);
    expect(att.sha256).toBe(sha);
    expect(createHash("sha256").update(att.bytes).digest("hex")).toBe(sha);
    expect(att.body).toBe("please ship");
    const report = await s.w.q("select kind, ref, why from cutover.report where workspace_id = $1 order by kind, ref", [s.w.ws]);
    expect(report).toContainEqual({ kind: "company", ref: "BAK", why: "dropped: archived company (1 issues)" });
    expect(report).toContainEqual({ kind: "comment", ref: gone, why: "dropped: deleted on WOR-7" });
  });

  test("a task the core can't take and an attachment that is gone are left behind by name; the rest of the history comes", async () => {
    const s = await setup();
    const kept = await issue(s, { n: 5, status: "done", agent: s.pc.eng });
    const bad = await issue(s, { n: 6, status: "haunted", agent: s.pc.eng });
    await issue(s, { n: 7, status: "done", parent: bad, agent: s.pc.eng });
    const file = randomUUID();
    await s.w.db.owner.tx(async (tx) => {
      const asset = randomUUID();
      await tx.query("insert into cutover_pc.assets (id, company_id, provider, object_key, content_type, byte_size, sha256, original_filename) values ($1, $2, 'local_disk', 'gone/shot.png', 'image/png', 3, 'x', 'shot.png')", [asset, s.pc.work]);
      await tx.query("insert into cutover_pc.issue_attachments (id, company_id, issue_id, asset_id, created_at) values ($1, $2, $3, $4, now())", [file, s.pc.work, kept, asset]);
    });
    expect((await run(s)).tasks).toEqual({ legacy: 3, imported: 2, dropped: { "not carried": 1 } });
    expect((await s.w.q("select number from core.tasks order by number")).map((r) => Number(r.number))).toEqual([5, 7]);
    // A resumed move runs the step again and still knows both.
    await run(s);
    expect((await s.w.q("select ref from cutover.report where kind = 'left_behind' order by ref")).map((r) => r.ref)).toEqual([`final.tasks: WOR-5 attachment ${file}`, "final.tasks: WOR-6"]);
  });

  test("a legacy meeting action task keeps the marker Meetings dedupes on", async () => {
    const s = await setup();
    await issue(s, { n: 9, status: "done", agent: s.pc.eng, description: "Send the deck\n\n<!-- source:meeting:evt_123@google.com:action:0a1b2c3d4e5f -->" });
    await run(s);
    const task = await taskByNumber(s, 9);
    expect((await s.w.q("select marker from core.task_markers where task_id = $1 order by marker", [task.id])).map((r) => r.marker)).toEqual(["meeting:evt_123@google.com:0a1b2c3d4e5f", "source:meeting:evt_123@google.com:action:0a1b2c3d4e5f"]);
    await run(s);
    expect(await s.w.q("select 1 from core.task_markers where task_id = $1", [task.id])).toHaveLength(2);
  });

  test("a legacy app task keeps the marker the apps platform's import finds it by", async () => {
    const s = await setup();
    await issue(s, { n: 10, status: "backlog", agent: s.pc.eng, description: "App: dash\n\n<!-- source:app-task:dash -->" });
    await run(s);
    const task = await taskByNumber(s, 10);
    expect((await s.w.q("select marker from core.task_markers where task_id = $1 order by marker", [task.id])).map((r) => r.marker)).toEqual(["app-task:dash", "source:app-task:dash"]);
  });

  test("a legacy filing keeps every source key, so task_create's `marker` still finds it after the cutover", async () => {
    const s = await setup();
    await issue(s, { n: 11, status: "done", agent: s.pc.eng, description: "Reply to Sam\n\n<!-- source:slack:C1:1.0 -->\n<!-- merged-source:slack:pin:C1:1.0 -->" });
    await run(s);
    const task = await taskByNumber(s, 11);
    expect((await s.w.q("select marker from core.task_markers where task_id = $1 order by marker", [task.id])).map((r) => r.marker)).toEqual(["source:slack:C1:1.0", "source:slack:pin:C1:1.0"]);
  });

  test("import is idempotent", async () => {
    const s = await setup();
    const t = await issue(s, { n: 3, status: "todo", agent: s.pc.eng });
    await pcComment(s, t, { body: "hello", user: true });
    const first = await run(s);
    const events = (await s.w.q("select count(*)::int n from events.log"))[0].n;
    const rows = async () => (await s.w.q("select (select count(*)::int from core.tasks) t, (select count(*)::int from core.comments) c, (select count(*)::int from core.agents) a, (select count(*)::int from cutover.idmap) m"))[0];
    const before = await rows();
    expect(await run(s)).toEqual(first);
    expect(await rows()).toEqual(before);
    expect((await s.w.q("select count(*)::int n from events.log"))[0].n).toBe(events);
  });

  test("historical import wakes nothing", async () => {
    const s = await setup();
    const events = (await s.w.q("select count(*)::int n from events.log"))[0].n;
    const runs = (await s.w.q("select count(*)::int n from absurd.t_runs"))[0].n;
    const done = await issue(s, { n: 1, status: "done", agent: s.pc.eng });
    await pcComment(s, done, { body: "reopen this", user: true });
    const live = await issue(s, { n: 2, status: "todo", agent: s.pc.eng });
    await pcComment(s, live, { body: "from outside", agent: s.pc.chief });
    // Paperclip keeps only the current assignee: a reassigned task arrives with its last one, which nothing supersedes.
    await issue(s, { n: 3, status: "in_progress", agent: s.pc.chief });
    await run(s);
    expect(await s.w.q("select 1 from core.inputs")).toHaveLength(0);
    expect(await s.w.q("select 1 from core.pending")).toHaveLength(0);
    expect(await s.w.q("select 1 from core.attempts")).toHaveLength(0);
    expect((await s.w.q("select count(*)::int n from absurd.t_runs"))[0].n).toBe(runs);
    expect((await s.w.q("select count(*)::int n from events.log"))[0].n).toBe(events);
    expect((await taskByNumber(s, 1)).status).toBe("done");
  });

  test("owner reply on an imported wait wakes the agent once", async () => {
    const s = await setup();
    const asked = await issue(s, { n: 9, status: "todo", agent: s.pc.eng });
    const answered = await issue(s, { n: 10, status: "todo", agent: s.pc.eng });
    const at = (ms: number) => new Date(Date.now() - ms).toISOString();
    let seq = 0;
    const fact = (type: string, subject: string, task: string, actor: string, data: unknown, when: string) =>
      s.mini.insert(KERNEL, "facts", { id: `f${++seq}`, type, subject, version: `v${seq}`, task, at: when, seen_at: when, actor, data: JSON.stringify(data) });
    fact("work.waiting", `wait:${asked}`, asked, "agent:engineer", { reason: "owner_wait", question: "Ship it?", until: at(-86_400_000) }, at(60_000));
    fact("work.waiting", `wait:${answered}`, answered, "agent:engineer", { reason: "owner_wait", question: "Which one?" }, at(60_000));
    fact("task.commented", `task:${answered}`, answered, "account:pcuser-1", { kind: "comment" }, at(30_000));
    await run(s);

    const t = await taskByNumber(s, 9);
    expect(t.status).toBe("waiting_owner");
    expect(t.waiting_on.kind).toBe("reply");
    expect(t.waiting_on.run).toBeUndefined();
    expect(t.waiting_on.requester).toEqual({ kind: "owner" });
    const [q] = await s.w.q("select body, author from core.comments where task_id = $1", [t.id]);
    expect(q.body).toBe("Ship it?");
    expect(q.author.agent).toBe(s.core.eng);
    expect((await taskByNumber(s, 10)).status).toBe("open");

    const task = TaskId.parse(t.id);
    await s.w.tx((x) => comment(x, task, { body: "fyi", by: external }));
    await s.w.settled(task, 1);
    expect((await taskByNumber(s, 9)).status).toBe("waiting_owner");
    const reply = await s.w.tx((x) => comment(x, task, { body: "yes, ship", by: s.w.owner }));
    expect((await taskByNumber(s, 9)).status).toBe("open");
    await s.w.settled(task, 2);
    await until("the second attempt ends", async () => (await s.w.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length === 2);
    expect(await s.w.attempts(task)).toHaveLength(2);
    expect(s.w.calls.get(s.core.eng)).toBe(2);
    const input = await s.w.q("select authority from core.inputs where task_id = $1 and comment_id = $2", [task, reply]);
    expect(input).toEqual([{ authority: "owner" }]);
  });

  test("a task's legacy blockers come over while their blockers are open, and the last close wakes it", async () => {
    const s = await setup();
    const waits = await issue(s, { n: 30, status: "todo", agent: s.pc.eng });
    const first = await issue(s, { n: 31, status: "todo", agent: s.pc.chief });
    const second = await issue(s, { n: 32, status: "todo", agent: s.pc.chief });
    const closed = await issue(s, { n: 33, status: "done", agent: s.pc.chief });
    const loopA = await issue(s, { n: 34, status: "todo", agent: s.pc.eng });
    const loopB = await issue(s, { n: 35, status: "todo", agent: s.pc.eng });
    const cleared = await issue(s, { n: 36, status: "todo", agent: s.pc.eng });
    let seq = 0;
    const blocked = (task: string, by: string[], when: number) =>
      s.mini.insert(KERNEL, "facts", { id: `b${++seq}`, type: "task.blocked_changed", subject: `task:${task}`, version: `v${seq}`, task, at: new Date(Date.now() - when).toISOString(), seen_at: new Date().toISOString(), actor: "agent:engineer", data: JSON.stringify({ blocked_by: by }) });
    blocked(waits, [first, closed, second, waits], 60_000);
    blocked(loopA, [loopB], 60_000);
    blocked(loopB, [loopA], 60_000);
    // Only the newest fact of a task counts: this one was unblocked since.
    blocked(cleared, [first], 120_000);
    blocked(cleared, [], 60_000);
    await run(s);
    const edges = async () => (await s.w.q("select t.number as task, b.number as blocker, k.authority from core.task_blockers k join core.tasks t on t.id = k.task_id join core.tasks b on b.id = k.blocker_id order by t.number, b.number")).map((r) => ({ task: Number(r.task), blocker: Number(r.blocker), authority: String(r.authority) }));
    const got = await edges();
    expect(got.filter((e) => e.task === 30)).toEqual([{ task: 30, blocker: 31, authority: "external" }, { task: 30, blocker: 32, authority: "external" }]);
    // A cycle keeps its first edge only; a cleared list and a closed blocker leave no row.
    expect(got.filter((e) => e.task === 34 || e.task === 35)).toHaveLength(1);
    expect(got.some((e) => e.task === 36)).toBe(false);
    expect(await s.w.q("select ref, why from cutover.report where kind = 'task.blocker' order by ref")).toEqual(
      expect.arrayContaining([expect.objectContaining({ why: expect.stringContaining("cannot wait on itself") }), expect.objectContaining({ why: expect.stringContaining("already waits on this one") })]),
    );
    // Importing again changes nothing.
    await run(s);
    expect(await edges()).toEqual(got);
    // The new core's own rule then holds: closing one blocker keeps the wait, closing the last one wakes the task.
    const [one, two, task] = [31, 32, 30].map((n) => taskByNumber(s, n));
    const ids = await Promise.all([one, two, task]);
    await s.w.tx((x) => close(x, TaskId.parse(ids[0]?.id), "done", s.w.owner));
    expect(await s.w.q("select 1 from core.inputs where task_id = $1", [ids[2]?.id])).toHaveLength(0);
    await s.w.tx((x) => close(x, TaskId.parse(ids[1]?.id), "done", s.w.owner));
    expect(await s.w.q("select 1 from core.inputs where task_id = $1", [ids[2]?.id])).toHaveLength(1);
  });

  test("retired agent keeps history", async () => {
    const s = await setup();
    await issue(s, { n: 11, status: "done", agent: s.pc.old });
    await issue(s, { n: 12, status: "todo", agent: s.pc.old });
    await run(s);
    const [old] = await s.w.q("select id, enabled, name from core.agents where workspace_id = $1 and key = 'old-scout'", [s.w.ws]);
    expect(old.enabled).toBe(false);
    expect((await taskByNumber(s, 11)).assignee_agent_id).toBe(old.id);
    const moved = await taskByNumber(s, 12);
    expect(moved.assignee_agent_id).toBe(s.core.chief);
    const notes = await s.w.q("select body from core.comments where task_id = $1", [moved.id]);
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toContain("retired");
    const report = await s.w.q("select kind, ref from cutover.report where workspace_id = $1 order by kind, ref", [s.w.ws]);
    expect(report).toEqual([
      { kind: "agent", ref: "old-scout" },
      { kind: "task", ref: "WOR-12" },
    ]);
  });

  test("a team's members keep their open tasks, and an open task on the team goes to a member", async () => {
    const s = await setup();
    await s.w.q("update core.agents set module = 'engineering' where id = $1", [s.core.eng]);
    // An earlier import left Amara a plain, disabled agent: the team adopts her row.
    const amara = await s.w.agent("amara");
    await s.w.q("update core.agents set enabled = false where id = $1", [amara]);
    const kenji = randomUUID();
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(s.mini.root, rel)), { recursive: true });
      writeFileSync(join(s.mini.root, rel), text);
    };
    write(".env", `AIDENHQ_INSTANCE_DIR=${join(s.mini.root, "instance")}\n`);
    write("instance/instance.yaml", "teams:\n  engineering:\n    template: engineering.engineer\n    defaults: { max_parallel: 4 }\n    members:\n      kenji: { name: Kenji }\n      amara: { name: Amara }\n");
    write("config/grants/grants.json", JSON.stringify({ agents: { [s.pc.chief]: { key: "chief-of-staff" }, [s.pc.eng]: { key: "engineer", team: { name: "engineering", members: ["kenji", "amara"] } }, [kenji]: { key: "kenji", member_of: "engineer" } } }));
    await s.w.db.owner.tx((tx) => tx.query("insert into cutover_pc.agents (id, company_id, name, status, metadata, created_at) values ($1, $2, 'Kenji', 'idle', '{}', now())", [kenji, s.pc.work]));
    await issue(s, { n: 20, status: "todo", agent: kenji });
    await issue(s, { n: 21, status: "done", agent: kenji });
    await issue(s, { n: 22, status: "todo", agent: s.pc.eng });

    expect(await teamsFinal(s.ctx)).toEqual({ legacy: 1, imported: 1, dropped: {} });
    // An instance's own description for an agent carries as an override over the module's text.
    write("instance/instance.yaml", `${readFileSync(join(s.mini.root, "instance/instance.yaml"), "utf8")}overrides:\n  agents:\n    engineer: { description: "  Handles billing code.  " }\n    ghost: { title: "No such agent" }\n    blank:\n`);
    expect(await agentOverridesFinal(s.ctx)).toEqual({ legacy: 2, imported: 1, dropped: { no_agent: 1 } });
    expect((await s.w.q("select description from core.agents where key = 'engineer'"))[0]?.description).toBe("Handles billing code.");
    await run(s);
    const [k] = await s.w.q("select id, enabled, module, template from core.agents where workspace_id = $1 and key = 'kenji'", [s.w.ws]);
    expect([k.enabled, k.module, k.template]).toEqual([true, "engineering", "engineer"]);
    expect((await taskByNumber(s, 20)).assignee_agent_id).toBe(k.id);
    expect((await taskByNumber(s, 21)).assignee_agent_id).toBe(k.id);
    // Kenji holds an open task, so the team's own goes to Amara, whose row is now an enabled member.
    expect((await taskByNumber(s, 22)).assignee_agent_id).toBe(amara);
    expect((await s.w.q("select enabled, template from core.agents where id = $1", [amara]))[0]).toEqual({ enabled: true, template: "engineer" });
    expect(await s.w.q("select ref from cutover.report where workspace_id = $1 and kind = 'agent'", [s.w.ws])).toEqual([{ ref: "old-scout" }]);
  });

  test("chats keep their agent and settled state, and an open one is held by its agent", async () => {
    const BOARD = "data/board/board.sqlite";
    const s = await setup([BOARD]);
    const label = randomUUID();
    await s.w.db.owner.tx((tx) => tx.query("insert into cutover_pc.labels (id, company_id, name, color) values ($1, $2, 'chat', 'blue')", [label, s.pc.work]));
    const marker = (agent: string) => `hello\n\n<!-- aidenhq-chat-agent:${agent} -->`;
    const chats = {
      // An open chat the agent handed back to the owner: held by the marker's agent again.
      handedBack: await issue(s, { n: 21, status: "todo", user: s.pc.user, byUser: true, description: marker(s.pc.eng) }),
      assigned: await issue(s, { n: 22, status: "done", agent: s.pc.eng, byUser: true }),
      // The agent is retired in the new core: a finished chat stays with it; an open one goes to the chief of staff.
      retiredDone: await issue(s, { n: 23, status: "done", agent: s.pc.old, byUser: true }),
      retiredOpen: await issue(s, { n: 24, status: "todo", agent: s.pc.old, byUser: true }),
      plain: await issue(s, { n: 25, status: "todo", agent: s.pc.eng, byUser: true }),
      // Handed back to the owner and then finished: a message sent in it later still reaches the agent.
      finished: await issue(s, { n: 27, status: "done", user: s.pc.user, byUser: true, description: marker(s.pc.eng) }),
    };
    await s.w.db.owner.tx((tx) => tx.query("insert into cutover_pc.issue_labels (issue_id, label_id, company_id) select x, $2, $3 from unnest($1::uuid[]) x", [[chats.handedBack, chats.assigned, chats.retiredDone, chats.retiredOpen, chats.finished], label, s.pc.work]));
    // A settlement holds only if nothing happened on the chat since (the legacy Board's `stillSettled`): the issue changed a day ago.
    const stale = await issue(s, { n: 26, status: "done", agent: s.pc.eng, byUser: true });
    await s.w.db.owner.tx((tx) => tx.query("insert into cutover_pc.issue_labels (issue_id, label_id, company_id) values ($1, $2, $3)", [stale, label, s.pc.work]));
    s.mini.insert(BOARD, "settled", { issue_id: chats.assigned, identifier: "WOR-22", title: "task 22", agent: "Engineer", kind: "chat", at: new Date().toISOString() });
    s.mini.insert(BOARD, "settled", { issue_id: stale, identifier: "WOR-26", title: "task 26", agent: "Engineer", kind: "chat", at: "2026-01-01T10:00:00Z" });
    s.mini.insert(BOARD, "settled", { issue_id: chats.plain, identifier: "WOR-25", title: "task 25", agent: "Engineer", kind: "task", at: "2026-12-01T10:00:00Z" });

    await run(s);
    const row = (n: number) => taskByNumber(s, n);
    const [handed, assigned, retiredDone, retiredOpen, plain] = [await row(21), await row(22), await row(23), await row(24), await row(25)];
    expect([handed.chat_agent, handed.assignee_agent_id, handed.assignee_user_id]).toEqual([s.core.eng, s.core.eng, null]);
    expect([assigned.chat_agent, assigned.settled_at instanceof Date]).toEqual([s.core.eng, true]);
    expect([(await row(26)).chat_agent, (await row(26)).settled_at]).toEqual([s.core.eng, null]);
    expect(retiredDone.chat_agent).toBe(retiredDone.assignee_agent_id);
    expect(retiredDone.chat_agent).not.toBe(s.core.chief);
    expect([retiredOpen.chat_agent, retiredOpen.assignee_agent_id]).toEqual([s.core.chief, s.core.chief]);
    expect([plain.chat_agent, plain.settled_at]).toEqual([null, null]);
    expect([(await row(27)).chat_agent, (await row(27)).assignee_agent_id, (await row(27)).assignee_user_id]).toEqual([s.core.eng, s.core.eng, null]);
  });
});
