import { z } from "zod";
import type { AttemptCtx } from "../work/index.ts";

/** A run a schedule started: its routine's own run, a run_now of it, or a task a schedule filed and handed over. */
export const scheduled = (inputs: AttemptCtx["inputs"]): boolean =>
  inputs.some((n) => {
    const kind = z.object({ kind: z.string() }).safeParse(n.body).data?.kind;
    return kind === "schedule" || kind === "run_now" || (kind === "assigned" && n.sender.kind === "schedule");
  });
