import type { Models } from "../models/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody } from "../work/index.ts";
import { createBody } from "./body.ts";
import { ACK_AFTER_MS, failedReply } from "./chat.ts";
import type { ContextDeps } from "./context.ts";
import { createStream, type StreamBus } from "./stream.ts";
import { coreTools, type BilledCall } from "./tools.ts";

export type LoopDeps = Omit<ContextDeps, "coreTools"> & {
  models: Models;
  // A third of the engine's lease: long model and tool calls heartbeat at this pace.
  heartbeatMs: number;
  ackAfterMs?: number;
  pauseMs?: number;
  maxModelCalls?: number;
  stream?: StreamBus;
};

/** One loop for every non-coding agent and owner chat; `build` binds it to the core's store and billing. */
export function createLoop(d: LoopDeps): {
  stream: StreamBus;
  build(x: { store: Store; billing: { billedCall: BilledCall } }): { body: AttemptBody; failedReply: typeof failedReply };
} {
  const stream = d.stream ?? createStream(d.log);
  const tools = coreTools();
  return {
    stream,
    build: ({ store, billing }) => ({
      body: createBody({ ...d, coreTools: () => tools, store, billedCall: billing.billedCall, stream, ackAfterMs: d.ackAfterMs ?? ACK_AFTER_MS }),
      failedReply,
    }),
  };
}
