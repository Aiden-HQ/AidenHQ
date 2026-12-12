import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { setupGuide } from "../../src/board/index.ts";
import { AttemptId, TaskId, type Actor, type AgentId, type Authority } from "../../src/kinds/index.ts";
import { block, close, comment, createTask } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import type { SetupGuidePort } from "../../src/loop/index.ts";
import { PDFTOTEXT_ARGS } from "../../src/loop/index.ts";
import { tinyPdf } from "../tiny-pdf.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

// The core's task tools beyond the basics, on the real loop: each acts once through the work model and keeps the
// authority rules its legacy tool had.

// One world serves every test that wants the default (a test names its own agents and tasks; the core's tables go back to how the
// world booted before each); a test with its own wiring boots its own, closed after it.
let w: LoopWorld | undefined;
let own: LoopWorld | undefined;
// A run still waiting when its test ends is cancelled: it would wake into the next test's tables.
const settle = async (l: LoopWorld) => {
  for (const r of await l.q("select task_id from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')")) await l.core.store.tx((tx) => l.core.engine.cancel(tx, String(r.task_id)));
};
const fresh = sharedWorld(() => loopWorld(), async (l) => l.forget(), { settle });
const alone = async (o: Parameters<typeof loopWorld>[0]) => (own = w = await loopWorld(o));
afterEach(async () => {
  await own?.close();
  own = undefined;
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
// One run of `agent` that calls the given tools in order, then ends: each tool's output, in order.
async function run(l: LoopWorld, agent: AgentId, start: () => Promise<TaskId>, ...tools: [string, unknown][]): Promise<{ task: TaskId; out: string[] }> {
  const before = l.calls(agent).length;
  l.replyAs(agent, { events: calls(...tools.map(([n, args], k) => call(`c${k}`, `core__${n}`, args))) }, { events: answer("Done.") });
  const task = await start();
  await until("the run calls its tools", async () => {  return l.calls(agent).length >= before + tools.length; }, 8_000);
  await l.settled(task, (await l.attempts(task)).length);
  return { task, out: l.calls(agent).slice(before).map((c) => c.text) };
}
const ownerTask = (l: LoopWorld, title: string, b: { by?: Actor } = {}) => l.tx((x) => createTask(x, { title, assignee: { user: l.ownerId }, by: b.by ?? l.owner, authority: "owner" }));
const agentTask = (l: LoopWorld, agent: AgentId, b: { title?: string; parent?: TaskId; by?: Actor; authority?: Authority } = {}) =>
  l.tx((x) => createTask(x, { title: b.title ?? "work", assignee: { agent }, by: b.by ?? l.owner, authority: b.authority ?? "owner", ...(b.parent ? { parent: b.parent } : {}) }));
const numberOf = async (l: LoopWorld, id: TaskId) => Number((await l.q("select number from core.tasks where id = $1", [id]))[0]?.number);
const grantCore = (l: LoopWorld, agent: AgentId, ...tools: string[]) => Promise.all(tools.map((t) => l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', $3)", [l.ws, agent, t])));

test("task_update edits any task by number, as legacy did", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const other = await l.agent("other");
  const owners = await ownerTask(l, "Draft the plan");
  const theirs = await agentTask(l, other, { title: "Theirs" });
  await l.settled(theirs);
  const { out } = await run(l, rhea, () => agentTask(l, rhea), ["task_update", { task: await numberOf(l, owners), title: "Draft the Q3 plan", labels: ["waiting-on"], priority: "high" }], ["task_update", { task: await numberOf(l, theirs), title: "Mine now" }]);
  expect(out[0]).toContain("updated");
  expect(out[1]).toContain("updated");
  expect(await l.q("select title, labels, priority from core.tasks where id = $1", [owners])).toEqual([{ title: "Draft the Q3 plan", labels: ["waiting-on"], priority: "high" }]);
  expect((await l.q("select title from core.tasks where id = $1", [theirs]))[0]?.title).toBe("Mine now");
}, 30_000);

test("task_schedule places an unsorted owner task, and leaves one the owner placed unless they asked", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const unsorted = await ownerTask(l, "Book flights");
  const placed = await ownerTask(l, "Renew passport");
  await l.q("update core.tasks set bucket = 'later' where id = $1", [placed]);
  // A run on outside input acts with outside authority: the owner's own placement wins.
  const { out } = await run(
    l,
    rhea,
    () => agentTask(l, rhea, { by: external, authority: "external" }),
    ["task_schedule", { task: await numberOf(l, unsorted), column: "tomorrow", date: "2026-12-20", reason: "Dana waits on it" }],
    ["task_schedule", { task: await numberOf(l, placed), column: "today" }],
  );
  expect(out[0]).toContain("top of tomorrow");
  expect(out[1]).toContain("owner_placed");
  expect(await l.q("select bucket, plan_on::text from core.tasks where id = $1", [unsorted])).toEqual([{ bucket: "tomorrow", plan_on: "2026-12-20" }]);
  expect((await l.comments(unsorted)).map((c) => c.body)).toContain("Dana waits on it");
  // On the owner's word (an owner-authority run) it moves; with a date it waits in Later and comes back to Today that day.
  const again = await run(l, rhea, () => agentTask(l, rhea), ["task_schedule", { task: await numberOf(l, placed), date: "2027-01-15" }]);
  expect(again.out[0]).toContain("comes back to Today on 2027-01-15");
  expect(await l.q("select bucket, plan_on::text from core.tasks where id = $1", [placed])).toEqual([{ bucket: "later", plan_on: "2027-01-15" }]);
}, 30_000);

test("files: an agent attaches a deliverable to its task, lists and reads it, and never writes to another's task", async () => {
  const l = (w = await fresh());
  const eng = await l.agent("eng");
  const other = await l.agent("other");
  const theirs = await agentTask(l, other);
  await l.settled(theirs);
  const { task, out } = await run(
    l,
    eng,
    () => agentTask(l, eng),
    ["task_file_upload", { name: "report.md", text: "# Findings\nAll good." }],
    ["task_file_upload", { task: await numberOf(l, theirs), name: "x.md", text: "x" }],
    ["task_files", {}],
  );
  expect(out[0]).toContain("attached report.md");
  expect(out[1]).toContain("not_yours");
  const file = String((await l.q("select id, mime from core.attachments where task_id = $1", [task]))[0]?.id);
  expect(out[2]).toContain(`${file} report.md (text/markdown`);
  const read = await run(l, eng, () => agentTask(l, eng), ["task_file_read", { task: await numberOf(l, task), file }]);
  expect(read.out[0]).toContain("All good.");
  expect(await l.q("select count(*)::int as n from core.attachments where task_id = $1", [theirs])).toEqual([{ n: 0 }]);
}, 30_000);

test("task_file_read names an image without inlining its bytes, and refuses an oversized or other-typed file with legacy's words", async () => {
  const l = (w = await fresh());
  const eng = await l.agent("eng");
  const task = await agentTask(l, eng);
  await l.settled(task);
  const add = async (name: string, mime: string, bytes: Buffer) => String((await l.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, $3, $4, $5, md5($3)) returning id", [l.ws, task, name, mime, bytes]))[0]?.id);
  const png = Buffer.from("not-really-a-png");
  const [ok, big, zip] = [await add("shot.png", "image/png", png), await add("huge.jpg", "image/jpeg", Buffer.alloc(5 * 1024 * 1024 + 1)), await add("a.zip", "application/zip", Buffer.from("zip"))];
  const n = await numberOf(l, task);
  const r = await run(l, eng, () => agentTask(l, eng), ["task_file_read", { task: n, file: ok }], ["task_file_read", { task: n, file: big }], ["task_file_read", { task: n, file: zip }]);
  expect(r.out[0]).toContain("Image shot.png");
  expect(r.out[1]).toContain("huge.jpg is too large to view (over 5 MB)");
  expect(r.out[2]).toContain("a.zip (application/zip) can't be read here: ask the user for a PDF, text or image version");
  expect(JSON.stringify(r.out)).not.toContain(png.toString("base64"));
}, 30_000);

test("task_file_read reads a PDF through its extracted text, and says so when there is none", async () => {
  // A stand-in for poppler's process (the image tier runs the real one): it "extracts" a fixed text from anything that starts like a PDF.
  const tools: string[] = [];
  const stub = ["/bin/sh", "-c", 'read -r first; case "$first" in %PDF*) echo "Quarterly numbers" ;; *) exit 1 ;; esac'];
  w = await alone({ isolated: (tool, args) => (tools.push(tool), expect(args).toEqual(PDFTOTEXT_ARGS), { argv: stub, env: {} }) });
  const l = w;
  const eng = await l.agent("eng");
  const task = await agentTask(l, eng);
  await l.settled(task);
  const add = async (name: string, mime: string, bytes: Buffer) => String((await l.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, $3, $4, $5, md5($3)) returning id", [l.ws, task, name, mime, bytes]))[0]?.id);
  const [good, bad] = [await add("q.pdf", "application/pdf", tinyPdf("Quarterly numbers")), await add("broken.pdf", "application/pdf", Buffer.from("not a pdf"))];
  const n = await numberOf(l, task);
  const r = await run(l, eng, () => agentTask(l, eng), ["task_file_read", { task: n, file: good }], ["task_file_read", { task: n, file: bad }]);
  expect(r.out[0]).toContain("Quarterly numbers");
  // Extraction goes through the isolated runner, never the kernel's own child.
  expect(tools).toEqual(["pdftotext", "pdftotext"]);
  expect(r.out[1]).toContain("broken.pdf (application/pdf) can't be read here: ask the user for a PDF, text or image version");
}, 30_000);

test("task_block waits on tasks and resumes by itself once the last one closes; a cycle is refused", async () => {
  const l = (w = await fresh());
  const eng = await l.agent("eng");
  const helper = await l.agent("helper");
  const a = await agentTask(l, helper, { title: "a" });
  const b = await agentTask(l, helper, { title: "b" });
  await l.settled(a);
  await l.settled(b);
  const { task, out } = await run(l, eng, () => agentTask(l, eng, { title: "after a and b" }), ["task_block", { blocked_by: [await numberOf(l, a), await numberOf(l, b)], comment: "needs both" }]);
  expect(out[0]).toContain("waits on");
  expect((await l.q("select count(*)::int as n from core.task_blockers where task_id = $1", [task]))[0]?.n).toBe(2);
  // One comment per run: the block's note and the run's final words are one post.
  const said = await l.q("select body from core.comments where task_id = $1 and body like '%needs both%'", [task]);
  expect(said).toHaveLength(1);
  expect(said[0]?.body).toContain("Done.");
  // A blocker can't wait on the task it blocks.
  expect(await l.tx((x) => block(x, a, [task], { actor: l.owner, authority: "owner" }))).toMatchObject({ code: "cycle" });
  // A wait keeps the least authority any of its blocks had, whichever blocker closes first.
  const c = await agentTask(l, helper, { title: "c" });
  await l.settled(c);
  await l.tx((x) => block(x, c, [a], { actor: l.owner, authority: "owner" }));
  await l.tx((x) => block(x, c, [b], { actor: l.owner, authority: "external" }));
  expect(await l.q("select distinct authority from core.task_blockers where task_id = $1", [c])).toEqual([{ authority: "external" }]);
  await l.tx((x) => close(x, c, "cancelled", l.owner));
  const d = await agentTask(l, helper, { title: "d" });
  await l.settled(d);
  await l.tx((x) => block(x, d, [a], { actor: l.owner, authority: "external" }));
  await l.tx((x) => block(x, d, [b], { actor: l.owner, authority: "owner" }));
  expect(await l.q("select distinct authority from core.task_blockers where task_id = $1", [d])).toEqual([{ authority: "external" }]);
  await l.tx((x) => close(x, d, "cancelled", l.owner));

  const runs = (await l.attempts(task)).length;
  await l.tx((x) => close(x, a, "done", l.owner));
  await l.core.pass();
  expect((await l.attempts(task)).length).toBe(runs);
  l.replyAs(eng, { events: answer("Both are done; carrying on.") });
  await l.tx((x) => close(x, b, "cancelled", l.owner));
  await l.settled(task, runs + 1);
  expect((await l.specs(eng)).at(-1)?.prompt).toContain("A task this one was blocked on has closed");
  expect(await l.q("select count(*)::int as n from core.task_blockers where task_id = $1", [task])).toEqual([{ n: 0 }]);
}, 30_000);

test("task_handoff: an owner's task goes back to them, the agent's part waits for their reply, and an agent's task is refused", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const boss = await l.agent("boss");
  const owners = await ownerTask(l, "Plan the offsite");
  // The owner's own task, handed to the agent: it goes back to the owner.
  // The run ends there, superseded quietly: the task is no longer its agent's.
  // No answer form waits on a task the owner now holds: its choices are written out in the comment.
  const questions = [{ question: "Which venue?", options: ["Hilltop", "Lakeside"] }];
  l.replyAs(rhea, { events: calls(call("h", "core__task_handoff", { comment: "Two venues fit; pick one.", questions })) });
  const given = await agentTask(l, rhea, { title: "Book the venue" });
  await l.settled(given);
  // The box records its call after the commit that supersedes the run: `run` below counts calls from now.
  await until("the hand-back call is recorded", async () => l.calls(rhea).length >= 1);
  expect(await l.q("select assignee_agent_id, assignee_user_id from core.tasks where id = $1", [given])).toEqual([{ assignee_agent_id: null, assignee_user_id: l.ownerId }]);
  expect((await l.comments(given)).map((c) => c.body)).toEqual(["Two venues fit; pick one.\n\n**1. Which venue?**\n- a) Hilltop (recommended)\n- b) Lakeside"]);
  expect((await l.attempts(given)).map((x) => x.state)).toEqual(["superseded"]);
  // The agent's part of the owner's task stays its own and waits for the owner's reply, which wakes it.
  const part = await run(l, rhea, () => agentTask(l, rhea, { title: "my part", parent: owners, by: { kind: "agent", agent: rhea, attempt: AttemptId.parse("x") }, authority: "owner" }), ["task_handoff", { comment: "Drafted; send it?" }]);
  expect(part.out[0]).toContain("waits for the owner's reply");
  // Its question is the task's open ask, as the Board reads it (the newest `ask` effect's comment).
  expect(await l.q("select c.body from core.effects e join core.comments c on c.id::text = e.ref_id where e.kind = 'ask' and c.task_id = $1", [part.task])).toEqual([{ body: "Drafted; send it?" }]);
  expect((await l.q("select status, assignee_agent_id from core.tasks where id = $1", [part.task]))[0]).toEqual({ status: "waiting_owner", assignee_agent_id: rhea });
  const runs = (await l.attempts(part.task)).length;
  l.replyAs(rhea, { events: answer("Sending.") });
  await l.tx((x) => comment(x, part.task, { body: "yes send it", by: l.owner }));
  await l.settled(part.task, runs + 1);
  // A task another agent gave it stays its own, and its question goes to that agent.
  const delegated = await run(l, rhea, () => agentTask(l, rhea, { by: { kind: "agent", agent: boss, attempt: AttemptId.parse("y") }, authority: "external" }), ["task_handoff", { comment: "which region?" }]);
  expect(delegated.out[0]).toContain("stays yours and waits for the answer");
  expect((await l.q("select assignee_agent_id, status from core.tasks where id = $1", [delegated.task]))[0]).toEqual({ assignee_agent_id: rhea, status: "waiting_owner" });
}, 30_000);

test("task_join makes the agent's part of an owner task once", async () => {
  const l = (w = await fresh());
  const loops = await l.agent("open-loops");
  const owners = await ownerTask(l, "Waiting on Dana's numbers");
  const n = await numberOf(l, owners);
  const { out } = await run(l, loops, () => agentTask(l, loops, { title: "sweep" }), ["task_join", { parent: n, title: "Chasing: Dana, numbers", body: "I track Dana's reply." }], ["task_join", { parent: n, title: "again", body: "again" }]);
  expect(out[0]).toContain("(new)");
  expect(out[1]).toContain("(already there)");
  const parts = await l.q("select id, assignee_agent_id from core.tasks where parent_id = $1", [owners]);
  expect(parts).toHaveLength(1);
  expect(parts[0]?.assignee_agent_id).toBe(loops);
  const refused = await run(l, loops, () => agentTask(l, loops), ["task_join", { parent: await numberOf(l, (await l.q("select id from core.tasks where title = 'sweep'"))[0]?.id), title: "x", body: "x" }]);
  expect(refused.out[0]).toContain("owner_task_only");
}, 30_000);

test("task_approvals lists the writes filed on a task with their decision", async () => {
  const l = (w = await fresh());
  const eng = await l.agent("eng");
  const first = await run(l, eng, () => agentTask(l, eng), ["task_approvals", {}]);
  expect(first.out[0]).toContain("No writes");
  const attempt = String((await l.attempts(first.task))[0]?.id);
  const wr = await l.q(
    "insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state) values ($1, $2, $3, $4, 'github', 'merge', '{}', 'd', 'k1', 'owner', 'awaiting_decision') returning id",
    [l.ws, attempt, first.task, eng],
  );
  await l.q("insert into core.decisions (workspace_id, task_id, write_id, origin_key, digest, expires_at) values ($1, $2, $3, 'w', 'd', now() + interval '1 day')", [l.ws, first.task, wr[0]?.id]);
  const again = await run(l, eng, () => agentTask(l, eng), ["task_approvals", { task: await numberOf(l, first.task) }]);
  expect(again.out[0]).toContain("github.merge [awaiting_decision] live true, wakes false");
  expect(again.out[0]).toContain("decision: pending");
}, 30_000);

test("granted tools: task_stale, task_recurring and task_merge work only by grant, and act on the owner's tasks", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const plain = await l.agent("plain");
  await grantCore(l, rhea, "task_stale", "task_recurring", "task_merge");
  const stale = await ownerTask(l, "Old idea");
  await l.q("update core.tasks set stale_at = now(), updated_at = now() - interval '15 days' where id = $1", [stale]);
  const weekly = await ownerTask(l, "Weekly team update");
  const dup = await ownerTask(l, "Weekly team update (again)");

  const r = await run(
    l,
    rhea,
    () => agentTask(l, rhea),
    ["task_stale", {}],
    ["task_recurring", { task: await numberOf(l, weekly), action: "set", cron: "0 9 * * 1", tz: "Asia/Dubai" }],
    ["task_recurring", { task: await numberOf(l, weekly), action: "set", cron: "0 10 * * 1", tz: "Asia/Dubai" }],
    ["task_recurring", { task: await numberOf(l, weekly), action: "run_now" }],
    ["task_merge", { task: await numberOf(l, dup), into: await numberOf(l, weekly) }],
  );
  expect(r.out[0]).toContain("Old idea (15 days)");
  expect(r.out[1]).toContain("repeats on schedule");
  // An owner's task repeats as the caller's work.
  expect(await l.q("select s.agent_id, s.cron from core.schedules s join core.tasks t on t.schedule_id = s.id where t.id = $1", [weekly])).toEqual([{ agent_id: rhea, cron: "0 9 * * 1" }]);
  expect(r.out[2]).toContain("revisions: cron 0, tz 0, paused 0");
  expect(r.out[3]).toContain("run started");
  expect(await l.q("select count(*)::int as n from core.tasks where title = 'Weekly team update' and assignee_agent_id = $1", [rhea])).toEqual([{ n: 1 }]);
  expect(r.out[4]).toContain("merged");
  expect(await l.q("select status, merged_into from core.tasks where id = $1", [dup])).toEqual([{ status: "cancelled", merged_into: weekly }]);

  const p = await run(l, plain, () => agentTask(l, plain), ["task_stale", {}]);
  expect(p.out[0]).toContain("unknown_tool");
}, 30_000);

test("task_merge refuses an owner task a coding agent still works under, whatever its module", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const coder = await l.agent("coder");
  const crew = await l.agent("crew");
  await grantCore(l, rhea, "task_merge");
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish'), ($1, $3, 'code', 'library_change')", [l.ws, coder, crew]);
  const weekly = await ownerTask(l, "Weekly team update");
  const coded = await ownerTask(l, "Weekly team update (again)");
  const drafted = await ownerTask(l, "Weekly team update (draft)");
  const parts = [await agentTask(l, coder, { parent: coded }), await agentTask(l, crew, { parent: drafted })];
  for (const part of parts) await l.settled(part);
  await l.q("update core.tasks set status = 'open' where id = any($1::uuid[])", [parts]);
  const r = await run(l, rhea, () => agentTask(l, rhea), ["task_merge", { task: await numberOf(l, coded), into: await numberOf(l, weekly) }], ["task_merge", { task: await numberOf(l, drafted), into: await numberOf(l, weekly) }]);
  expect(r.out[0]).toContain("agent_work");
  expect(await l.q("select status, merged_into from core.tasks where id = $1", [coded])).toEqual([{ status: "open", merged_into: null }]);
  // A crew agent's own-skills grant makes no coding agent: its open part does not hold the merge.
  expect(r.out[1]).toContain("merged");
}, 30_000);

test("owner-only tools: a run on outside input cannot snooze, schedule or merge the owner's tasks", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  await grantCore(l, rhea, "task_snooze", "task_recurring", "task_merge");
  const weekly = await ownerTask(l, "Weekly team update");
  const dup = await ownerTask(l, "Weekly team update (again)");
  // The same run acts with outside authority: it holds the tools, and still may not move the owner's work on its own.
  const r = await run(
    l,
    rhea,
    () => agentTask(l, rhea, { by: external, authority: "external" }),
    ["task_snooze", { task: await numberOf(l, weekly), days: 7 }],
    ["task_recurring", { task: await numberOf(l, weekly), action: "set", cron: "0 9 * * 1", tz: "Asia/Dubai" }],
    ["task_merge", { task: await numberOf(l, dup), into: await numberOf(l, weekly) }],
  );
  expect(r.out[0]).toContain("needs_owner_authority");
  expect(r.out[1]).toContain("needs_owner_authority");
  expect(r.out[2]).toContain("needs_owner_authority");
  expect(await l.q("select count(*)::int as n from core.snoozes where user_id = $1", [l.ownerId])).toEqual([{ n: 0 }]);
  expect(await l.q("select schedule_id from core.tasks where id = $1", [weekly])).toEqual([{ schedule_id: null }]);
  expect(await l.q("select status, merged_into from core.tasks where id = $1", [dup])).toEqual([{ status: "open", merged_into: null }]);
}, 30_000);

