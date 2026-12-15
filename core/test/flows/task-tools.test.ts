import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { AttemptId } from "../../src/kinds/index.ts";
import { block, close, comment, createTask } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, loopWorld, type LoopWorld } from "../loop-world.ts";
import { tinyPdf } from "../tiny-pdf.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { call, run, ownerTask, agentTask, numberOf, grantCore } from "./task-tools-kit.ts";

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

test("task_schedule refuses an external-authority scoped routine run, and allows the owner's own", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const unsorted = await ownerTask(l, "Book flights");
  const scoped = (authority: "external" | "owner") =>
    l.tx((x) => createTask(x, { title: "scoped run", assignee: { agent: rhea }, by: authority === "owner" ? l.owner : external, authority, tools: ["core.task_schedule"] }));
  const refused = await run(l, rhea, () => scoped("external"), ["task_schedule", { task: await numberOf(l, unsorted), column: "tomorrow", reason: "Dana waits on it" }]);
  expect(refused.out[0]).toContain("needs_owner_authority");
  expect(await l.q("select bucket, plan_on::text from core.tasks where id = $1", [unsorted])).toEqual([{ bucket: null, plan_on: null }]);
  expect(await l.comments(unsorted)).toEqual([]);
  const allowed = await run(l, rhea, () => scoped("owner"), ["task_schedule", { task: await numberOf(l, unsorted), column: "tomorrow", date: "2026-12-20", reason: "Dana waits on it" }]);
  expect(allowed.out[0]).toContain("top of tomorrow");
  expect(await l.q("select bucket, plan_on::text from core.tasks where id = $1", [unsorted])).toEqual([{ bucket: "tomorrow", plan_on: "2026-12-20" }]);
  expect((await l.comments(unsorted)).map((c) => c.body)).toContain("Dana waits on it");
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
  w = await alone({ isolated: (tool, args) => (tools.push(tool), expect(args).toEqual(["-layout", "-enc", "UTF-8", "-", "-"]), { argv: stub, env: {} }) });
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

test("task_handoff on a part of the owner's task is refused while its question notice is pending", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const owners = await ownerTask(l, "Plan the offsite");
  const { task, out } = await run(
    l,
    rhea,
    () => agentTask(l, rhea, { title: "my part", parent: owners, by: { kind: "agent", agent: rhea, attempt: AttemptId.parse("x") }, authority: "owner" }),
    ["notify", { kind: "decision", text: "Which venue?" }],
    ["task_handoff", { comment: "Drafted; send it?" }],
  );
  expect(out[0]).toContain("queued for the owner's channels");
  expect(out[1]).toStartWith("error: notify_limit: A question is already waiting for the owner's answer on this task.");
  expect((await l.comments(task)).map((c) => c.body)).not.toContain("Drafted; send it?");
}, 30_000);

test("ask refuses a whitespace-only question", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const { out } = await run(l, rhea, () => agentTask(l, rhea), ["ask", { question: "  \n\t " }]);
  expect(out[0]).toStartWith("error: schema:");
  expect(out[0]).toContain("question");
}, 30_000);

test("task_handoff refuses a whitespace-only comment", async () => {
  const l = (w = await fresh());
  const rhea = await l.agent("rhea");
  const { out } = await run(l, rhea, () => agentTask(l, rhea), ["task_handoff", { comment: "  \n\t " }]);
  expect(out[0]).toStartWith("error: schema:");
  expect(out[0]).toContain("comment");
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
