// The browser service's private API: the module's worker and the service's bridge both use exactly this.
import { z } from "zod";

export const CONTRACT = 1;
const Generation = z.number().int().nonnegative();
const Id = z.string().min(8).max(128);

export const Mode = z.enum(["none", "agent", "owner"]);

/** An element from the latest snapshot. A stale ref is refused with `stale_ref`. */
const Ref = z.string().regex(/^@?e\d+$/);
export const Op = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("open"), url: z.url({ protocol: /^https?$/ }) }),
  z.strictObject({ op: z.literal("snapshot") }),
  z.strictObject({ op: z.literal("click"), ref: Ref }),
  z.strictObject({ op: z.literal("type"), ref: Ref, text: z.string().max(20_000), submit: z.boolean().default(false) }),
  z.strictObject({ op: z.literal("select"), ref: Ref, value: z.string().max(1_000) }),
  z.strictObject({ op: z.literal("press"), key: z.string().max(40) }),
  z.strictObject({ op: z.literal("scroll"), direction: z.enum(["up", "down"]) }),
]);

export const ErrorCode = z.enum(["stale_instance", "stale_generation", "wrong_mode", "busy", "stale_ref", "failed", "timeout", "browser_down", "id_reused"]);
const Failure = z.strictObject({ ok: z.literal(false), code: ErrorCode, message: z.string().max(2_000) });

/** Page facts after an operation: untrusted text. `snapshot` is set by `snapshot` and `open`. */
export const PageResult = z.strictObject({ url: z.string(), title: z.string(), snapshot: z.string().max(200_000).optional() });

export const COMMAND_DEADLINE_MS = 60_000;
/** POST /command. `id` is the write's effect key: a repeat returns the first outcome and never runs again. */
export const CommandRequest = z.strictObject({ instanceId: Id, generation: Generation, id: Id, command: Op });
export const CommandReply = z.union([
  z.strictObject({ ok: z.literal(true), state: z.literal("done"), result: PageResult }),
  z.strictObject({ ok: z.literal(true), state: z.literal("pending") }),
  // It started and its end is not known: the action may have happened.
  z.strictObject({ ok: z.literal(true), state: z.literal("unknown"), message: z.string().max(2_000) }),
  Failure,
]);

export const CONTROL_DEADLINE_MS = 15_000;
/** POST /control. Fences the old holder, then answers once its command ended or its driver is stopped. Repeat-safe. */
export const ControlRequest = z.strictObject({
  instanceId: Id, expectedGeneration: Generation, generation: Generation, mode: Mode,
  /** The viewer that may send input; required for mode `owner`, absent otherwise. */
  controllerId: Id.optional(),
});
export const ControlReply = z.union([z.strictObject({ ok: z.literal(true), generation: Generation, mode: Mode, interrupted: z.boolean() }), Failure]);

/** GET /state */
export const State = z.strictObject({
  contract: z.literal(CONTRACT), instanceId: Id, browser: z.enum(["starting", "up", "down"]),
  /** `held`: this browser version cannot safely open the kept profile. */
  profile: z.enum(["new", "ok", "damaged", "held"]),
  generation: Generation, mode: Mode, controllerId: Id.nullable(), page: PageResult.omit({ snapshot: true }).nullable(),
});

/** POST /reset. Drains, stops the browser, deletes the profile, starts again with a new instanceId. A repeated `id` answers again. */
export const ResetRequest = z.strictObject({ instanceId: Id, generation: Generation, id: Id });
export const ResetReply = z.union([z.strictObject({ ok: z.literal(true), instanceId: Id }), Failure]);

/** GET /screen?viewer=<id>, WebSocket: RFB in binary frames. Input and clipboard from any viewer but the controller are dropped. */
export const ViewerId = Id;