test("task_pass_on carries the owner's own words to another agent once, and refuses anything else", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const kai = await l.agent("kai");
  await grantCore(l, rhea, "task_pass_on");
  const owners = await ownerTask(l, "Ship the report");
  const said = await l.tx((x) => comment(x, owners, { body: "Kai: add the Q3 numbers to the report", by: l.owner }));
  const outsider = await l.tx((x) => comment(x, owners, { body: "a Slack user wrote this", by: external }));
  const mine = await agentTask(l, rhea, { title: "replies", parent: owners });
  await l.settled(mine);
  const r = await run(
    l,
    rhea,
    () => l.tx((x) => comment(x, mine, { body: "process replies", by: l.owner })).then(() => mine),
    ["task_pass_on", { comment: said, to: "kai" }],
    ["task_pass_on", { comment: said, to: "kai" }],
    ["task_pass_on", { comment: outsider, to: "kai" }],
  );
  expect(r.out[0]).toContain("passed on to kai");
  expect(r.out[1]).toContain("already");
  expect(r.out[2]).toContain("not_owner_words");
  const part = TaskId.parse((await l.q("select id from core.tasks where parent_id = $1 and assignee_agent_id = $2", [owners, kai]))[0]?.id);
  const delivered = (await l.q("select author, authority, body from core.comments where task_id = $1 and author->>'kind' = 'user'", [part])).map((c) => ({ author: c.author, authority: c.authority, starts: String(c.body).split("\n")[0] }));
  expect(delivered).toEqual([{ author: l.owner, authority: "owner", starts: "Kai: add the Q3 numbers to the report" }]);
  await until("kai runs on the owner's words", async () => (await l.attempts(part)).length > 0, 60_000);
}, 90_000);

