import { z, type HostApi } from "@aidenhq/core-sdk";
import { CommandReply, ControlReply, ResetReply, State, type CommandRequest, type ControlRequest, type ResetRequest } from "./contract.ts";

// The browser service's private API (contract.ts), reached through `services.call`: the kernel adds the service's credential itself.
// An answer that never came, or that is not the contract's, throws: whatever was asked may have happened.
async function call<T extends z.ZodType>(ctx: HostApi, reply: T, method: "GET" | "POST", path: string, body?: unknown): Promise<z.output<T>> {
  const r = await ctx.services.call("browser", { method, path, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  let answer: unknown;
  try {
    answer = JSON.parse(r.body);
  } catch {
    throw new Error(`the browser service answered ${path} with ${r.status} and no JSON`);
  }
  const p = reply.safeParse(answer);
  if (!p.success) throw new Error(`the browser service answered ${path} with ${r.status}, outside its contract`);
  return p.data;
}

export const state = (ctx: HostApi) => call(ctx, State, "GET", "/state");
export const command = (ctx: HostApi, req: z.output<typeof CommandRequest>) => call(ctx, CommandReply, "POST", "/command", req);
export const control = (ctx: HostApi, req: z.output<typeof ControlRequest>) => call(ctx, ControlReply, "POST", "/control", req);
export const reset = (ctx: HostApi, req: z.output<typeof ResetRequest>) => call(ctx, ResetReply, "POST", "/reset", req);
