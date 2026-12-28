import { z } from "zod";
import { recordNotice } from "../../events/index.ts";
import { comment, gateAnswer, isOpenTask } from "../../work/index.ts";
import { error, ok, type Handlers } from "../core-kit.ts";

// A representative's reply (`core.answer`, offers with `gate: useful`): code checks the run's own account of it field by field
// against what the host knows (the releases and admitted lines it was given, the thread since the ask) and posts the words only
// when every field passes. A reply that fails is never a post: a note on the task and one line in the owner's digest, which
// goes once the ask has an answer or its task closes.

// The gate's journaled outcome: passed, refused (`unavailable`: no gated service here), or failed on a field.
const Held = { ask: z.uuid(), number: z.number(), name: z.string() };
const Gate = z.union([z.object({ pass: z.literal(true), ...Held }), z.object({ pass: z.literal(false), field: z.literal("unavailable"), why: z.string() }), z.object({ pass: z.literal(false), field: z.string(), why: z.string(), ...Held })]);

export const ANSWER_HANDLERS = {
  answer: async ({ a, ws, name }, verdict) => {
    const g = Gate.parse(await a.act(`${name}:gate`, (w) => gateAnswer(w.tx, ws, a, verdict)));
    if (!("ask" in g)) return error("unavailable", g.why);
    // A reply that does not go out leaves the task a note and, while the ask is still unanswered, the owner one digest line.
    const hold = async (step: string, why: string) => {
      await a.act(step, async (w, by) => {
        await comment(w, a.task, { body: `Reply not posted: ${why}.`, by: by.actor, effect: by.effect, attach: true });
        const r = z.object({ reply_state: z.string(), status: z.string() }).parse(
          (await w.tx.query("select a.reply_state, t.status from core.asks a join core.tasks t on t.workspace_id = a.workspace_id and t.id = $3 where a.workspace_id = $1 and a.id = $2", [ws, g.ask, a.task])).rows[0],
        );
        if (r.reply_state === "sent" || r.reply_state === "dropped" || !isOpenTask(r.status)) return;
        await recordNotice(w.tx, ws, { source: "core", key: `ask:${g.ask}:${a.task}`, actor: { kind: "system" }, task: a.task, notice: { kind: "info", text: `${g.name} held back a reply on task #${g.number}: ${why}.` } });
      });
      return ok(`not posted: ${why}. Nothing goes to the person. End your turn with exactly NO_REPLY.`);
    };
    if (!g.pass) return hold(`${name}:held`, g.why);
    const sent = await a.conversationReply(name, verdict.text, { gatedReply: true });
    if (sent === undefined) return error("no_conversation", "this task answers no conversation");
    if (sent.kind === "ok") return ok("posted. End your turn with exactly NO_REPLY: the reply is already in the conversation.");
    if (sent.kind === "unknown") return ok("sent, but its delivery is unknown: it is never sent again. End your turn with exactly NO_REPLY.");
    // Refused or failed at the send (the thread changed at its claim, the reviewer, the vendor): held like a failed gate.
    return hold(`${name}:unsent`, sent.kind === "refused" ? "the conversation could not take it" : "its delivery failed");
  },
} satisfies Partial<Handlers>;
