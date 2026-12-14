import { z } from "zod";
import { recordNotice } from "../../events/index.ts";
import { comment, gateAnswer } from "../../work/index.ts";
import { error, ok, type Handlers } from "../core-kit.ts";

// A representative's reply (`core.answer`, offers with `gate: useful`): code checks the run's own account of it field by field
// against what the host knows (the releases and admitted lines it was given, the thread since the ask) and posts the words only
// when every field passes. A reply that fails is never a post: a note on the task and one line in the owner's digest, which
// goes once the ask has an answer.

// The gate's journaled outcome: passed, refused (`unavailable`: no gated service here), or failed on a field.
const Gate = z.union([z.object({ pass: z.literal(true) }), z.object({ pass: z.literal(false), field: z.string(), why: z.string(), ask: z.uuid().optional(), number: z.number().optional(), name: z.string().optional() })]);

export const ANSWER_HANDLERS = {
  answer: async ({ a, store, ws, name }, verdict) => {
    const g = Gate.parse(await a.step(`${name}:gate`, () => store.tx((tx) => gateAnswer(tx, ws, a, verdict))));
    if (!g.pass && g.field === "unavailable") return error("unavailable", g.why);
    if (g.pass) {
      const sent = await a.conversationReply(name, verdict.text, { gatedReply: true });
      if (sent === undefined) return error("no_conversation", "this task answers no conversation");
      if (sent === "held") return ok("not posted yet: the work this task handed out is still open, so the reply waits for it");
      if (sent.kind === "ok") return ok("posted. End your turn with exactly NO_REPLY: the reply is already in the conversation.");
      if (sent.kind === "unknown") return ok("sent, but its delivery is unknown: it is never sent again. End your turn with exactly NO_REPLY.");
      return error(sent.kind === "refused" ? sent.code : "failed", `${sent.kind === "refused" ? sent.why : sent.error}. Nothing was posted; end your turn with exactly NO_REPLY.`);
    }
    // A failed gate leaves the task a note and, unless someone answered, the owner one digest line for the ask.
    await a.act(`${name}:held`, async (w, by) => {
      await comment(w, a.task, { body: `Reply not posted: ${g.why}.`, by: by.actor, effect: by.effect, attach: true });
      if (g.field === "thread") return;
      await recordNotice(w.tx, ws, { source: "core", key: `ask:${g.ask}`, actor: { kind: "system" }, task: a.task, notice: { kind: "info", text: `${g.name} held back a reply on task #${g.number}: ${g.why}.` } });
    });
    return ok(`not posted: ${g.why}. Nothing goes to the person. End your turn with exactly NO_REPLY.`);
  },
} satisfies Partial<Handlers>;
