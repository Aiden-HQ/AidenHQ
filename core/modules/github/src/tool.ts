import type { HostApi, PlanResult, z } from "@aidenhq/core-sdk";
import type { GitHub } from "./client.ts";

// What every tool file builds on; main.ts assembles the tools.

export type Ctx = { gh: GitHub; ctx: HostApi };
export type Read = { description: string; input: z.ZodType; run(a: unknown, c: Ctx): Promise<unknown> };
export type Write = {
  description: string;
  input: z.ZodType;
  plan(a: unknown, c: Ctx): Promise<PlanResult>;
  // Before signing (`hook:args`): settles what the reviewer should see (exact label names, the commit a review is pinned
  // to, owner data taken out of public text), or refuses.
  // `recheck`: the kernel asks again right before sending, with the stored arguments (a `recheck: true` tool).
  args?(a: Record<string, unknown>, c: Ctx, recheck: boolean): Promise<Record<string, unknown>>;
};

export const read = <S extends z.ZodType>(description: string, input: S, run: (a: z.infer<S>, c: Ctx) => Promise<unknown>): Read => ({ description, input, run: (a, c) => run(input.parse(a), c) });
export const write = <S extends z.ZodType>(
  description: string,
  input: S,
  plan: (a: z.infer<S>, c: Ctx) => Promise<PlanResult>,
  args?: (a: z.infer<S>, c: Ctx, recheck: boolean) => Promise<Record<string, unknown>>,
): Write => ({ description, input, plan: (a, c) => plan(input.parse(a), c), ...(args ? { args: (a, c, recheck) => args(input.parse(a), c, recheck) } : {}) });

/** `work` raced against a deadline; the timer is cleared whichever finishes first, so no timer outlives a settled call. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
