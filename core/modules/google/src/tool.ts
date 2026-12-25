import { defineRead, defineWrite, z, type HostApi, type ReadTool, type WriteTool } from "@aidenhq/core-sdk";
import type { Google } from "./client.ts";

// What every tool file builds on; module.ts assembles the tools.

/** Every tool takes `account`: the kernel binds that account's credential (the default one when it is left out). */
export const account = z.string().max(320).optional().describe("Which connected Google account to use: the name it has on the Connections page, or its mailbox address when a single account is connected; the default account when left out. A search left without one runs in every connected account and labels each answer with its account.");

export type Ctx = {
  g: Google;
  ctx: HostApi;
  /** The bound account's own Calendar time zone, read once per call. */
  zone(): Promise<string>;
  /** The bound account's email (the bound name is only a credential alias), read once per call. */
  owner(): Promise<string>;
};
export type Read = ReadTool<Ctx>;
// Before signing (`hook:args`) a write's `args` fills what the agent left out from Google's current state, or refuses;
// `recheck` is the kernel asking again right before it sends, with the arguments it stored.
export type Write = WriteTool<Ctx>;

/** The builders, with this module's context: their callbacks get the arguments parsed by the tool's own schema. */
export const read: <S extends z.ZodType>(description: string, input: S, run: (a: z.output<S>, c: Ctx) => Promise<unknown>) => Read = defineRead;
export const write: <S extends z.ZodType>(description: string, input: S, plan: Parameters<typeof defineWrite<S, Ctx>>[2], args?: Parameters<typeof defineWrite<S, Ctx>>[3]) => Write = defineWrite;
