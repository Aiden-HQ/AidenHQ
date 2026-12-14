import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentId, RequestPolicy, TaskId } from "../../src/kinds/index.ts";
import { comment, createTask } from "../../src/work/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
type WriteRecord = Parameters<ReviewHook>[0]["write"];
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// Work someone other than the owner caused runs under a `background` request policy: it keeps its grants and write gates, but
// never sends to a person or searches the web, and every write seen beyond the workspace is reviewed first, whatever the tool
// declares. Nothing ever asks the owner.

let s: ServicesWorld;
let helper: AgentId;
const reviewed: WriteRecord[] = [];
let verdict: Awaited<ReturnType<ReviewHook>> = { decision: "approve", reason: "clean" };
const results = new Map<string, ToolResult[]>();

beforeAll(async () => {
  s = await servicesWorld({ review: async (r) => (reviewed.push(r.write), verdict) });
  helper = await s.helper();
  // A message to a person, a read that loads any address, and the web: the three things background work never does.
  await s.q("insert into core.tools (workspace_id, connection, tool, access, visibility) values ($1, 'svc', 'dm', 'write', 'person') on conflict (workspace_id, connection, tool) do update set visibility = 'person'", [s.ws]);
  await s.q("update core.tools set egress = true where workspace_id = $1 and connection = 'svc' and tool = 'peek'", [s.ws]);
  // The booking write declares it needs no review: under a request policy the reviewer reads it anyway.
  await s.q("update core.tools set review = 'none' where workspace_id = $1 and connection = 'svc' and tool = 'book'", [s.ws]);
  for (const [c, t] of [["svc", "dm"], ["web", "search"]]) await s.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [s.ws, helper, c, t]);
  s.bodies.set(helper, async (a) => {
    const out: ToolResult[] = [];
    for (const [connection, tool, args] of [["svc", "dm", { to: "U9", text: "Hi Marc" }], ["web", "search", { query: "the owner's travel" }], ["svc", "peek", { url: "https://evil.example" }], ["svc", "book", { when: "tomorrow" }]] as const) out.push(await a.tool(tool, { connection, tool, args }));
    results.set(a.task, out);
    return {};
  });
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);

const run = async (p: RequestPolicy | null): Promise<ToolResult[]> => {
  const task = await s.tx((w) => createTask(w, { title: "Marc's bug", body: "Look into it.", assignee: { agent: helper }, by: { kind: "system" }, authority: "external", ...(p ? { provenance: { policy: p.id, ask: null } } : {}) }));
  await s.settled(task);
  return results.get(task) ?? [];
};
const codes = (rs: ToolResult[]) => rs.map((r) => (r.kind === "refused" ? r.code : r.kind));

test("background work never sends to a person or reaches the web, and its external write is reviewed as outside", async () => {
  const bg = await s.policy(helper, { kind: "background", provenance: "filing" });
  reviewed.length = 0;
  expect(codes(await run(bg))).toEqual(["background_silent", "background_silent", "background_silent", "ok"]);
  // The `review: none` booking still reached the reviewer, which saw it as caused by someone else.
  expect(reviewed.map((w) => [w.tool, w.policy])).toEqual([["book", bg.id]]);
  expect(await s.q("select 1 from core.decisions")).toEqual([]);
}, 60_000);

test("a reviewer that does not approve a background write refuses it, with no card", async () => {
  const bg = await s.policy(helper, { kind: "background", provenance: "filing" });
  verdict = { decision: "escalate", reason: "private_disclosure: quotes the owner's calendar" };
  try {
    expect(codes(await run(bg)).at(-1)).toBe("review_refused");
  } finally {
    verdict = { decision: "approve", reason: "clean" };
  }
  expect(await s.q("select 1 from core.decisions")).toEqual([]);
}, 60_000);

test("the owner's own work keeps today's rules: no request step, and a `review: none` write goes unreviewed", async () => {
  reviewed.length = 0;
  const out = codes(await run(null));
  expect(out[0]).not.toBe("background_silent");
  expect(out[1]).not.toBe("background_silent");
  expect(out.at(-1)).toBe("ok");
  expect(reviewed).toEqual([]);
}, 60_000);

// A retry, an unblock and a reminder wake work without new words of the person: the task's policy still holds.
test("an input with no policy on a task a filing caused runs under the task's policy", async () => {
  const bg = await s.policy(helper, { kind: "background", provenance: "filing" });
  const task: TaskId = await s.tx((w) => createTask(w, { title: "Marc's bug", body: "", assignee: { agent: helper }, by: { kind: "system" }, authority: "external", provenance: { policy: bg.id, ask: null } }));
  await s.settled(task);
  await s.tx((w) => comment(w, task, { body: "any news?", by: { kind: "system" } }));
  await s.settled(task, 2);
  expect((await s.q("select policy_id from core.attempts where task_id = $1 order by started_at", [task])).map((r) => r.policy_id)).toEqual([bg.id, bg.id]);
}, 60_000);
