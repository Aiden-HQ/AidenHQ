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

const never = () => new Promise<never>(() => undefined);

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

  // Mine: the owner's own tasks in every bucket, one carried over, two of them labelled for Home's cards.
  const mine: [string, string, string[]?][] = [
    ["Review the Q1 hiring plan", "triage"],
    ["Reply to Dana about the offsite", "triage", ["needs-response"]],
    ["Approve the design budget", "today"],
    ["Prepare the board update", "today"],
    ["Call the accountant", "tomorrow"],
    ["Renew the office lease", "later"],
    ["Legal review of the vendor contract", "later", ["waiting-on"]],
    ["Read the security audit", "backlog"],
  ];
  for (const [title, bucket, labels] of mine) await post("/api/tasks", { title, assignee: "me", bucket, ...(labels ? { labels } : {}) });

  // Delegated: one task in each lane.
  w.bodies.set(engineer, never); // working: the run never ends while the dev loop runs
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

  await sleep(500);
}
