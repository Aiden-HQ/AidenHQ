import { z } from "zod";
import { startOfDay } from "../notify/index.ts";
import { scopeOf } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptCtx } from "../work/index.ts";
import type { Models } from "../models/index.ts";
import type { ContextDeps } from "./context.ts";
import type { DeployPort, PageFetch, SetupGuidePort, TaskSearch } from "./core-kit.ts";
import type { IsolatedRun } from "./pdf.ts";
import type { BilledCall, ToolEnv } from "./tools.ts";

// What a run's tools act with, read for its attempt: the loop's own run and a Codex box's calls (ADR 0024) build it alike.

export type EnvDeps = Pick<ContextDeps, "prompts" | "skills" | "facts" | "now"> & {
  store: Store;
  models: Models;
  billedCall: BilledCall;
  isolated?: IsolatedRun;
  setupGuide?: SetupGuidePort;
  fetchPage?: PageFetch;
  searchTasks?: TaskSearch;
  deploy?: DeployPort;
};

const AgentRow = z.object({ chat: z.boolean(), models: z.unknown(), skills: z.array(z.string()), standing: z.boolean(), every: z.unknown(), executor: z.object({ model: z.string().optional(), effort: z.string().optional(), provider: z.string().optional() }).nullable() });
export type AgentRow = z.infer<typeof AgentRow>;

export async function runEnv(d: EnvDeps, a: AttemptCtx): Promise<{ row: AgentRow; chat: boolean; standing: boolean; scope: string[] | null; taskSince: Date | undefined; env: ToolEnv }> {
  const { store } = d;
  const row = AgentRow.parse(
    (
      await store.tx((tx) =>
        tx.query(
          `select t.chat_agent is not null as chat, t.executor, (select value from core.settings s where s.workspace_id = $1 and s.key = 'agent_skills_all') as every, g.models, g.skills, (t.chat_agent is not null or exists (select 1 from core.subscriptions s where s.workspace_id = $1 and s.task_id = $3)) as standing
           from core.agents g join core.tasks t on t.workspace_id = g.workspace_id and t.id = $3 where g.workspace_id = $1 and g.id = $2`,
          [a.ws, a.agent, a.task],
        ),
      )
    ).rows[0],
  );
  const chat = row.chat;
  const standing = row.standing === true;
  const scope = await store.tx((tx) => scopeOf(tx, a.ws, a.item));
  const taskSince = standing ? startOfDay(d.now(), d.facts().timezone) : undefined;
  const env: ToolEnv = {
    a,
    store,
    models: d.models,
    prompts: d.prompts,
    skills: d.skills,
    billedCall: d.billedCall,
    facts: d.facts,
    now: d.now,
    agentSkills: [...new Set([...row.skills, ...z.array(z.string()).catch([]).parse(row.every)])],
    chat,
    standing,
    scope,
    ...(taskSince ? { taskSince } : {}),
    ...(d.isolated ? { isolated: d.isolated } : {}),
    ...(d.setupGuide ? { setupGuide: d.setupGuide } : {}),
    ...(d.fetchPage ? { fetchPage: d.fetchPage } : {}),
    ...(d.searchTasks ? { searchTasks: d.searchTasks } : {}),
    ...(d.deploy ? { deploy: d.deploy } : {}),
    counters: { created: 0, advice: 0 },
  };
  return { row, chat, standing, scope, taskSince, env };
}
