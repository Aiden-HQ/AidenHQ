import { type AgentId, type TaskId } from "../../src/kinds/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { comment } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { until } from "../until.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

// The world the running test opened, closed after it.
export const held: { w?: SettingsWorld | undefined } = {};
export async function closeHeld() {
  await held.w?.close();
  held.w = undefined;
}

export type Verdict = Awaited<ReturnType<ReviewHook>>;
// A world whose reviewer answers `verdict` (changeable) and records what it read; `onReview` runs before it answers.
export async function open(o: { verdict?: Verdict["decision"]; ports?: Parameters<typeof settingsWorld>[0] extends infer P ? (P extends { ports?: infer Q } ? Q : never) : never } = {}) {
  const box: { verdict: Verdict["decision"]; seen: unknown[]; onReview?: (() => Promise<void>) | undefined } = { verdict: o.verdict ?? "approve", seen: [] };
  const review: ReviewHook = async (r) => {
    box.seen.push(r.write.args);
    await box.onReview?.();
    return { decision: box.verdict, reason: "checked" };
  };
  const x = await settingsWorld({ review, ...(o.ports ? { ports: o.ports } : {}) });
  held.w = x;
  return { x, box };
}

// An agent holding the three core tools, whose body makes one core call and records its result.
export async function agentWith(x: SettingsWorld, key = "aiden") {
  const agent = await x.agent(key);
  await x.grantTools(agent, "core", ["change_settings", "change_authority", "record_decision"]);
  return agent;
}
export async function call(x: SettingsWorld, agent: AgentId, tool: string, args: unknown, o: { by?: typeof external; authority?: "owner" | "external" } = {}) {
  const results: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("change", { connection: "core", tool, args })), {}));
  const task = await x.task(agent, { ...(o.by ? { by: o.by } : {}), ...(o.authority ? { authority: o.authority } : {}) });
  return { task, results };
}
// The same call made by the run that answers a message on the task (the owner's, unless `by` says whose): its input.
export async function callOn(x: SettingsWorld, agent: AgentId, tool: string, args: unknown, said: string, by?: typeof external, operator?: boolean) {
  const results: ToolResult[] = [];
  x.bodies.set(agent, async () => ({}));
  const task = await x.task(agent, by ? { by, authority: "external" } : {});
  await x.settled(task);
  x.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("change", { connection: "core", tool, args })), {}));
  await x.tx((t) => comment(t, task, { body: said, by: by ?? { kind: "user", user: x.ownerId }, ...(operator ? { operator } : {}) }));
  await x.settled(task, 2);
  return { task, results };
}
export const pendingDecision = (x: SettingsWorld, task: TaskId) =>
  until("a pending decision", async () => (await x.q("select * from core.decisions where state = 'pending' and write_id in (select id from core.writes where task_id = $1)", [task]))[0]);
export const decide = (x: SettingsWorld, dec: { id: string; digest: string }, decision: "approve" | "reject" = "approve") =>
  x.tx((t) => x.core.writes.decide(t.tx, t.ws, dec.id, { digest: dec.digest, decision, by: { user: x.ownerId }, via: "board" }));
export const set = (key: string, value: unknown, base = 0) => ({ subject: { kind: "setting" as const, key }, value, base });

export const ROLES = [
  { module: "aria", key: "aria_working_hours", tool: "aria.aria_configure", value: "9-17" },
  { module: "ship", key: "ship_paused", tool: "ship.ship_configure", value: true },
  { module: "code-review", key: "code_review", tool: "code_review.code_review_configure", value: { repos: {} } },
];
