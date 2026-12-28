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
  // `recheck`: the kernel asks again right before sending, with the stored arguments and the plan it is about to send
  // (a `recheck: true` tool).
  args?(a: Record<string, unknown>, c: Ctx, recheck: boolean, rendered?: unknown): Promise<Record<string, unknown>>;
};

export const read = <S extends z.ZodType>(description: string, input: S, run: (a: z.infer<S>, c: Ctx) => Promise<unknown>): Read => ({ description, input, run: (a, c) => run(input.parse(a), c) });
export const write = <S extends z.ZodType>(
  description: string,
  input: S,
  plan: (a: z.infer<S>, c: Ctx) => Promise<PlanResult>,
  args?: (a: z.infer<S>, c: Ctx, recheck: boolean, rendered?: unknown) => Promise<Record<string, unknown>>,
): Write => ({ description, input, plan: (a, c) => plan(input.parse(a), c), ...(args ? { args: (a, c, recheck, rendered) => args(input.parse(a), c, recheck, rendered) } : {}) });
