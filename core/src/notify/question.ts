import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append, lockHead, recordNotice } from "../events/index.ts";
import { refuse, TaskId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { DueStep } from "../proc/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { QUESTION_RECEIPT } from "../work/index.ts";
import { deciderOf, type Decider } from "../writes/index.ts";
import { fitsNotice } from "./text.ts";

// A module's short question to the owner (`owner.question`): one to three buttons and a deadline, shown in the owner's chat with
// the lead agent and sent as an urgent notice (one channel, in the owner's order). It is a question, not an approval: no write hangs on it and no agent run starts.
// Every end (a tap, the deadline, the module taking it back) is one guarded update of the open row, so it ends once.

const State = z.enum(["open", "answered", "expired", "withdrawn"]);
const Row = z.object({ id: z.string(), module: z.string(), key: z.string(), task_id: TaskId, text: z.string(), quote: z.string().nullable(), options: z.array(z.string()), state: State, answer: z.string().nullable(), created_at: z.date(), expires_at: z.date(), ended_at: z.date().nullable() });
export type OwnerQuestionRow = z.infer<typeof Row>;
const COLS = "id, module, key, task_id, text, quote, options, state, answer, created_at, expires_at, ended_at";
/** The kernel's notice of a question: its source, as the ledger keeps it, is this and the question's id. */
export const QUESTION = "core:question:";
// A module that lost count stops here instead of filling the owner's phone.
const OPEN_MAX = 5;

/** What was asked, as one plain text: the module's words, then what it quotes with a mark on every line, so quoted words can't pass for the module's. */
export function questionText(q: Pick<OwnerQuestionRow, "text" | "quote">): string {
  return q.quote === null ? q.text : `${q.text}\n\n${q.quote.split("\n").map((l) => `> ${l}`).join("\n")}`;
}
export const endedText = (q: Pick<OwnerQuestionRow, "state" | "answer">): string =>
  q.state === "answered" ? `Answered: ${q.answer ?? ""}` : q.state === "expired" ? "Expired: not answered in time" : "No longer needed";

/** The question by its id, or by the module's own key. */
const load = async (tx: Pick<Tx, "query">, ws: WorkspaceId, by: { id: string } | { module: string; key: string }): Promise<OwnerQuestionRow | undefined> =>
  Row.optional().parse(
    ("id" in by
      ? await tx.query(`select ${COLS} from core.owner_questions where workspace_id = $1 and id = $2`, [ws, by.id])
      : await tx.query(`select ${COLS} from core.owner_questions where workspace_id = $1 and module = $2 and key = $3`, [ws, by.module, by.key])
    ).rows[0],
  );
const changed = (tx: Tx, ws: WorkspaceId, q: OwnerQuestionRow) => append(tx, ws, { source: "core", sourceId: `question:${q.id}:${q.state}`, kind: `question.${q.state}`, actor: { kind: "system" }, taskId: q.task_id, body: { question: q.id } });

/** Asks, once per module and key: the same question again is how it stands now, another under the same key is refused. */
export async function askQuestion(tx: Tx, ws: WorkspaceId, a: { module: string; key: string; text: string; quote?: string | undefined; options: string[]; seconds: number; task: TaskId }): Promise<{ state: OwnerQuestionRow["state"] } | Refusal> {
  const quote = a.quote ?? null;
  await lockHead(tx, ws);
  const had = await load(tx, ws, a);
  if (had) return had.text === a.text && had.quote === quote && had.options.join("\n") === a.options.join("\n") ? { state: (await end(tx, ws, had.id, { state: "expired" }))?.state ?? had.state } : refuse("conflict", `the key ${a.key} already names another question`);
  if (!fitsNotice(questionText({ text: a.text, quote }))) return refuse("too_long", "the question does not fit one notification whole: ask it shorter");
  const open = await tx.query("select count(*)::int as n from core.owner_questions where workspace_id = $1 and module = $2 and state = 'open' and expires_at > clock_timestamp()", [ws, a.module]);
  if (Number(open.rows[0]?.n) >= OPEN_MAX) return refuse("too_many", `${OPEN_MAX} of this module's questions already wait for the owner`);
  const { rows } = await tx.query(
    `insert into core.owner_questions (workspace_id, id, module, key, task_id, text, quote, options, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9)) returning ${COLS}`,
    [ws, randomUUID(), a.module, a.key, a.task, a.text, quote, a.options, a.seconds],
  );
  const q = Row.parse(rows[0]);
  await changed(tx, ws, q);
  // No task on it: a question is not something the chat waits for, so the agent's own asks are not held back by it.
  await recordNotice(tx, ws, { source: "core", key: `question:${q.id}`, actor: { kind: "system" }, notice: { kind: "decision", text: questionText(q), dedupe_key: `question:${q.id}` } });
  return { state: q.state };
}

// The one way a question ends; undefined when it was no longer open (or, for an answer, past its deadline).
async function end(tx: Tx, ws: WorkspaceId, id: string, to: { state: "answered"; answer: string; by: unknown } | { state: "expired" | "withdrawn" }): Promise<OwnerQuestionRow | undefined> {
  await lockHead(tx, ws);
  const { rows } = await tx.query(
    `update core.owner_questions set state = $3, answer = $4, answered_by = $5, ended_at = clock_timestamp()
      where workspace_id = $1 and id = $2 and state = 'open' and case $3 when 'answered' then expires_at > clock_timestamp() when 'expired' then expires_at <= clock_timestamp() else true end
      returning ${COLS}`,
    [ws, id, to.state, "answer" in to ? to.answer : null, "by" in to ? JSON.stringify(to.by) : null],
  );
  if (!rows[0]) return undefined;
  const q = Row.parse(rows[0]);
  await changed(tx, ws, q);
  // A module that took its question back needs no event for it.
  if (q.state !== "withdrawn") await append(tx, ws, { source: q.module, sourceId: `sub:question:${q.id}`, kind: QUESTION_RECEIPT, actor: { kind: "system" }, body: { key: q.key, outcome: q.state, ...(q.answer === null ? {} : { option: q.answer }) } });
  return q;
}

/** The module takes its question back (the call ended). Answers how it stands: an answer or a deadline that came first stands, with its event. */
export async function withdrawQuestion(tx: Tx, ws: WorkspaceId, by: { module: string; key: string }): Promise<{ state: OwnerQuestionRow["state"] } | null> {
  const q = await load(tx, ws, by);
  if (!q) return null;
  return { state: ((await end(tx, ws, q.id, { state: "expired" })) ?? (await end(tx, ws, q.id, { state: "withdrawn" })))?.state ?? (await load(tx, ws, by))?.state ?? q.state };
}

/** `option`: the button's place. `shown`: the button's own words and the words it sat under, which a phone or a channel must name: only the kernel's own message of this question answers it. */
export type QuestionAnswer = { id: string; option: number; by: Decider; shown?: { text: string | undefined; label: string | undefined } };
export async function answerQuestion(tx: Tx, ws: WorkspaceId, a: QuestionAnswer): Promise<{ answer: string } | Refusal> {
  if (!(await deciderOf(tx, ws, a.by))) return refuse("not_owner", "only the owner answers this");
  const q = await load(tx, ws, { id: a.id });
  const answer = q?.options[a.option];
  if (!q || answer === undefined) return refuse("not_found", "no such question");
  if (a.shown && q.state === "open" && (a.shown.text !== questionText(q) || a.shown.label !== answer)) return refuse("not_shown", "this wasn't tapped on the question's own message: answer it on the Board");
  if (await end(tx, ws, q.id, { state: "answered", answer, by: a.by })) return { answer };
  await end(tx, ws, q.id, { state: "expired" });
  return refuse("not_pending", endedText((await load(tx, ws, { id: a.id })) ?? q));
}

/** The notice lane's step that ends every question past its deadline. */
export const expireQuestions = (store: Store, ws: WorkspaceId): DueStep => ({
  name: "questions",
  due: (bind) => `select id from core.owner_questions where workspace_id = ${bind(ws)} and state = 'open' and expires_at <= clock_timestamp()`,
  run: async (rows) => {
    for (const r of rows) await store.tx((tx) => end(tx, ws, String(r.id), { state: "expired" }));
  },
});

export const loadQuestion = (tx: Pick<Tx, "query">, ws: WorkspaceId, id: string) => load(tx, ws, { id });

/** A chat's questions as the Board shows them, oldest first: every open one, and the last ten that ended within the hour. */
export async function questionsOf(tx: Tx, ws: WorkspaceId, task: string): Promise<OwnerQuestionRow[]> {
  const { rows } = await tx.query(
    `select ${COLS} from core.owner_questions where workspace_id = $1 and task_id = $2 and (state = 'open' or id in
       (select id from core.owner_questions where workspace_id = $1 and task_id = $2 and ended_at > now() - interval '1 hour' order by ended_at desc limit 10)) order by created_at`,
    [ws, task],
  );
  return rows.map((r) => Row.parse(r));
}