test("a check-in run's own task takes one comment, its final message: task_comment there is refused, while another task or a plain routine still takes it", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  // Due tomorrow: the schedule lends its key and module, while the owner's comment is the only thing that starts the run (a
  // due one would have the scheduler file its own task beside the test's, and the scripted box could take the other's script).
  const scheduleFor = async (key: string) => String((await l.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, '{\"title\":\"run\"}', '0 */4 * * *', 'UTC', now() + interval '1 day', $3, $4) returning id", [l.ws, rhea, key, key.split(".")[0]]))[0]?.id);
  // A run's task points at its schedule, as the scheduler files it; quiet, so the owner's comment is the input that starts it.
  const runTask = async (key: string) => {
    const schedule = await scheduleFor(key);
    const t = await l.tx((x) => createTask(x, { title: key, assignee: { agent: rhea }, by: { kind: "schedule", schedule }, authority: "owner", quiet: true }));
    await l.q("update core.tasks set schedule_id = $2 where id = $1", [t, schedule]);
    return t;
  };
  const start = (task: TaskId) => l.tx((x) => comment(x, task, { body: "go", by: l.owner })).then(() => task);
  const other = await ownerTask(l, "Another task");
  const checkIn = await runTask("kit.rhea-check-in");
  const n = await numberOf(l, checkIn);
  const r = await run(l, rhea, () => start(checkIn),
    ["task_comment", { body: "Own, no number." }],
    ["task_comment", { task: n, body: "Own, by number." }],
    ["task_comment", { body: "Own, as a note.", note: true }],
    ["task_comment", { task: await numberOf(l, other), body: "Another task." }],
  );
  // The run's final message is the one comment on its check-in task: the three own-task forms are refused, the other task's is not.
  expect(r.out.slice(0, 3).every((text) => text.includes("check_in_own_task"))).toBe(true);
  expect(r.out[3]).toContain("commented");
  const own = (await l.comments(checkIn)).map((c) => c.body);
  expect(own).not.toContain("Own, no number.");
  expect(own).not.toContain("Own, by number.");
  expect(own).not.toContain("Own, as a note.");
  expect(own).toContain("Done.");
  expect((await l.comments(other)).map((c) => c.body)).toContain("Another task.");

  // A check-in routine's second schedule line is keyed `<key>#2`: it is the same routine, so the same one-comment rule.
  const secondLine = await runTask("kit.rhea-check-in#2");
  const second = await run(l, rhea, () => start(secondLine), ["task_comment", { body: "Own, on the routine's second line." }]);
  expect(second.out[0]).toContain("check_in_own_task");
  expect((await l.comments(secondLine)).map((c) => c.body)).not.toContain("Own, on the routine's second line.");

  // A run whose own task's schedule is another routine still comments on its own task.
  const draft = await runTask("release.release-notes-draft");
  const plain = await run(l, rhea, () => start(draft), ["task_comment", { body: "Own task, not a check-in." }]);
  expect(plain.out[0]).toContain("commented");
  expect((await l.comments(draft)).map((c) => c.body)).toContain("Own task, not a check-in.");
}, 30_000);

