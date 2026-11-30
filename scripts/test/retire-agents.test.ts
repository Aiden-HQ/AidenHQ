// No open task stays held by an agent that is gone: setup terminates an agent no longer configured, and every open task a
// terminated agent holds (now or from an earlier retirement) moves to backlog under its successor, with one triage task each.
import assert from "node:assert/strict";
import { test } from "node:test";
import { carryRetiredLogs, logTaskIds, retireUnconfigured } from "../retire-agents.ts";

const companyId = "co-1";

/** A fake board over a company's agents and issues (its agent list leaves out terminated ones, as Paperclip's does). */
function fakeBoard({ agents, issues = [], failPatch = new Set() }) {
  const calls = [];
  const rows = issues.map((i) => ({ ...i }));
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    const url = new URL(path, "http://board");
    if (method === "GET" && url.pathname === `/api/companies/${companyId}/agents`) return { json: agents.filter((a) => a.status !== "terminated") };
    if (method === "GET" && url.pathname === `/api/companies/${companyId}/routines`) return { json: [] };
    if (method === "GET" && /^\/api\/agents\/[^/]+$/.test(url.pathname)) return { json: agents.find((a) => a.id === url.pathname.split("/").pop()) };
    if (method === "GET" && url.pathname === `/api/companies/${companyId}/issues`) {
      const status = (url.searchParams.get("status") ?? "").split(",");
      const assignee = url.searchParams.get("assigneeAgentId");
      return { json: rows.filter((i) => status.includes(i.status) && (!assignee || i.assigneeAgentId === assignee)) };
    }
    if (method === "PATCH" && /^\/api\/issues\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split("/").pop();
      if (failPatch.has(id)) throw new Error(`PATCH ${path} → 500`);
      Object.assign(rows.find((i) => i.id === id), body);
      return { json: rows.find((i) => i.id === id) };
    }
    if (method === "POST" && url.pathname === `/api/companies/${companyId}/issues`) { rows.push({ id: `new-${rows.length}`, ...body }); return { json: {} }; }
    if (method === "POST" && /^\/api\/agents\/[^/]+\/terminate$/.test(url.pathname)) { agents.find((a) => a.id === url.pathname.split("/")[3]).status = "terminated"; return { json: {} }; }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { api, calls, rows };
}

const agent = (id, key, extra = {}) => ({ id, name: key, status: "idle", metadata: { setupKey: `aidenhq:${key}`, ...extra } });
const issue = (id, status, assigneeAgentId) => ({ id, identifier: id.toUpperCase(), title: `task ${id}`, status, assigneeAgentId, assigneeUserId: null });
const cfg = { agents: { "chief-of-staff": { roles: ["kernel.fleet-admin"] }, "fleet-steward": { roles: ["kernel.fleet-audit"] } }, routines: {} };
const run = (board) => retireUnconfigured({ api: board.api, companyId, cfg, step: () => {} });
const filed = (board) => board.calls.filter((c) => c.method === "POST" && c.path === `/api/companies/${companyId}/issues`);

