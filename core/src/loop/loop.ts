import type { Models } from "../models/index.ts";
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
import type { DeployPort, FlowRead, LinkedState, PageFetch, SetupGuidePort, TaskSearch, TaskWaits } from "./core-kit.ts";
import { coreTools, type BilledCall } from "./tools.ts";
import { codexCalls } from "./codex-tools.ts";
import { createCodexBody, type CodexBodyDeps } from "./codex-body.ts";
import { codexPrompt } from "./codex-prompt.ts";
import type { AgentCalls, AgentInbox, AgentRuns } from "../sandbox/index.ts";
import { codexInbox } from "./codex-input.ts";
import type { AttemptCtx } from "../work/index.ts";
import type { AttemptRef } from "../kinds/index.ts";

// What the context reads from the module host, when the core runs one: the loaded modules and their skills.
export type HostPorts = Pick<ContextDeps, "modules" | "skills" | "guides"> & { setupGuide?: SetupGuidePort; flowReport?: FlowRead; waits?: TaskWaits; linkedState?: LinkedState };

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
  // ADR 0024's one switch: `codex` runs every agent as a Codex turn in its computer, wherever the core runs a launcher.
  runtime?: "loop" | "codex";
  // The turn input a Codex run gets; legacy's `buildPrompt` (codex-prompt.ts) unless a test scripts its own.
  codexPrompt?: CodexBodyDeps["prompt"];
};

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
  };
} {
  const stream = d.stream ?? createStream(d.log);
  const tools = coreTools();
  return {
    stream,
    build: ({ store, billing, host, code, deploy, runs }) => {
      const inbox = codexInbox({ store, attests: d.attests, facts: d.facts });
      return {
        body:
          d.runtime === "codex" && runs
            ? createCodexBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, runs, inbox, prompt: d.codexPrompt ?? legacyTurn, ...(deploy ? { deploy } : {}) })
            : createBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, ...(code ? { code } : {}), ...(deploy ? { deploy } : {}) }),
        // The reviewer of destructive writes, billed and replayed like the loop's own calls.
        review: createReviewer({ store, models: d.models, prompts: d.prompts, billedCall: billing.billedCall, dayStart: (now) => startOfDay(now, d.facts().timezone), now: d.now }),
        failedReply,
        agentInbox: inbox,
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
