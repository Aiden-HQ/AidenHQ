import { z } from "zod";
import type { Models, ProviderId } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody } from "../work/index.ts";
import type { CodeSession } from "../sandbox/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import { createBody, startOfDay } from "./body.ts";
import { ACK_AFTER_MS, failedReply } from "./chat.ts";
import type { ContextDeps } from "./context.ts";
import { createReviewer } from "./review.ts";
import type { IsolatedRun } from "./pdf.ts";
import { createStream, type StreamBus } from "./stream.ts";
import type { DeployPort, LinkedState, PageFetch, SetupGuidePort, TaskSearch, TaskWaits } from "./core-kit.ts";
import { coreTools, type BilledCall } from "./tools.ts";
import { codexCalls } from "./codex-tools.ts";
import { AGENT_PROVIDERS, createCodexBody, type CodexBodyDeps } from "./codex-body.ts";
import { codexPrompt } from "./codex-prompt.ts";
import type { AgentCalls, AgentInbox, AgentRuns } from "../sandbox/index.ts";
import { codexInbox } from "./codex-input.ts";
import type { AttemptCtx } from "../work/index.ts";
import type { AttemptRef } from "../kinds/index.ts";

// What the context reads from the module host, when the core runs one: the loaded modules and their skills.
export type HostPorts = Pick<ContextDeps, "modules" | "skills" | "guides"> & { setupGuide?: SetupGuidePort; waits?: TaskWaits; linkedState?: LinkedState };

type LoopDeps = Omit<ContextDeps, "coreTools"> & {
  models: Models;
  // A third of the engine's lease: long model and tool calls heartbeat at this pace.
  heartbeatMs: number;
  ackAfterMs?: number;
  pauseMs?: number;
  stream?: StreamBus;
  // Where untrusted attachments are parsed (the module host's sandbox); without it a PDF reads as having no text.
  isolated?: IsolatedRun;
  // How `web.fetch` reaches the public web (the module host's net policy); without it no page is read.
  fetchPage?: PageFetch;
  searchTasks?: TaskSearch;
  // ADR 0024's one switch: `codex` starts every new attempt as a run in its computer (Codex, or Claude Code on the Claude plan),
  // wherever the core runs a launcher (`runtimeFor`).
  runtime?: Runtime;
  // The turn input a Codex run gets; legacy's `buildPrompt` (codex-prompt.ts) unless a test scripts its own.
  codexPrompt?: CodexBodyDeps["prompt"];
};

export type Runtime = "loop" | "codex";
/** The runtime a new attempt starts on: its computer where the kernel runs one (a launcher) and an agent runs on the provider, else the loop. */
export const runtimeFor = (runtime: Runtime | undefined, computers: boolean, provider: ProviderId): Runtime => (runtime === "codex" && computers && AGENT_PROVIDERS.has(provider) ? "codex" : "loop");

/**
 * The attempt's runtime, recorded the first time it runs: a successor of its work item keeps its predecessor's (it finds the box
 * or session that one started), anything else takes `fresh`. Outside the journal, so an attempt suspended before this was
 * recorded (the migration marked those `loop`) never takes the current pick on its replay.
 */
async function runtimeOf(store: Store, a: Pick<AttemptCtx, "ws" | "attempt">, fresh: Runtime): Promise<Runtime> {
  const { rows } = await store.pool.query(
    `update core.attempts a set runtime = coalesce(a.runtime,
       (select p.runtime from core.attempts p where p.workspace_id = a.workspace_id and p.work_item = a.work_item and p.id <> a.id and p.runtime is not null
        order by p.started_at desc limit 1), $3)
     where a.workspace_id = $1 and a.id = $2 returning a.runtime`,
    [a.ws, a.attempt, fresh],
  );
  return z.enum(["loop", "codex"]).parse(rows[0]?.runtime);
}

// Both forms of legacy's job prompt: the short one a resumed thread gets, and the full one a fresh thread (or a stale one) gets.
const legacyTurn: CodexBodyDeps["prompt"] = (c, o) => {
  const opts = { agentName: o.agentName, taskNumber: o.number, ...(o.held.length ? { notes: o.held } : {}) };
  return { prompt: codexPrompt(c, { ...opts, resumed: true }).prompt, fullPrompt: codexPrompt(c, { ...opts, resumed: false }).fullPrompt };
};

/** One loop for every non-coding agent and owner chat; `build` binds it to the core's store and billing, and to the
 * module host's modules and skills when the core runs one. */
export function createLoop(d: LoopDeps): {
  stream: StreamBus;
  build(x: { store: Store; billing: { billedCall: BilledCall }; host?: HostPorts; code?: CodeSession; deploy?: DeployPort; runs?: AgentRuns }): {
    body: AttemptBody;
    review: ReviewHook;
    failedReply: typeof failedReply;
    // An agent box's MCP calls (ADR 0024), acting as `attempt` makes the attempt that holds the box's work item.
    agentCalls(attempt: (ref: AttemptRef, item: string, sandbox: string) => Promise<AttemptCtx | undefined>): AgentCalls;
    // The comments that reach a Codex run while it runs (ADR 0024).
    agentInbox: AgentInbox;
    // A Codex run's live text, as the owned loop streams its own (ADR 0024).
    agentStream(ref: AttemptRef, delta: string): void;
  };
} {
  const stream = d.stream ?? createStream(d.log);
  const tools = coreTools();
  return {
    stream,
    build: ({ store, billing, host, code, deploy, runs }) => {
      const inbox = codexInbox({ store, attests: d.attests, facts: d.facts });
      const codex = runs ? createCodexBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, runs, inbox, prompt: d.codexPrompt ?? legacyTurn, ...(deploy ? { deploy } : {}) }) : undefined;
      const own = createBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, ...(code ? { code } : {}), ...(deploy ? { deploy } : {}) });
      return {
        // Each attempt runs on the runtime it started on (ADR 0024's switch takes new attempts only).
        body: async (a) => {
          const rt = await runtimeOf(store, a, runtimeFor(d.runtime, codex !== undefined, d.models.provider()));
          if (rt === "loop") return own(a);
          if (!codex) throw new Error("this attempt runs on Codex, and this kernel runs no agent computers");
          return codex(a);
        },
        // The reviewer of destructive writes, billed and replayed like the loop's own calls.
        review: createReviewer({ store, models: d.models, prompts: d.prompts, billedCall: billing.billedCall, dayStart: (now) => startOfDay(now, d.facts().timezone), now: d.now }),
        failedReply,
        agentInbox: inbox,
        agentStream: (ref, delta) => stream.publish(ref, delta),
        agentCalls: (attempt) =>
          codexCalls({
            ...d,
            ...host,
            store,
            billedCall: billing.billedCall,
            ...(deploy ? { deploy } : {}),
            attempt,
          }),
      };
    },
  };
}