test("a retired agent's open tasks go to the chief of staff's backlog in one move each, with one triage task; a second run does nothing", async () => {
  const cos = agent("a-cos", "chief-of-staff"), steward = agent("a-steward", "fleet-steward");
  const old = agent("a-old", "platform-engineer"); // no longer configured: retired by this run
  const gone = { ...agent("a-gone", "fleet-ops"), status: "terminated" }; // retired by an earlier run that left its tasks
  const board = fakeBoard({ agents: [cos, steward, old, gone], issues: [issue("i1", "in_review", "a-old"), issue("i2", "blocked", "a-old"), issue("i3", "todo", "a-gone"), issue("i4", "done", "a-old"), issue("i5", "todo", "a-steward")] });
  await run(board);

  assert.ok(board.calls.some((c) => c.path === "/api/agents/a-old/terminate"));
  const patches = board.calls.filter((c) => c.method === "PATCH");
  assert.deepEqual(patches.map((c) => c.path), ["/api/issues/i1", "/api/issues/i2", "/api/issues/i3"], "done tasks and live agents' tasks stay");
  for (const p of patches) assert.deepEqual(p.body, { status: "backlog", assigneeAgentId: "a-cos", assigneeUserId: null });
  assert.ok(!board.calls.some((c) => c.path.endsWith("/comments")), "no comment: on a blocked task it would wake the holder");
  const [triage, ...more] = filed(board);
  assert.equal(more.length, 0, "one triage task per successor");
  assert.equal(triage.body.assigneeAgentId, "a-cos");
  assert.equal(triage.body.status, "todo");
  for (const id of ["I1", "I2", "I3"]) assert.match(triage.body.description, new RegExp(`- ${id}: task ${id.toLowerCase()}`));

  const before = board.calls.length;
  await run(board);
  assert.ok(!board.calls.slice(before).some((c) => c.method === "PATCH" || c.method === "POST"), "nothing moves or is filed again");
});

// The grants table's log tasks (a chat_task, review_log, the shared fleet_issues) are never re-homed: the kernel refuses every
// status or patch write on one (task-scope.ts, cp.ts), so a triage task could only strand it. A retired agent's own chat task
// is cancelled as the owner instead, and the shared review and Fleet issues logs are left alone.
test("a retired agent's chat task is cancelled, not re-homed; the shared logs are untouched; ordinary tasks still move", async () => {
  const cos = agent("a-cos", "chief-of-staff");
  const old = { ...agent("a-old", "fleet-ops"), status: "terminated" };
  const board = fakeBoard({
    agents: [cos, old],
    issues: [
      issue("i-chat", "backlog", "a-old"),
      issue("i-review", "in_progress", "a-old"),
      issue("i-fleet", "blocked", "a-old"),
      issue("i-work", "todo", "a-old"),
    ],
  });
  const grants = { agents: { "a-old": { key: "fleet-ops", chat_task: "i-chat", review_log: "i-review" } }, fleet_issues: "I-FLEET" };
  const steps: string[] = [];
  await retireUnconfigured({ api: board.api, companyId, cfg, grants, step: (m: string) => steps.push(m) });

  const patches = board.calls.filter((c) => c.method === "PATCH").map((c) => ({ path: c.path, body: c.body }));
  assert.deepEqual(patches, [
    { path: "/api/issues/i-chat", body: { status: "cancelled" } },
    { path: "/api/issues/i-work", body: { status: "backlog", assigneeAgentId: "a-cos", assigneeUserId: null } },
  ], "the chat task is cancelled and only the ordinary task is moved");
  assert.equal(board.rows.find((r) => r.id === "i-chat")!.status, "cancelled");
  assert.equal(board.rows.find((r) => r.id === "i-review")!.status, "in_progress", "the review log stays where it is");
  assert.equal(board.rows.find((r) => r.id === "i-fleet")!.status, "blocked", "the Fleet issues log stays where it is");

  const [triage] = filed(board);
  assert.ok(triage, "one triage task for the one task that moved");
  assert.match(triage.body.description, /- I-WORK: task i-work/);
  for (const id of ["I-CHAT", "I-REVIEW", "I-FLEET"]) assert.doesNotMatch(triage.body.description, new RegExp(`- ${id}:`), `${id} is not listed for triage`);
  assert.equal(triage.body.title, "Triage 1 task from retired agents");
  assert.ok(steps.some((s) => /Cancelled I-CHAT/.test(s)), "the cancel is logged");
});

