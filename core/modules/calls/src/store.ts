import { isMap, type HostApi } from "@aidenhq/core-sdk";

// The module's own rows: the calls, what was said in them, and the switch the refusals throw.

export type Query = HostApi["db"]["query"];
export type Call = {
  id: string;
  event_id: string | null;
  url: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  event: unknown;
  series_id: string | null;
  manual: boolean;
  by_link: boolean;
  joined_at: Date | null;
  recap: string | null;
  /** Asked in the call and left for the owner. */
  questions: string[];
  state: "due" | "live" | "done";
  phase: string | null;
  outcome: string | null;
  queued_at: Date | null;
  missing_since: Date | null;
  ended_at: Date | null;
};

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v instanceof Date ? v : String(v)));
const must = (v: unknown): Date => new Date(v instanceof Date ? v : String(v));
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

const callOf = (r: Record<string, unknown>): Call => ({
  id: String(r.id),
  event_id: text(r.event_id),
  url: String(r.url),
  title: String(r.title),
  starts_at: must(r.starts_at),
  ends_at: must(r.ends_at),
  event: isMap(r.event) ? r.event : null,
  series_id: text(r.series_id),
  manual: r.manual === true,
  by_link: r.by_link === true,
  joined_at: date(r.joined_at),
  recap: text(r.recap),
  questions: Array.isArray(r.questions) ? r.questions.map(String) : [],
  state: r.state === "live" || r.state === "done" ? r.state : "due",
  phase: text(r.phase),
  outcome: text(r.outcome),
  queued_at: date(r.queued_at),
  missing_since: date(r.missing_since),
  ended_at: date(r.ended_at),
});

export async function calls(q: Query, where: string, params: unknown[] = []): Promise<Call[]> {
  return (await q(`select * from calls where ${where}`, params)).rows.map(callOf);
}

export const live = async (q: Query): Promise<Call | undefined> => (await calls(q, "state = 'live'"))[0];

/** The owner's word on an event, or on a series: on every occurrence, so it replaces what was said about single ones. */
export async function decide(q: Query, key: string, join: boolean): Promise<void> {
  await q("delete from wanted where key in (select id from upcoming where series_id = $1)", [key]);
  await q("insert into wanted (key, answer) values ($1, $2) on conflict (key) do update set answer = excluded.answer, at = now()", [key, join]);
}

export type Card = { kind: string; call: string | null; about: string; words: string | null; typed: boolean };
/** The key to ask the owner under; the same question again has the same one. */
export async function cardKey(q: Query, c: { kind: "join" | "here" | "share" | "tell"; about: string; call?: string; words?: string; typed?: boolean }): Promise<string> {
  const { rows } = await q("insert into cards (call_id, kind, about, words, typed) values ($1, $2, $3, $4, $5) on conflict (call_id, kind, about) do update set about = excluded.about returning key", [c.call ?? null, c.kind, c.about, c.words ?? null, c.typed ?? false]);
  return String(rows[0]?.key);
}
export async function cardOf(q: Query, key: string): Promise<Card | undefined> {
  const r = (await q("select kind, call_id, about, words, typed from cards where key::text = $1", [key])).rows[0];
  return r && { kind: String(r.kind), call: text(r.call_id), about: String(r.about), words: text(r.words), typed: r.typed === true };
}
/** Takes questions back from the owner's chat. One that can't be is let go: it only ever expires. */
export async function closeCards(ctx: HostApi, where: string, params: unknown[] = []): Promise<void> {
  for (const { key } of (await ctx.db.query(`select key from cards where ${where}`, params)).rows) {
    await ctx.host("owner.withdraw", { key: String(key) }).catch((e: unknown) => console.error(`calls: a question could not be taken back: ${e instanceof Error ? e.message : String(e)}`));
    await ctx.db.query("delete from cards where key = $1", [key]);
  }
}

/** How often it goes back into one call that broke off by itself. */
const REJOINS = 3;
/** Whether it goes back into a call that broke off: one it was in, and was not told to leave. The work pass asks for it. */
export async function goBack(q: Query, id: string): Promise<boolean> {
  const { rowCount } = await q("update calls set phase = 'rejoining', rejoins = rejoins + 1, people = null, pair = false, missing_since = null where id::text = $1 and state = 'live' and joined_at is not null and rejoins < $2", [id, REJOINS]);
  return (rowCount ?? 0) > 0;
}

/** Refusals in a row after which Aiden stops joining by itself until the owner says so. */
const REFUSALS = 2;
export const REFUSED = new Set(["refused", "not_admitted", "bot_check"]);

/** Ends a call Aiden was asked into, once: it is never joined again. A refusal counts towards the pause. */
export async function finish(q: Query, id: string, outcome: string): Promise<void> {
  const { rowCount } = await q("update calls set state = 'done', outcome = $2, phase = null where id::text = $1 and state <> 'done'", [id, outcome]);
  if (rowCount && REFUSED.has(outcome)) await q("update control set refusals = refusals + 1, paused = paused or refusals + 1 >= $1", [REFUSALS]);
}

export type Control = { paused: boolean; boot: string | null; after: number; address: string | null; calendar: boolean | null; signedOutTold: boolean; ownerPhoto: string | null };
export async function control(q: Query): Promise<Control> {
  const r = (await q("select * from control")).rows[0] ?? {};
  return { paused: r.paused === true, boot: text(r.boot), after: Number(r.after ?? 0), address: text(r.address), calendar: typeof r.calendar === "boolean" ? r.calendar : null, signedOutTold: r.signed_out_told === true, ownerPhoto: text(r.owner_photo) };
}
