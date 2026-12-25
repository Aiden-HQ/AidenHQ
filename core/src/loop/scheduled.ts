import { z } from "zod";
import type { AttemptCtx } from "../work/index.ts";

/**
 * A run a schedule started: its routine's own run, a run_now of it, a task a schedule filed and handed over, or a routine's
 * event work batched to one of its slots (its input carries `scheduled`).
 */
export const scheduled = (inputs: AttemptCtx["inputs"]): boolean =>
  inputs.some((n) => {
    const b = z.object({ kind: z.string(), scheduled: z.literal(true).optional() }).safeParse(n.body).data;
    return b?.kind === "schedule" || b?.kind === "run_now" || b?.scheduled === true || (b?.kind === "assigned" && n.sender.kind === "schedule");
  });