// writeGrants drops a retired agent's entry, so setup hands the sweep the table from before and after the write. Either one
// naming the chat task is enough to cancel it (never re-home it) and to leave the review log alone.
test("a chat task and review log named only by the grants table before the write are still skipped and cancelled", async () => {
  const cos = agent("a-cos", "chief-of-staff");
  const old = { ...agent("a-old", "fleet-ops"), status: "terminated" };
  const board = fakeBoard({ agents: [cos, old], issues: [issue("i-chat", "backlog", "a-old"), issue("i-review", "blocked", "a-old"), issue("i-work", "todo", "a-old")] });
  const grants = { agents: { "a-old": { key: "fleet-ops", chat_task: "i-chat", review_log: "i-review" } }, fleet_issues: "I-FLEET" };
  await retireUnconfigured({ api: board.api, companyId, cfg, grants, step: () => {} });

  const patches = board.calls.filter((c) => c.method === "PATCH").map((c) => ({ path: c.path, body: c.body }));
  assert.deepEqual(patches, [
    { path: "/api/issues/i-chat", body: { status: "cancelled" } },
    { path: "/api/issues/i-work", body: { status: "backlog", assigneeAgentId: "a-cos", assigneeUserId: null } },
  ]);
  assert.equal(board.rows.find((r) => r.id === "i-review")!.status, "blocked");
  const [triage] = filed(board);
  assert.doesNotMatch(triage.body.description, /I-CHAT|I-REVIEW/);
});

// writeGrants drops a retired agent's entry, so setup carries its log tasks into the table's `retired_logs`. The next setup
// then still knows them: the sweep skips the shared review log and retries a chat cancellation that failed.
test("carryRetiredLogs keeps a retired agent's log tasks and only those", () => {
  const retired = carryRetiredLogs(
    { agents: { "a-old": { chat_task: "i-chat", review_log: "i-review" }, "a-live": { chat_task: "i-live-chat" } }, retired_logs: { chat_task: ["i-earlier"], review_log: [] } },
    new Set(["a-live"]),
  );
  assert.deepEqual(retired, { chat_task: ["i-earlier", "i-chat"], review_log: ["i-review"] });
  const logs = logTaskIds({ agents: { "a-live": { chat_task: "i-live-chat" } }, fleet_issues: "I-FLEET", retired_logs: retired });
  assert.ok(logs.chat.has("i-chat"), "the retired chat task is still named");
  assert.ok(logs.shared.has("i-review"), "the retired review log is still named");
  assert.ok(logs.shared.has("I-FLEET"), "the Fleet issues log is still named");
  assert.ok(logs.chat.has("i-live-chat"), "a live agent's chat task is named too; the sweep only looks at stranded rows");
});

// The next setup's table has no entry for the retired agent: only `retired_logs` names its chat task and review log. The
// sweep still cancels the chat task and leaves the review and Fleet logs alone; the ordinary task still moves.
test("a later setup run skips and cancels the log tasks named only in retired_logs", async () => {
  const cos = agent("a-cos", "chief-of-staff");
  const old = { ...agent("a-old", "fleet-ops"), status: "terminated" };
  const board = fakeBoard({ agents: [cos, old], issues: [issue("i-chat", "backlog", "a-old"), issue("i-review", "blocked", "a-old"), issue("i-fleet", "in_progress", "a-old"), issue("i-work", "todo", "a-old")] });
  const grants = { agents: {}, fleet_issues: "I-FLEET", retired_logs: { chat_task: ["i-chat"], review_log: ["i-review"] } };
  await retireUnconfigured({ api: board.api, companyId, cfg, grants, step: () => {} });

  const patches = board.calls.filter((c) => c.method === "PATCH").map((c) => ({ path: c.path, body: c.body }));
  assert.deepEqual(patches, [
    { path: "/api/issues/i-chat", body: { status: "cancelled" } },
    { path: "/api/issues/i-work", body: { status: "backlog", assigneeAgentId: "a-cos", assigneeUserId: null } },
  ]);
  assert.equal(board.rows.find((r) => r.id === "i-review")!.status, "blocked");
  assert.equal(board.rows.find((r) => r.id === "i-fleet")!.status, "in_progress");
  const [triage] = filed(board);
  assert.match(triage.body.description, /- I-WORK: task i-work/);
  assert.doesNotMatch(triage.body.description, /I-CHAT|I-REVIEW|I-FLEET/);
});
