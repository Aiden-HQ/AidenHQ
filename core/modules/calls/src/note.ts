import { z, type Effect, type HostApi } from "@aidenhq/core-sdk";

// What Meeting notes wrote up from a call: kept as the recap attendees can be sent.

const Noted = z.object({
  call: z.string(),
  title: z.string(),
  summary: z.string().default(""),
  decisions: z.array(z.object({ text: z.string() })).default([]),
  actions: z.array(z.object({ owner: z.string().nullable(), action: z.string(), deadline: z.string().nullable().optional() })).default([]),
});
type Noted = z.output<typeof Noted>;

const list = (title: string, lines: string[]) => (lines.length ? `\n\n${title}\n${lines.map((l) => `- ${l}`).join("\n")}` : "");
const action = (a: Noted["actions"][number]) => `${a.owner ? `${a.owner}: ` : ""}${a.action}${a.deadline ? ` (${a.deadline})` : ""}`;

/** Only what the call's own words gave: safe to send to the people who were in it. */
const recapOf = (n: Noted) => `${n.title}\n\n${n.summary}${list("Decided", n.decisions.map((d) => d.text))}${list("Next steps", n.actions.map(action))}`;

const Delivery = z.object({ events: z.array(z.object({ body: z.unknown() })) });

export async function onNote(input: unknown, ctx: HostApi): Promise<Effect[]> {
  for (const e of Delivery.parse(input).events) {
    const n = Noted.safeParse(e.body).data;
    if (n) await ctx.db.query("update calls set recap = $2 where id::text = $1", [n.call, recapOf(n)]);
  }
  return [];
}
