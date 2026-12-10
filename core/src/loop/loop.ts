import { z } from "zod";
import type { Models } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody } from "../work/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import { startOfDay } from "../notify/index.ts";
import { ACK_AFTER_MS, failedReply } from "./chat.ts";
import type { ContextDeps } from "./context.ts";
import { createReviewer } from "./review.ts";
import type { IsolatedRun } from "./pdf.ts";
import { createStream, type StreamBus } from "./stream.ts";
import type { DeployPort, LinkedState, PageFetch, SetupGuidePort, TaskSearch, TaskWaits } from "./core-kit.ts";
import { coreTools, type BilledCall } from "./tools.ts";
import { codexCalls } from "./codex-tools.ts";
import { createCodexBody, settleAsked, type CodexBodyDeps } from "./codex-body.ts";
import { codexPrompt } from "./codex-prompt.ts";
import type { AgentCalls, AgentInbox, AgentRuns, FilingGate } from "../sandbox/index.ts";
import { codexInbox } from "./codex-input.ts";
import { clearNoComputers, raiseNoComputers } from "./no-computers.ts";
import { proofWithoutComputers } from "./proof.ts";
import type { AttemptCtx, ModuleGate } from "../work/index.ts";
import type { AttemptRef } from "../kinds/index.ts";

// What the context reads from the module host, when the core runs one: the loaded modules and their skills.
export type HostPorts = Pick<ContextDeps, "modules" | "skills" | "guides" | "declared"> & { setupGuide?: SetupGuidePort; waits?: TaskWaits; linkedState?: LinkedState; filing?: FilingGate; fleet?: ModuleGate };

type LoopDeps = Omit<ContextDeps, "coreTools"> & {
  models: Models;
  ackAfterMs?: number;
  pauseMs?: number;
  stream?: StreamBus;
  // Where untrusted attachments are parsed (the module host's sandbox); without it a PDF reads as having no text.
  isolated?: IsolatedRun;
  // How `web.fetch` reaches the public web (the module host's net policy); without it no page is read.
  fetchPage?: PageFetch;
  searchTasks?: TaskSearch;
  // The turn input a run gets; legacy's `buildPrompt` (codex-prompt.ts) unless a test scripts its own.
  codexPrompt?: CodexBodyDeps["prompt"];
};

// Both forms of legacy's job prompt: the short one a resumed thread gets, and the full one a fresh thread (or a stale one) gets.
const legacyTurn: CodexBodyDeps["prompt"] = (c, o) => {
  const opts = { agentName: o.agentName, taskNumber: o.number, ...(o.held.length ? { notes: o.held } : {}) };
  return { prompt: codexPrompt(c, { ...opts, resumed: true }).prompt, fullPrompt: codexPrompt(c, { ...opts, resumed: false }).fullPrompt };
};

// Every install runs agents in their computers (legacy ran every job in one, kernel/src/sandbox.ts): a kernel with no launcher
// says so on every run, loudly, and runs nothing.

/** Every agent's run (crew, Engineers, owner chat): one turn of its harness in its computer (ADR 0024); `build` binds it to the
 * core's store and billing, and to the module host's modules and skills when the core runs one. */
export function createLoop(d: LoopDeps): {
  stream: StreamBus;
  build(x: { store: Store; billing: { billedCall: BilledCall }; host?: HostPorts; deploy?: DeployPort; runs?: AgentRuns }): {
    body: AttemptBody;
    review: ReviewHook;
    failedReply: typeof failedReply;
    // An agent box's MCP calls (ADR 0024), acting as `attempt` makes the attempt that holds the box's work item.
    agentCalls(attempt: (ref: AttemptRef, item: string, sandbox: string) => Promise<AttemptCtx | undefined>): AgentCalls;
    // The comments that reach a run while it runs (ADR 0024).
    agentInbox: AgentInbox;
    // A run's live text, as its box streams it (ADR 0024).
    agentStream(ref: AttemptRef, delta: string): void;
  };
} {
  const stream = d.stream ?? createStream(d.log);
  const tools = coreTools();
  return {
    stream,
    build: ({ store, billing, host, deploy, runs }) => {
      const inbox = codexInbox({ store, attests: d.attests, facts: d.facts });
      const runLog = runs ? runs.log.bind(runs) : undefined;
      const run = runs ? createCodexBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, runs, ...(runLog ? { runLog } : {}), inbox, prompt: d.codexPrompt ?? legacyTurn, ...(deploy ? { deploy } : {}) }) : undefined;
      if (!run) d.log("loop: this kernel runs no agent computers: no agent can run", {});
      const WAITS_FOR_COMPUTERS = "**Waiting:** this server runs no agent computers right now, and every agent runs in its computer. This answer comes once they run again (see Needs you).";
// A kernel with computers closes the owner's "need agent computers" task with its first run in each workspace.
      const cleared = new Set<string>();
      const boxed: AttemptBody | undefined = run
        ? async (a) => {
            if (!cleared.has(a.ws)) {
              await a.act("computers-back", (w) => clearNoComputers(w));
              cleared.add(a.ws);
            }
            return run(a);
          }
        : undefined;
      return {
        body:
          boxed ??
          // The run waits, unacked, five minutes at a time: the work stays owed, and once the kernel runs with its launcher the
          // same attempt's next wake runs it as a box run. The owner is told once, in Needs you. A question the attempt was
          // suspended on settles after the owner is told, so the wait record is the question's until then.
          (async (a) => {
            const proof = await proofWithoutComputers(a, store);
            if (proof) return proof;
            d.log("loop: an agent's run can't start: this kernel runs no agent computers", { task: a.task });
            await a.act("no-computers", (w) => raiseNoComputers(w));
            // A chat says at once why its answer waits, where the owner is looking.
            const { rows } = await store.pool.query("select chat_agent is not null as chat from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task]);
            if (rows[0]?.chat === true) await a.notice("no-computers", WAITS_FOR_COMPUTERS);
            await settleAsked(a, store);
            for (let i = 0; ; i++) {
              const due = z.number().parse(await a.step(`no-computers:${i}:due`, async () => d.now().getTime() + 300_000));
              await a.sleepUntil(`no-computers:${i}`, new Date(due));
            }
          }),
        // The reviewer of destructive writes, billed and replayed like every other model call of the run.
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
            ...(runLog ? { runLog } : {}),
            attempt,
          }),
      };
    },
  };
}
