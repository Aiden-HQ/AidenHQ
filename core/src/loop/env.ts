import { z } from "zod";
import { startOfDay } from "../notify/index.ts";
import { scopeOf } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { ProofSpec, type AttemptCtx, type ModuleGate } from "../work/index.ts";
import { AgentModels, ModelError, type Models, type Role } from "../models/index.ts";
import type { ContextDeps } from "./context.ts";
import type { FilingGate, RunLogPort } from "../sandbox/index.ts";
import type { DeployPort, LinkedState, PageFetch, SetupGuidePort, TaskSearch } from "./core-kit.ts";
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
  linkedState?: LinkedState;
  filing?: FilingGate;
  runLog?: RunLogPort;
  fleet?: ModuleGate;
};

const AgentRow = z.object({ chat: z.boolean(), models: z.unknown(), model: z.string(), effort: z.string().nullable(), skills: z.array(z.string()), standing: z.boolean(), every: z.unknown(), executor: z.object({ model: z.string().optional(), effort: z.string().optional(), provider: z.string().optional(), proof: ProofSpec.optional() }).nullable() });
export type AgentRow = z.infer<typeof AgentRow>;

export async function runEnv(d: EnvDeps, a: AttemptCtx): Promise<{ row: AgentRow; chat: boolean; standing: boolean; scope: string[] | null; taskSince: Date | undefined; env: ToolEnv }> {
  const { store } = d;
  const row = AgentRow.parse(
    (
      await store.tx((tx) =>
        tx.query(
          `select t.chat_agent is not null as chat, t.executor, (select value from core.settings s where s.workspace_id = $1 and s.key = 'agent_skills_all') as every, g.models, g.model, g.effort, g.skills, (t.chat_agent is not null or exists (select 1 from core.subscriptions s where s.workspace_id = $1 and s.task_id = $3)) as standing
           from core.agents g join core.tasks t on t.workspace_id = g.workspace_id and t.id = $3 where g.workspace_id = $1 and g.id = $2`,
          [a.ws, a.agent, a.task],
        ),
      )
    ).rows[0],
  );
  const chat = row.chat;
  const role: Role = chat ? "chat" : "default";
  row.models = declared(d.models, row, role);
  // A task's model given as a role (a routine's `model: role:…`) runs that role's pick on the provider in use.
  // A role no provider knows (a misspelt routine `model`) is said in the log and the agent's own pick runs.
  // A release proof's route is its own (an unavailable one is its verdict): never resolved here.
  if (row.executor?.model?.startsWith("role:") && !row.executor.proof) {
    try {
      const r = d.models.resolve(row.executor.model);
      row.executor = { ...row.executor, model: r.model, effort: row.executor.effort ?? r.effort };
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      console.error(`loop: the task's model ${String(row.executor.model).slice(0, 60)} is not run (${err.message}): the agent's pick runs`);
      row.executor = null;
    }
  }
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
    ...(d.linkedState ? { linkedState: d.linkedState } : {}),
    ...(d.filing ? { filing: d.filing } : {}),
    ...(d.runLog ? { runLog: d.runLog } : {}),
    ...(d.fleet ? { fleet: d.fleet } : {}),
    counters: { created: 0, advice: 0 },
  };
  return { row, chat, standing, scope, taskSince, env };
}

// The agent's declared model and effort (its manifest's `model` and `effort`) stand where it has no pick of its own on the
// provider in use, as legacy's admission ran them: a role is that provider's pick for it, a model id is OpenRouter's. A
// declared id another provider runs, or one the provider doesn't list (said in the log), leaves the role's model at the
// declared effort.
function declared(models: Models, row: AgentRow, role: Role): AgentModels {
  const own = AgentModels.parse(row.models ?? {});
  const p = models.provider();
  const id = (row.model.trim() || "role:default").replace(/^openrouter\//, "");
  // A literal model id is OpenRouter's: on another provider only the declared effort applies, to the role's pick.
  const rolePick = id === "role:default" || (!id.startsWith("role:") && p !== "openrouter");
  if (own[p] || (rolePick && !row.effort)) return own;
  const pick = (want: string) => {
    const base = models.resolve(want);
    const picks = { ...own, [p]: { model: base.model, effort: row.effort || base.effort } };
    // Listed by the provider now, as the loop will ask.
    models.resolveAgent(picks, role);
    return picks;
  };
  try {
    return pick(rolePick ? `role:${role}` : id);
  } catch (err) {
    if (!(err instanceof ModelError)) throw err;
    console.error(`loop: the agent's declared model ${id.slice(0, 120)} is not run (${err.message}): its role's pick runs`);
    // The declared effort still stands on the role's pick.
    if (!row.effort || rolePick) return own;
    try {
      return pick(`role:${role}`);
    } catch (err2) {
      if (!(err2 instanceof ModelError)) throw err2;
      return own;
    }
  }
}
