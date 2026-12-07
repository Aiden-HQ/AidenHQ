import type { WorkspaceId } from "../kinds/index.ts";
import type { Models } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody } from "../work/index.ts";
import type { CodeSession, ShellPort } from "../sandbox/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import { createBody, startOfDay } from "./body.ts";
import { ACK_AFTER_MS, failedReply } from "./chat.ts";
import type { ContextDeps } from "./context.ts";
import { createReviewer } from "./review.ts";
import type { IsolatedRun } from "./pdf.ts";
import { createStream, type StreamBus } from "./stream.ts";
import type { DeployPort, PageFetch, SetupGuidePort, TaskSearch } from "./core-kit.ts";
import { coreTools, type BilledCall } from "./tools.ts";

// What the context reads from the module host, when the core runs one: the loaded modules and their skills.
export type HostPorts = Pick<ContextDeps, "modules" | "skills"> & { setupGuide?: SetupGuidePort };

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
};

/** One loop for every non-coding agent and owner chat; `build` binds it to the core's store and billing, and to the
 * module host's modules and skills when the core runs one. */
export function createLoop(d: LoopDeps): {
  stream: StreamBus;
  build(x: { store: Store; billing: { billedCall: BilledCall }; host?: HostPorts; code?: CodeSession; deploy?: DeployPort; shell?: { port: ShellPort; on(ws: WorkspaceId): boolean } }): { body: AttemptBody; review: ReviewHook; failedReply: typeof failedReply };
} {
  const stream = d.stream ?? createStream(d.log);
  const tools = coreTools();
  return {
    stream,
    build: ({ store, billing, host, code, deploy, shell }) => ({
      body: createBody({ ...d, ...host, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS, ...(code ? { code } : {}), ...(deploy ? { deploy } : {}), ...(shell ? { shell: shell.port, shellOn: shell.on } : {}) }),
      // The reviewer of destructive writes, billed and replayed like the loop's own calls.
      review: createReviewer({ store, models: d.models, prompts: d.prompts, billedCall: billing.billedCall, dayStart: (now) => startOfDay(now, d.facts().timezone), now: d.now }),
      failedReply,
    }),
  };
}
