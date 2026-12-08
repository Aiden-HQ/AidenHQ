import { z, type HostApi, type PlanResult } from "@aidenhq/core-sdk";
import type { Google } from "./client.ts";

// What every tool file builds on; module.ts assembles the tools.

/** Every tool takes `account`: the kernel binds that account's credential (the default one when it is left out). */
export const account = z.string().max(64).optional().describe("Which connected Google account to use, by the name it has in Settings → Connections; the default account when left out. A search left without one runs in every connected account and labels each answer with its account.");

export type Ctx = {
  g: Google;
  ctx: HostApi;
  /** The bound account's own Calendar time zone, read once per call. */
  zone(): Promise<string>;
  /** The bound account's email (the bound name is only a credential alias), read once per call. */
  owner(): Promise<string>;
};
export type Read = { description: string; input: z.ZodType; run(a: unknown, c: Ctx): Promise<unknown> };
export type Write = {
  description: string;
  input: z.ZodType;
  plan(a: unknown, c: Ctx): Promise<PlanResult>;
  // Before signing (`hook:args`): fills what the agent left out from Google's current state, or refuses.
  // `recheck`: the kernel asking again right before it sends, with the arguments it stored.
  args?(a: Record<string, unknown>, c: Ctx, recheck?: boolean): Promise<Record<string, unknown>>;
};

