import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentNotice, recordNotice } from "../../events/index.ts";
import { TaskId, OPEN_TASK } from "../../kinds/index.ts";
import { notifyBrake, recentNotices } from "../../notify/index.ts";
import { holds } from "../../policy/index.ts";
import { firstPersonProblem } from "../../text/index.ts";
import { annotateClosedTasks, ownerGate, postOperatorAsk, subjectOf } from "../../work/index.ts";
import { answer, choicesText, error, isRefusal, ok, refOf, stale, type Args, type Handlers } from "../core-kit.ts";


// Telling the owner: a notice on their channels, and what they were told lately.

// `notify_recent` pages: at most this many notices, whole, in a reply of at most this many characters.
const RECENT_PAGE = 50;
const RECENT_PAGE_CHARS = 12_000;
const RECENT_ENTRY_CHARS = 6_000;
const NOTICE_TEXT = 4_000;
/** The notice a `notify` records: its words, the detail quoted and the questions spelled out under them, and its one-tap
 *  answers (the actions, else a single single-choice question's options). */
function noticeOf(p: Args<"notify">, kind: z.infer<typeof AgentNotice>["kind"]): z.infer<typeof AgentNotice> | { tooLong: number } {
  const quoted = p.detail ? `\n\n${p.detail.split("\n").map((l) => `> ${l}`).join("\n")}` : "";
  // Never cut: the owner answers what they read, so a decision over the limit is refused for the agent to shorten.
  const text = `${p.text}${quoted}${choicesText(p.questions)}`;
  if (text.length > NOTICE_TEXT) return { tooLong: text.length };
  const one = p.questions?.length === 1 ? p.questions[0] : undefined;
  const taps = p.actions ?? (one && !one.multi ? one.options.map((o) => o.slice(0, 200)) : undefined);
  // The same words with other one-tap answers are a new notice, never the 10-minute repeat.
  const key = p.dedupe_key ?? (taps?.length ? `taps:${createHash("sha256").update(JSON.stringify([text, taps])).digest("hex")}` : undefined);
  return { kind, text, ...(key ? { dedupe_key: key } : {}), ...(taps?.length ? { questions: taps } : {}) };
}

/** Why one of the notice's owner-visible parts may not go out as written, or null. */
function noticePersonProblem(p: Args<"notify">): string | null {
  const fields: [string, string | undefined][] = [["text", p.text], ["detail", p.detail]];
  for (const [i, q] of (p.questions ?? []).entries()) {
    fields.push([`questions[${i}].question`, q.question]);
    for (const [j, option] of q.options.entries()) fields.push([`questions[${i}].options[${j}]`, option]);
  }
  for (const [i, action] of (p.actions ?? []).entries()) fields.push([`actions[${i}]`, action]);
  return firstPersonProblem(fields);
}

