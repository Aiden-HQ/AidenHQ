import { z, type Effect, type HostApi } from "@aidenhq/core-sdk";

// What Meeting notes wrote up from a call: kept as the recap attendees can be sent, and told to the owner in one message.

const Noted = z.object({
  call: z.string(),
  title: z.string(),
  summary: z.string().default(""),
  decisions: z.array(z.object({ text: z.string() })).default([]),
  actions: z.array(z.object({ owner: z.string().nullable(), action: z.string(), deadline: z.string().nullable().optional(), mine: z.boolean().optional() })).default([]),
});
type Noted = z.output<typeof Noted>;

const list = (title: string, lines: string[]) => (lines.length ? `\n\n${title}\n${lines.map((l) => `- ${l}`).join("\n")}` : "");
const action = (a: Noted["actions"][number], who = true) => `${who && a.owner ? `${a.owner}: ` : ""}${a.action}${a.deadline ? ` (${a.deadline})` : ""}`;

/** Only what the call's own words gave: safe to send to the people who were in it. */
const recapOf = (n: Noted) => `${n.title}\n\n${n.summary}${list("Decided", n.decisions.map((d) => d.text))}${list("Next steps", n.actions.map((a) => action(a)))}`;

/** The one message after a call; `questions` are those asked in it that wait for the owner, and come first. */
const messageOf = (n: Noted, questions: string[]) =>
  `Notes from "${n.title}".${list("Questions for you", questions)}${list("Decided", n.decisions.map((d) => d.text))}${list("Your tasks", n.actions.filter((a) => a.mine).map((a) => action(a, false)))}${list("Others promised", n.actions.filter((a) => !a.mine).map((a) => action(a)))}\n\nThe recap is on the Calls page.`.slice(0, 4_000);

const Delivery = z.object({ events: z.array(z.object({ position: z.string(), body: z.unknown() })) });
const Questions = z.array(z.string()).catch([]);

export async function onNote(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const e of Delivery.parse(input).events) {
    const n = Noted.safeParse(e.body).data;
    if (!n) continue;
    // `told` marks the position that told the owner, so a replayed batch says the same and a later publication says nothing.
    const first = await ctx.db.query("update calls set recap = $2, told = $3 where id::text = $1 and (recap is null or told = $3) returning questions", [n.call, recapOf(n), e.position]);
    if (first.rowCount) out.push({ position: e.position, kind: "notify", notice: { kind: "report", text: messageOf(n, Questions.parse(first.rows[0]?.questions)), dedupe_key: `calls:notes:${n.call}` } });
    else await ctx.db.query("update calls set recap = $2 where id::text = $1", [n.call, recapOf(n)]);
  }
  return out;
}
