import { z, type HostApi } from "@aidenhq/core-sdk";

// The meeting service's private API, reached through `services.call`: the kernel adds the service's credential itself. All it
// says about a call is what a web page said, so it is untrusted text.

const Status = z.object({
  state: z.enum(["idle", "signing_in", "joining", "waiting", "in_call", "leaving"]),
  signed_in: z.boolean().nullable(),
  address: z.string().max(320).nullish(),
  call: z.object({ id: z.string() }).optional(),
});
export type Status = z.output<typeof Status>;

const Id = z.union([z.string(), z.number()]).transform(String);
const Person = z.object({ ref: z.string().optional(), name: z.string(), guest: z.boolean().optional() });
const Event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), call: z.string(), state: z.string(), reason: z.string().optional() }),
  z.object({ type: z.literal("caption"), call: z.string(), line: Id, person: Person, text: z.string(), final: z.boolean() }),
  z.object({ type: z.literal("chat"), call: z.string(), message: Id, person: Person, text: z.string() }),
  z.object({ type: z.literal("people"), call: z.string(), people: z.array(Person).max(500).nullable() }),
]);
export type Event = z.output<typeof Event>;
export type Person = z.output<typeof Person>;
// An event of a kind not listed here is passed over.
const Events = z.object({ boot: z.string(), next: z.number().int().nonnegative(), events: z.array(z.unknown()) });

async function request(ctx: HostApi, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: string }> {
  return ctx.services.call("meet", { method, path, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
}

async function read<T extends z.ZodType>(ctx: HostApi, reply: T, path: string): Promise<z.output<T>> {
  const r = await request(ctx, "GET", path);
  if (r.status !== 200) throw new Error(`the meeting service answered ${path} with ${r.status}`);
  return reply.parse(JSON.parse(r.body));
}

async function post(ctx: HostApi, path: string, body?: unknown): Promise<void> {
  const r = await request(ctx, "POST", path, body);
  if (r.status >= 300) throw new Error(`the meeting service answered ${path} with ${r.status}`);
}

/** The service's state, or undefined while it can't be reached. */
export async function status(ctx: HostApi): Promise<Status | undefined> {
  try {
    return await read(ctx, Status, "/status");
  } catch {
    return undefined;
  }
}

/** Asks it to join; false when it did not take the call (busy, or unreachable). `name` is what "<name>, leave" answers to. */
export async function join(ctx: HostApi, call: { id: string; url: string; notice: string; name: string }): Promise<boolean> {
  try {
    await post(ctx, "/join", call);
    return true;
  } catch {
    return false;
  }
}

export const leave = (ctx: HostApi, id: string) => post(ctx, "/leave", { id });
/** Types in the call chat; the same key is never sent twice. */
export const chat = (ctx: HostApi, id: string, key: string, text: string) => post(ctx, "/chat", { id, key, text });
export const signin = (ctx: HostApi) => post(ctx, "/signin");
export const signinDone = (ctx: HostApi) => post(ctx, "/signin/done");

export async function events(ctx: HostApi, after: number, waitS: number): Promise<{ boot: string; next: number; events: Event[] }> {
  const r = await read(ctx, Events, `/events?after=${after}&wait=${waitS}`);
  return { ...r, events: r.events.flatMap((e) => Event.safeParse(e).data ?? []) };
}
