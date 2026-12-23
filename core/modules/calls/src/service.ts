import type { HostApi } from "@aidenhq/core-sdk";
import type { z } from "zod";
import { CallEvent, ChatReply, EventsReply, PressReply, SayReply, Status as StatusReply, type JoinRequest } from "./contract.ts";

// The meeting service's private API (contract.ts), reached through `services.call`: the kernel adds the service's credential itself.
// All it says about a call is what a web page said, so it is untrusted text.

export type Status = z.output<typeof StatusReply>;
export type Event = z.output<typeof CallEvent>;

type Body = { json: unknown } | { wav: string };
async function ask(ctx: HostApi, method: "GET" | "POST", path: string, body?: Body): Promise<unknown> {
  const sent = !body ? {} : "wav" in body ? { headers: { "content-type": "audio/wav" }, body_base64: body.wav } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body.json) };
  const r = await ctx.services.call("meet", { method, path, ...sent });
  if (r.status >= 300) throw new Error(`the meeting service answered ${path.split("?")[0]} with ${r.status}`);
  return r.body ? JSON.parse(r.body) : undefined;
}

/** The service's state, or undefined while it can't be reached. */
export async function status(ctx: HostApi): Promise<Status | undefined> {
  try {
    return StatusReply.parse(await ask(ctx, "GET", "/status"));
  } catch {
    return undefined;
  }
}

/** Asks it to join; false when it did not take the call (busy, or unreachable). `name` is what "<name>, leave" answers to. */
export async function join(ctx: HostApi, call: z.input<typeof JoinRequest>): Promise<boolean> {
  try {
    await ask(ctx, "POST", "/join", { json: call });
    return true;
  } catch {
    return false;
  }
}

export const leave = (ctx: HostApi, id: string) => ask(ctx, "POST", "/leave", { json: { id } });
/** Types in the call chat; the same key is never sent twice. */
export const chat = async (ctx: HostApi, id: string, key: string, text: string) => ChatReply.parse(await ask(ctx, "POST", "/chat", { json: { id, key, text } }));
/** Plays a WAV into the call once nobody talks, until somebody does. `on`: it goes on from the last one, so talk ends it. */
export const say = async (ctx: HostApi, id: string, key: string, wav: string, on: boolean, speed: number) =>
  SayReply.parse(await ask(ctx, "POST", `/say?${new URLSearchParams({ id, key, speed: String(speed), ...(on ? { on: "1" } : {}) })}`, { wav }));
/** Presses a button the service listed on a page it does not know. */
export const press = async (ctx: HostApi, id: string, button: string) => PressReply.parse(await ask(ctx, "POST", "/press", { json: { id, button } })).pressed;
/** Opens its browser for a person: on Google's sign-in, or on the call at `url`. */
export const signin = (ctx: HostApi, url?: string) => ask(ctx, "POST", "/signin", { json: url ? { url } : {} });
export const signinDone = (ctx: HostApi) => ask(ctx, "POST", "/signin/done");

export const events = async (ctx: HostApi, after: number, waitS: number) => EventsReply.parse(await ask(ctx, "GET", `/events?after=${after}&wait=${waitS}`));
