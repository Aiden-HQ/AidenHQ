import { error, type Handlers } from "../core-kit.ts";

// The services' kernel capabilities: a message for the owner, and the status of the asker's own requests. Lane 0: not available yet.
export const REQUEST_HANDLERS = {
  leave_message: async () => error("unavailable", "leaving a message for the owner is not available yet"),
  request_status: async () => error("unavailable", "the status of your requests is not available yet"),
} satisfies Partial<Handlers>;