test("the chief of staff's fleet tools: costs, catalog, running a routine on the owner's quoted words, a chat opened on their message", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  const architect = await l.agent("architect");
  await grantCore(l, aiden, "fleet_costs", "fleet_catalog", "fleet_control", "chat_open", "fleet_status");
  await l.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, key, module) values ($1, $2, $3, '0 8 * * *', 'UTC', now() + interval '1 day', 'chief-of-staff.daily-brief', 'chief-of-staff')", [
    l.ws,
    aiden,
    { title: "Prepare daily brief", body: "Brief." },
  ]);
  const chat = await agentTask(l, aiden, { title: "chat" });
  await l.settled(chat);
  await l.q("update core.agents set chat_task = $2 where id = $1", [aiden, chat]);
  const say = async (body: string) => {
    const runs = (await l.attempts(chat)).length;
    const id = await l.tx((x) => comment(x, chat, { body, by: l.owner }));
    await l.settled(chat, runs + 1);
    // A scripted box settles no spend; its reserved envelope would otherwise count toward the standing chat's cap.
    await l.q("update core.spend set status = 'settled', cost_usd = 0 where status = 'reserved' and component = 'sandbox'");
    return id;
  };
  const brief = await say("run the daily brief now please");
  const build = await say("build me an agent that watches our status page");
  await say("Don't trigger the daily brief tonight");
  const r = await run(
    l,
    aiden,
    () => l.tx((x) => comment(x, chat, { body: "go", by: l.owner })).then(() => chat),
    ["fleet_costs", { days: 3 }],
    ["fleet_catalog", { section: "agents", query: "chief" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief now" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief now" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "run the daily brief twice" }],
    ["chat_open", { comment: build, agent: "architect" }],
    ["chat_open", { comment: brief, agent: "chief-of-staff" }],
    ["fleet_status", {}],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "the daily brief, as usual" }],
    ["fleet_control", { action: "run_routine", routine: "daily brief", quote: "trigger the daily brief tonight" }],
  );
  expect(r.out[0]).toContain('"agent":"chief-of-staff"');
  expect(r.out[1]).toContain("chief-of-staff.daily-brief");
  expect(r.out[2]).toContain("runs now as task #");
  // One message runs it once; words the owner never wrote run nothing.
  expect(r.out[3]).toContain("already");
  expect(r.out[4]).toContain("not_quoted");
  r.out.splice(3, 1);
  expect(r.out[4]).toContain("opened architect's chat");
  const archChat = TaskId.parse((await l.q("select chat_task from core.agents where id = $1", [architect]))[0]?.chat_task);
  expect((await l.q("select author, authority from core.comments where task_id = $1", [archChat]))[0]).toEqual({ author: l.owner, authority: "owner" });
  expect(r.out[5]).toContain("unknown_agent");
  expect(r.out[6]).toContain("unarmed");
  // A refusal or a mention is no request to run it.
  expect(r.out[7]).toContain("not_a_request");
  // Nor is a request cut out of the owner's refusal.
  expect(r.out[8]).toContain("not_quoted");
}, 60_000);

