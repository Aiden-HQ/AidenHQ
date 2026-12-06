// Neutral fixtures for the Board's dev loop (`bun run dev:board`): Alex at Acme, a small team, and work in every state the
// Board shows. Everything goes through the core's own entries or the Board's routes, so the shapes are the real ones.
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { TaskId } from "../src/kinds/index.ts";
import { close, createAgent, createTask, recur, type AttemptCtx } from "../src/work/index.ts";
import type { World } from "../test/fixture.ts";

export const STATES = ["fresh", "empty", "full"] as const;
type State = (typeof STATES)[number];
type Post = (path: string, body: unknown) => Promise<unknown>;


export async function seedBoard(w: World, state: State, post: Post) {
  const agent = (key: string, name: string, model = "~deepseek/deepseek-flash-latest") => w.tx((x) => createAgent(x, { key, name, model }));
  const aiden = await agent("chief-of-staff", "Aiden");
  // Aiden's standing chat, as setup gives the front agent one: Ask Aiden's composer needs it in every state.
  const chat = await w.task(aiden, { title: "Chat with Aiden" });
  await w.q("update core.agents set chat_task = $2 where id = $1", [aiden, chat]);
  if (state === "fresh") return;
  const researcher = await agent("assistant", "Researcher");
  const intake = await agent("inbox-agent", "Intake");
  const engineer = await agent("engineer", "Engineer", "~openai/gpt-sol-latest");
  const scout = await agent("scout", "Scout");
  if (state === "empty") return;

  // Mine: the owner's own tasks in every bucket, in two projects, some labelled (coloured below) for Home's cards.
  await w.q("insert into core.projects (workspace_id, name) values ($1, 'Launch'), ($1, 'Hiring') on conflict do nothing", [w.ws]);
  const mine: [string, string, { labels?: string[]; project?: string }?][] = [
    ["Review the Q1 hiring plan", "triage", { project: "Hiring" }],
    ["Reply to Dana about the offsite", "triage", { labels: ["needs-response"] }],
    ["Approve the design budget", "today", { project: "Launch", labels: ["finance"] }],
    ["Prepare the board update", "today", { project: "Launch" }],
    ["Draft the launch checklist", "today"],
    ["Call the accountant", "tomorrow", { labels: ["finance"] }],
    ["Renew the office lease", "later"],
    ["Legal review of the vendor contract", "later", { labels: ["waiting-on"], project: "Launch" }],
    ["Read the security audit", "backlog"],
    ["Schedule the Q1 interviews", "tomorrow", { project: "Hiring" }],
  ];
  for (const [title, bucket, extra] of mine) await post("/api/tasks", { title, assignee: "me", bucket, ...extra });
  for (const [name, color] of [["needs-response", "orange"], ["finance", "green"], ["waiting-on", "purple"]] as const) await w.q("update core.labels set color = $2 where workspace_id = $1 and name = $3", [w.ws, color, name]);
  // "Approve the design budget" has sat in Today for a week: Home shows it as carried over.
  await w.q("update core.tasks set bucket_since = current_date - 8 where workspace_id = $1 and title = 'Approve the design budget'", [w.ws]);

  // Delegated: one task in each lane.
  // Working: the run keeps its lease while the dev loop runs (a run that stops heartbeating is terminated).
  w.bodies.set(engineer, async (a: AttemptCtx) => {
    for (;;) {
      await a.heartbeat();
      await sleep(10_000);
    }
  });
  await w.task(engineer, { title: "Fix the invoice export timeout" });
  w.bodies.set(scout, async () => Promise.reject(new Error("The search service refused the request (429).")));
  await w.task(scout, { title: "Collect competitor pricing" });
  w.bodies.set(intake, async () => ({ reply: "Filed and labelled the three new support emails.", close: "done" }));
  await w.task(intake, { title: "Triage this morning's support inbox" });
  w.bodies.set(researcher, async () => ({ reply: "Here is what I found, with sources." }));
  const parent = await w.task(researcher, { title: "Draft the launch announcement" });
  await w.tx((x) => createTask(x, { title: "Gather customer quotes", assignee: { agent: researcher }, parent, by: w.owner, authority: "owner" }));
  // An ask that waits on the owner.
  await w.tx((x) => createTask(x, {
    title: "Which vendor should we shortlist?",
    assignee: { agent: researcher },
    by: w.owner,
    authority: "owner",
    waiting: { kind: "reply", run: "seed-ask", wait: "o:reply:seed", requester: { kind: "owner" } },
  }));

  // A destructive write the reviewer escalates: a pending card on Home.
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'gmail', 'delete_thread', 'destructive') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gmail', 'delete_thread') on conflict do nothing", [w.ws, aiden]);
  w.bodies.set(aiden, async (a: AttemptCtx) => {
    const [t] = await w.q("select title from core.tasks where id = $1", [a.task]);
    if (/newsletter/i.test(String(t?.title))) await a.tool("delete_thread", { connection: "gmail", tool: "delete_thread", args: { thread: "Weekly newsletter from Example News" } });
    return { reply: "On it." };
  });
  await w.task(aiden, { title: "Clean up the newsletter threads" });

  // Schedules.
  const brief = await w.task(aiden, { title: "Morning brief" });
  await w.tx((x) => recur(x, brief, { cron: "0 8 * * 1-5", tz: "Europe/London", by: w.owner }));
  const digest = await w.task(researcher, { title: "Weekly competitor digest" });
  await w.tx((x) => recur(x, digest, { cron: "0 9 * * 1", tz: "Europe/London", by: w.owner }));

  // A finished owner task for Since and Done.
  const done = z.object({ id: TaskId }).parse(await post("/api/tasks", { title: "Send the signed NDA", assignee: "me", bucket: "today" }));
  await w.tx((x) => close(x, done.id, "done", w.owner));

  // Outside systems in each state the Connections door and the reconnect banner show: one that worked and stopped, one
  // connected, one never connected. Module host rows stand in for the modules a real install loads.
  for (const m of ["github", "slack", "notion"]) await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'dev', 'loaded') on conflict do nothing", [w.ws, m]);
  const conn = (name: string, status: string, lastOk: string | null) =>
    w.q("insert into core.connections (workspace_id, name, module, transport, status, last_ok_at, connected_at) values ($1, $2, $2, '{\"kind\":\"mcp\"}', $3, $4::timestamptz, $4::timestamptz) on conflict do nothing", [w.ws, name, status, lastOk]);
  // Setup is finished in the full state (no after-setup runner runs in the dev loop).
  await w.q("update core.workspaces set onboarded_at = now() where id = $1", [w.ws]);
  // The model provider is connected in the full state, so Get started reads as done (the fresh state shows it).
  await w.q("update core.connections set status = 'connected', last_ok_at = now(), connected_at = now() where workspace_id = $1 and name = 'openrouter'", [w.ws]);
  await conn("github", "needs_connect", new Date(Date.now() - 2 * 86_400_000).toISOString());
  await conn("slack", "connected", new Date().toISOString());
  await conn("notion", "needs_connect", null);
  await sleep(500);
}