export const NOTIFY_HANDLERS = {
  notify: async ({ e, a, store, ws, name }, p) => {
    const kind = p.questions?.length ? "decision" : p.kind;
    const unfit = noticePersonProblem(p);
    if (unfit) return error("bad_args", unfit);
    // A closed task the message names, in its words, detail or question texts, carries its status now (one-tap answers stay the owner's words).
    const noted = await store.tx(async (tx) => {
      const note = (t: string) => annotateClosedTasks(tx, ws, t);
      const questions: NonNullable<typeof p.questions> = [];
      for (const q of p.questions ?? []) questions.push({ ...q, question: await note(q.question) });
      return { ...p, text: await note(p.text), ...(p.detail ? { detail: await note(p.detail) } : {}), ...(p.questions ? { questions } : {}) };
    });
    const notice = noticeOf(noted, kind);
    if ("tooLong" in notice) return error("too_long", `the message with its detail and questions is ${notice.tooLong} characters, over ${NOTICE_TEXT}: shorten the text or the detail`);
    // The brake is checked inside the step, so a replay of a notice already recorded is not counted against itself.
    const held = await a.step(name, () =>
      store.tx(async (tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        // `task`: this task, or another open one assigned to the caller that the message is about.
        const about = p.task === undefined ? a.task : (await tx.query(`select id from core.tasks where workspace_id = $1 and number = $2 and assignee_agent_id = $3 and ${OPEN_TASK()}`, [ws, p.task, a.agent])).rows[0]?.id;
        if (about === undefined) return { code: "not_your_task", why: `task #${p.task} is not an open task assigned to you: pass this task or one of yours that the message is about` };
        const task = TaskId.parse(about);
        // Fleet work tells the owner something now only when the owner alone can act on it (ownerGate, as for a question).
        // A report goes at once only about the run a schedule filed (the one the owner scheduled); any other is gated as an alert.
        const unscheduled = kind === "report" && (task !== a.task || !(await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and created_by->>'kind' = 'schedule'", [ws, a.task])).rowCount);
        // Answer buttons ask something whatever the kind says, so they count as a decision here and at the brake.
        const asks = kind === "decision" || notice.questions !== undefined;
        if (asks || kind === "alert" || unscheduled || p.owner !== undefined) {
          // Both the run's own task and the one the notice names: naming another task of yours never leaves fleet work.
          const isAlert = kind === "alert" && !asks;
          const bad = (await ownerGate(tx, ws, { task: a.task, agent: a.agent, call: p.owner, asks, alert: isAlert })) ?? (task === a.task ? undefined : await ownerGate(tx, ws, { task, agent: a.agent, call: p.owner, asks, alert: isAlert }));
          if (bad) return { code: bad.code, why: bad.why };
        }
        const limit = await notifyBrake(tx, ws, { agent: a.agent, task, kind, hasQuestions: notice.questions !== undefined, now: e.now(), timezone: e.facts().timezone, key: { source: "core", id: a.effectKey(name) } });
        if (limit) return { code: "notify_limit", why: limit };
        const subject = subjectOf(p.owner);
        await recordNotice(tx, ws, { source: "core", key: a.effectKey(name), actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, task, notice: { ...notice, ...(subject ? { subject } : {}) } });
        return null;
      }),
    );
    // A step journaled before `task` existed holds the brake's words alone.
    const refused = z.union([z.object({ code: z.string(), why: z.string() }), z.string().transform((why) => ({ code: "notify_limit", why }))]).nullable().parse(held);
    if (refused) return error(refused.code, refused.why);
    // A notice with one-tap answers asks something, so it never waits for the digest (notify/index.ts).
    return ok((kind === "done" || kind === "info") && !notice.questions ? "queued for the owner's next digest" : "queued for the owner's channels");
  },
  chat_post: async ({ a, name }) =>
    answer(
      a.act(name, async (w, by) => {
        const r = await postOperatorAsk(w, by, { task: a.task, agent: a.agent });
        if (isRefusal(r)) return r;
        return { text: `posted the operator ask on your chat #${r.number}${r.relayed ? ", with its reply notice queued for the channel" : " (the chat has no connected channel yet, so its thread is where it is)"}` };
      }),
    ),
  notify_recent: async ({ e, ws, read }, p) => {
    const all = await read((tx) => recentNotices(tx, ws, e.now(), RECENT_PAGE, p.before));
    // Whole notices up to a reply that stays readable (one notice's text is cut to fit on its own); the rest is the next page.
    const page: { cursor: string; notice: (typeof all)[number]["notice"] }[] = [];
    let size = 200;
    for (const r of all) {
      let n = r.notice;
      while (JSON.stringify(n).length > RECENT_ENTRY_CHARS) n = { ...n, text: `${n.text.slice(0, Math.floor(n.text.length / 2))}…` };
      size += JSON.stringify(n).length + 1;
      if (page.length && size > RECENT_PAGE_CHARS) break;
      page.push({ cursor: r.cursor, notice: n });
    }
    const last = page.at(-1);
    const more = last && (page.length < all.length || all.length === RECENT_PAGE);
    return ok(JSON.stringify({ notices: page.map((x) => x.notice), ...(more ? { more_before: last.cursor } : {}) }));
  },
} satisfies Partial<Handlers>;