test("words older than two hours never act now", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await l.agent("architect");
  await grantCore(l, aiden, "chat_open");
  const chat = await agentTask(l, aiden, { title: "chat" });
  await l.settled(chat);
  await l.q("update core.agents set chat_task = $2 where id = $1", [aiden, chat]);
  const old = await l.tx((x) => comment(x, chat, { body: "build me an agent", by: l.owner }));
  await l.settled(chat, 2);
  await l.q("update core.comments set at = now() - interval '3 hours' where id = $1", [old]);
  const r = await run(l, aiden, () => l.tx((x) => comment(x, chat, { body: "go", by: l.owner })).then(() => chat), ["chat_open", { comment: old, agent: "architect" }]);
  expect(r.out[0]).toContain("too_old");
}, 30_000);

test("the daily brief's Still open: fleet_status lists the owner's idle tasks, task_snooze snoozes one on Home and it leaves the list", async () => {
  const l = (w = await fresh());
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_status", "task_snooze");
  const idle = await ownerTask(l, "Reply to the auditor");
  await l.q("update core.tasks set updated_at = now() - interval '3 days' where id = $1", [idle]);
  const n = await numberOf(l, idle);
  const agents = await agentTask(l, await l.agent("other"));
  const r = await run(l, aiden, () => agentTask(l, aiden, { title: "brief" }), ["fleet_status", {}], ["task_snooze", { task: n, days: 7 }], ["fleet_status", {}], ["task_snooze", { task: await numberOf(l, agents) }]);
  expect(r.out[0]).toContain("Reply to the auditor");
  expect(r.out[1]).toContain(`task #${n} is snoozed until`);
  expect(await l.q("select ref from core.snoozes where user_id = $1", [l.ownerId])).toEqual([{ ref: `task:${idle}` }]);
  expect(r.out[2]).not.toContain("Reply to the auditor");
  expect(r.out[3]).toContain("owner_task_only");
}, 30_000);

