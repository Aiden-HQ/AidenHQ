import { error, type Handlers } from "../core-kit.ts";

// A bound run's gated reply (`core.answer`): checked field by field before code posts it. Lane 0: not available yet.
export const ANSWER_HANDLERS = {
  answer: async () => error("unavailable", "answering through a service is not available yet"),
} satisfies Partial<Handlers>;
