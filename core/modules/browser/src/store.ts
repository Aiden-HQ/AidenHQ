import { z, type HostApi } from "@aidenhq/core-sdk";
import { COMMAND_DEADLINE_MS, CONTROL_DEADLINE_MS } from "./contract.ts";

// Who holds the browser, in the module's own tables. Every change is one transaction over the one `control` row, locked first, so
// two callers never both take it. Nothing here talks to the service: `sync` (control.ts) tells it afterwards.

export type Q = { query: HostApi["db"]["query"] };
const Int = z.coerce.number().int();
const Control = z.object({
  boot: z.string().nullable(),
  instance: z.string().nullable(),
  generation: Int,
  acked: Int,
  holder: z.enum(["free", "agent", "owner"]),
  task: z.string().nullable(),
  viewer: z.string().nullable(),
  since: z.coerce.date(),
  turn: Int,
  running: z.string().nullable(),
  uncertain: z.boolean(),
  // A step still inside its time; an agent idle, and an owner's page gone, past theirs.
  busy: z.boolean(),
  idle: z.boolean(),
  unseen: z.boolean(),
});
export type Control = z.infer<typeof Control>;
export const HANDOFF_KINDS = ["sign_in", "code", "challenge", "blocked", "other"] as const;
const Handoff = z.object({ id: z.string(), task: z.string(), kind: z.enum(HANDOFF_KINDS), reason: z.string(), created_at: z.coerce.date(), expires_at: z.coerce.date(), asked: z.boolean(), expired: z.boolean(), unasked: z.boolean() });
export type Handoff = z.infer<typeof Handoff>;

/** An agent that makes no step for this long gives the browser back. */
const IDLE = "5 minutes";
/** How long the owner keeps control once their page is gone: long enough to fetch a code on the phone. */
const UNSEEN = "10 minutes";
/** How long a question to the owner keeps the browser. */
const ANSWER_WITHIN = "60 minutes";
/** A question that never reached the owner (the call that asked it was lost). */
const UNASKED = "2 minutes";
/** The longest a step can still be running: control handed to it, then its own time. */
const STEP = `${(CONTROL_DEADLINE_MS + COMMAND_DEADLINE_MS) / 1000} seconds`;

const SELECT = `select boot, instance, generation, acked, holder, task, viewer, since, turn, running, uncertain,
  running is not null and running_until > now() as busy,
  seen_at < now() - interval '${IDLE}' as idle, seen_at < now() - interval '${UNSEEN}' as unseen from control`;
export const read = async (q: Q): Promise<Control> => Control.parse((await q.query(SELECT)).rows[0]);
export const lock = async (q: Q): Promise<Control> => Control.parse((await q.query(`${SELECT} for update`)).rows[0]);
export async function openHandoff(q: Q): Promise<Handoff | undefined> {
  const { rows } = await q.query(`select id, task, kind, reason, created_at, expires_at, asked, expires_at <= now() as expired, not asked and created_at < now() - interval '${UNASKED}' as unasked from handoffs where outcome is null`);
  return rows[0] ? Handoff.parse(rows[0]) : undefined;
}

/** What came of a question to the owner. `replied` and `closed` are the task's own news: nobody has to be told. */
type Outcome = "done" | "skipped" | "expired" | "interrupted" | "refused" | "replied" | "closed";
const KNOWN: readonly Outcome[] = ["refused", "replied", "closed"];
export const settle = (q: Q, h: Handoff, outcome: Outcome) => q.query("update handoffs set outcome = $2, told_at = case when $3 then now() end where id = $1 and outcome is null", [h.id, outcome, KNOWN.includes(outcome)]);

type Holder = { holder: "free" } | { holder: "agent"; task: string } | { holder: "owner"; viewer: string };
/** Changes who holds the browser: a new generation, so nothing the last holder asked for still runs. Free with nobody asked for ends the turn. */
export async function hold(q: Q, c: Control, to: Holder, why = "the browser is free"): Promise<Control> {
  const free = to.holder === "free" && !(await openHandoff(q));
  if (free) await q.query("insert into ended_turns (turn, outcome) values ($1, $2) on conflict do nothing", [c.turn, why]);
  await q.query(
    `update control set generation = generation + 1, holder = $1, task = $2, viewer = $3, since = now(), seen_at = now(), running = null, running_until = null,
       turn = turn + $4`,
    [to.holder, to.holder === "agent" ? to.task : null, to.holder === "owner" ? to.viewer : null, free ? 1 : 0],
  );
  return read(q);
}

/** The holder and any question end because what they acted on is gone (the browser started again). Always a new generation, so a page that saw the last browser acts on nothing in this one. */
export async function interrupt(q: Q, c: Control, why: string): Promise<void> {
  const h = await openHandoff(q);
  if (h) await settle(q, h, "interrupted");
  await hold(q, c, { holder: "free" }, why);
}

/** Marks a step as started. */
export const start = async (q: Q, id: string) => q.query(`update control set running = $1, running_until = now() + interval '${STEP}', seen_at = now()`, [id]);
/** Marks it as over. What may have happened stays marked until a later step ends well; a refused one says nothing about it. */
export const ended = (q: Q, id: string, how: "done" | "refused" | "unknown") => q.query("update control set uncertain = $2 = 'unknown' or (uncertain and not ($2 = 'done' and running is not distinct from $1)), running = case when running = $1 then null else running end, seen_at = case when holder = 'agent' then now() else seen_at end", [id, how]);
/** The question reached the owner. What ended it meanwhile found no question to end, so it is owed again. */
export const reached = (q: Q, id: string) => q.query("update handoffs set asked = true, told_at = case when outcome = any($2) then now() end where id = $1", [id, KNOWN]);
/** Whether these reached the owner was never heard (the call was lost): as if they did, so one that did ends there too. */
export const unheard = (q: Q) => q.query(`update handoffs set asked = true where not asked and created_at < now() - interval '${UNASKED}'`);
export const ask = (q: Q, h: { id: string; task: string; kind: Handoff["kind"]; reason: string }) => q.query(`insert into handoffs (id, task, kind, reason, expires_at) values ($1, $2, $3, $4, now() + interval '${ANSWER_WITHIN}')`, [h.id, h.task, h.kind, h.reason]);