test("Open Loops' sweep: it joins the owner's task, drafts on its part, hands the part back, and the owner's reply there wakes it", async () => {
  const l = (w = await fresh());
  const loops = await l.agent("open-loops");
  const owners = await ownerTask(l, "Waiting on Dana's numbers");
  const n = await numberOf(l, owners);
  const sweep = await run(l, loops, () => agentTask(l, loops, { title: "sweep" }), ["task_join", { parent: n, title: "Chasing: Dana, numbers", body: "I track Dana's reply." }]);
  const part = TaskId.parse((await l.q("select id from core.tasks where parent_id = $1", [owners]))[0]?.id);
  expect(sweep.out[0]).toContain(`#${await numberOf(l, part)}`);
  const next = await run(
    l,
    loops,
    () => agentTask(l, loops, { title: "sweep 2" }),
    ["task_comment", { task: await numberOf(l, part), body: "Draft: Hi Dana, any update on the numbers?" }],
    ["task_handoff", { task: await numberOf(l, part), comment: "A chase to Dana is drafted: send or edit it." }],
    ["task_handoff", { task: n, comment: "not mine" }],
  );
  expect(next.out[1]).toContain("waits for the owner's reply");
  expect(next.out[2]).toContain("not_yours");
  expect((await l.q("select status from core.tasks where id = $1", [part]))[0]?.status).toBe("waiting_owner");
  l.replyAs(loops, { events: answer("Sending it.") });
  await l.tx((x) => comment(x, part, { body: "send", by: l.owner }));
  await l.settled(part, 1);
}, 30_000);


test("fleet_catalog reads a module's setup for chat: its ways first, one way's steps with the redirect filled and no step markers, and nothing for an unknown module", async () => {
  const Flows = z.object({ setup_flows: z.array(z.object({ id: z.string(), label: z.string(), steps: z.array(z.object({ id: z.string(), kind: z.enum(["paste", "choose", "action", "wait"]), title: z.string().optional(), text: z.string().optional(), secret: z.string().optional() }).loose()) })) }).loose();
  const manifestOf = (module: string) => Flows.parse(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../modules", module, "manifest.yaml"), "utf8")));
  const manifest = manifestOf("google");
  const slack = manifestOf("slack");
  const guide: SetupGuidePort = (module) =>
    setupGuide({ flows: (m) => (m === "google" ? manifest.setup_flows : m === "slack" ? slack.setup_flows : undefined), connection: () => "google_workspace", status: async () => ({ signin: { via: "callback", redirect: "https://board.example.test/google/callback" } }) }, module, "board.example.test");
  w = await alone({ setupGuide: guide });
  const l = w;
  const aiden = await l.agent("chief-of-staff");
  await grantCore(l, aiden, "fleet_catalog");
  const r = await run(
    l,
    aiden,
    () => agentTask(l, aiden),
    ["fleet_catalog", { section: "setup", query: "google" }],
    ["fleet_catalog", { section: "setup", query: "google/create" }],
    ["fleet_catalog", { section: "setup", query: "google/nope" }],
    ["fleet_catalog", { section: "setup", query: "nothing" }],
    ["fleet_catalog", { section: "setup" }],
    ["fleet_catalog", { section: "setup", query: "slack/slack" }],
  );
  // The ways come first, so Aiden can ask which fits.
  for (const way of ["colleague", "create", "personal"]) expect(r.out[0]).toContain(`- ${way}:`);
  expect(r.out[0]).not.toContain("Web application");
  // One way's steps: the board's redirect address is in the text, the step markers are gone, pasting stays on the board.
  expect(r.out[1]).toContain("`https://board.example.test/google/callback`");
  // One address, from the steps; the line after it only says the page shows the right one for the host the owner is on.
  expect(r.out[1]?.match(/board\.example\.test\/google\/callback/g)).toHaveLength(1);
  expect(r.out[1]).toContain("the setup page shows the one for the address the owner opened the Board at");
  expect(r.out[1]).toContain("Web application");
  expect(r.out[1]).not.toMatch(/\{#[a-z_]+\}|\{redirect_url\}/);
  expect(r.out[1]).toContain("#/connections/setup/google?flow=create");
  expect(r.out[2]).toContain("unknown_way");
  expect(r.out[3]).toContain("unknown_module");
  expect(r.out[4]).toContain("need_module");
  // An action step is a button on the board's setup page, said so.
  expect(r.out[5]).toContain("Create the app (action, a button the owner presses on the board's setup page)");
}, 30_000);

test("task_list holds up to 200 tasks and pages with a cursor; task_get shows markers that task_search finds", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const nums: number[] = [];
  let marked: TaskId | undefined;
  for (let k = 0; k < 130; k++) {
    const id = await l.tx((x) => createTask(x, { title: `Chore ${k} ${"x".repeat(60)}`, assignee: { user: l.ownerId }, by: l.owner, authority: "owner", ...(k === 0 ? { markers: ["source:security:floor:abc"] } : {}) }));
    if (k === 0) marked = id;
    nums.push(await numberOf(l, id));
  }
  const first = Math.max(...nums);
  const { out } = await run(l, rhea, () => agentTask(l, rhea), ["task_list", {}], ["task_list", { limit: 3 }], ["task_get", { task: await numberOf(l, marked!) }], ["task_search", { marker: "source:security:floor:abc" }], ["task_list", { cursor: "nope" }]);
  // The default holds 100 of the newest, in pages of about 4,000 characters, the page naming where the next starts.
  expect(out[0]).toContain(`#${first + 1}`);
  expect(out[0]).toMatch(/More: call again with cursor \d+\.\d+ for the next page/);
  expect(out[1]?.split("\n").filter((x) => x.startsWith("#")).length).toBe(3);
  expect(out[1]).toContain("holds more than its limit");
  expect(out[2]).toContain("Markers: source:security:floor:abc");
  expect(out[3]).toContain(`#${await numberOf(l, marked!)}`);
  expect(out[4]).toContain("not one from a task_list");

  // Paging reaches exactly `limit` tasks, each once.
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = await run(l, rhea, () => agentTask(l, rhea), ["task_list", { limit: 120, ...(cursor ? { cursor } : {}) }]);
    for (const m of r.out[0]!.matchAll(/^#(\d+) /gm)) seen.add(m[1]!);
    cursor = /cursor (\d+\.\d+)/.exec(r.out[0]!)?.[1];
    if (!cursor) break;
  }
  expect(seen.size).toBe(120);
}, 120_000);
