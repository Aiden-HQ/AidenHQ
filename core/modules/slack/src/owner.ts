// The owner's button presses from Slack, as the Slack source logs them on the attesting `slack` connection:
//   slack.action   (`owner_question:<n>`, value: the question's id) a tap on a module's question in the owner's DM with the bot:
//                  the kernel answers it with the words shown (src/question.ts);
//   slack.action   a press on one of the owner's buttons (`owner_tap:<n>`, value `{ l, t, w? }`): its label is the owner's
//                  reply on task `t`, bound to the exact wait `w` when the buttons asked a question;
//   reply.outcome  the kernel's word on that reply, which this module shows on the pressed message;
//   slack.pair     a pairing code the webhook held, redeemed once its event committed;
//   slack.due      the module's own: what the two events above owe in I/O (a redraw, a pairing), done in the work pass.
// slack.action and slack.pair are vendor events (database only): they record, and emit `slack.due` for the Slack and kernel
// calls. reply.outcome and slack.due are the module's own work and may call out.
// Only the attested owner counts. Each press is keyed by its message (`<channel>:<message ts>`): the first label wins and
// any later press on that message applies nothing (it only redraws the recorded result). The press's response_url never
// rides in the event: the Slack source keeps it in `responses` under the press's trigger id.
import { text as str, type HostApi, isMap } from "@aidenhq/core-sdk";
import { botCall } from "./live.ts";
import { SlackError } from "./source.ts";
import { noteRefused } from "./pair.ts";
import { QUESTION_TAP, questionPress } from "./question.ts";

type Query = HostApi["db"]["query"];
export type Delivered = { position: string; source: string; connection?: string; kind: string; actor: unknown; body: unknown };
export type Effect = { kind: "answer"; position: string; question: string; option: number; label: string; shown: string } | { kind: "reply"; position: string; task: string; wait?: string; exact?: true; body: string } | { kind: "emit"; position: string; event: "slack.due"; body: { redraw: string; key: string } | { pair: string } };

const TAP = "owner_tap:";
// What the owner sees must be what is sent: printable ASCII, at most Slack's button length (the rendering's rule).
const LABEL = /^[\x20-\x7E]{1,75}$/;
const SECTION_MAX = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
const dataOf = (e: Delivered): Record<string, unknown> => (isMap(e.body) && isMap(e.body.data) ? e.body.data : {});
const fromOwner = (e: Delivered) => isMap(e.actor) && e.actor.kind === "connector" && e.actor.connection === "slack" && e.actor.attestedOwner === true;

// A button this core rendered: a visible label, a task id and, when present, a wait name. Anything else claims nothing.
function tapOf(value: string): { l: string; t: string; w?: string } | undefined {
  let v: unknown;
  try {
    v = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!isMap(v) || typeof v.l !== "string" || !LABEL.test(v.l) || typeof v.t !== "string" || !UUID.test(v.t)) return undefined;
  if (v.w !== undefined && (typeof v.w !== "string" || !v.w)) return undefined;
  return { l: v.l, t: v.t, ...(typeof v.w === "string" ? { w: v.w } : {}) };
}

const lineOf = (t: Record<string, unknown>) => (t.outcome === "applied" ? `✓ You chose: ${str(t.label)}` : "Already answered, or the question changed.");

// The pressed message with its buttons replaced by one line saying what happened. Best effort, as Slack's own
// response_url is: the outcome is already recorded, and a later press redraws it.
async function redraw(q: Query, ctx: HostApi, trigger: string, t: Record<string, unknown>): Promise<void> {
  const r = await q("select url from responses where trigger = $1", [trigger]);
  const url = str(r.rows[0]?.url);
  if (!url) return;
  const line = lineOf(t);
  // The message as Slack showed it, its buttons replaced by the line; with no blocks, its text (within a section's limit).
  const m = isMap(t.message) ? t.message : {};
  const text = str(m.text);
  const kept = Array.isArray(m.blocks) ? m.blocks.filter((b) => isMap(b) && b.type !== "actions") : text ? [{ type: "section", text: { type: "mrkdwn", text: text.slice(0, SECTION_MAX) } }] : [];
  await ctx.http
    .fetch({
      url,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replace_original: true, text: text || line, blocks: [...kept, { type: "context", elements: [{ type: "plain_text", text: line }] }] }),
    })
    .catch(() => undefined);
}

// A tap on a module's question: the paired owner's own, in their DM with the bot. The kernel checks the words shown.
async function onQuestion(q: Query, e: Delivered): Promise<Effect[]> {
  const d = dataOf(e);
  const user = isMap(e.actor) ? str(e.actor.externalId) : "";
  const press = questionPress(str(d.action), str(d.value), d.message);
  if (!fromOwner(e) || !press) return [];
  const dm = (await q("select 1 from owner_dm where owner = $1 and channel = $2", [user, str(d.channel)])).rows[0];
  return dm ? [{ kind: "answer", position: e.position, ...press }] : [];
}

async function onTap(q: Query, ctx: HostApi, e: Delivered): Promise<Effect[]> {
  const d = dataOf(e);
  if (!fromOwner(e) || !str(d.action).startsWith(TAP)) return [];
  const tap = tapOf(str(d.value));
  const channel = str(d.channel);
  const ts = str(d.message_ts);
  const trigger = str(d.trigger);
  if (!tap || !channel || !ts) return [];
  const key = `${channel}:${ts}`;
  const won = await ctx.db.tx(async (t) => {
    await t.query("insert into taps (key, position, trigger, label, task, wait, message) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [
      key, e.position, trigger, tap.l, tap.t, tap.w ?? null, isMap(d.message) ? JSON.stringify(d.message) : null,
    ]);
    return (await t.query("select position, label, outcome, message from taps where key = $1", [key])).rows[0];
  });
  if (!won) return [];
  // Settled already: this press (a later one, or the first one replayed) only redraws the recorded result, in the work pass.
  if (won.outcome !== null) return trigger ? [{ kind: "emit", position: e.position, event: "slack.due", body: { redraw: trigger, key } }] : [];
  if (won.position !== e.position) return [];
  return [{ kind: "reply", position: e.position, task: tap.t, ...(tap.w ? { wait: tap.w, exact: true as const } : {}), body: tap.l }];
}

const ownWork = (e: Delivered) => e.source === "slack" && isMap(e.actor) && e.actor.kind === "system" && isMap(e.body);

async function onOutcome(q: Query, ctx: HostApi, e: Delivered): Promise<void> {
  if (!ownWork(e) || !isMap(e.body)) return;
  const outcome = e.body.outcome === "applied" ? "applied" : "refused";
  const { rows } = await q("update taps set outcome = coalesce(outcome, $2) where position = $1 returning trigger, label, outcome, message", [str(e.body.position), outcome]);
  const t = rows[0];
  if (t) await redraw(q, ctx, str(t.trigger), t);
}

// Slack's own failures (a status with no error name, or the names it gives a service that is down): retried, never read as "no".
const TRANSIENT = /^(\d+|internal_error|fatal_error|service_unavailable|request_timeout|ratelimited)$/;

// Whether the DM is the bot's own with this person: the bot can open only its own DMs, so a DM the owner sent someone else
// (delivered through their account's events) is not one.
async function botDmWith(ctx: HostApi, channel: string, user: string): Promise<boolean> {
  // Slack refusing the question (the bot is not in that conversation) answers no; its own failure (a status, a rate limit) is retried.
  const info = await botCall(ctx, "conversations.info", { channel }).catch((err: unknown) => (err instanceof SlackError && !TRANSIENT.test(err.code) ? undefined : Promise.reject(err)));
  const c = isMap(info?.channel) ? info.channel : undefined;
  return c?.is_im === true && c.user === user;
}

// The due pass's redraw of a press already settled: the recorded result.
async function redrawDue(q: Query, ctx: HostApi, trigger: string, key: string): Promise<void> {
  const { rows } = await q("select label, outcome, message from taps where key = $1 and outcome is not null", [key]);
  if (rows[0]) await redraw(q, ctx, trigger, rows[0]);
}

// A pairing code held by the webhook, redeemed once its event committed: the kernel has then accepted the account, so a
// code is never spent for a sign-in that is gone. The DM it came in, when it is the bot's, becomes the owner's command
// DM. The held code goes only once the pairing settled, so a failed step is retried by the subscriber.
async function onPair(q: Query, ctx: HostApi, key: string): Promise<void> {
  const { rows } = await q("select code, owner, channel from pending_pairs where key = $1", [key]);
  const held = rows[0];
  if (!held) return;
  const [owner, channel] = [str(held.owner), str(held.channel)];
  if (!(await botDmWith(ctx, channel, owner))) {
    console.error(`slack: a pairing code from ${owner} came in a DM that is not the bot's; it was not used`);
    await noteRefused(ctx).catch(() => undefined);
  } else {
    // The DM first: a retry after the code is spent still finds it, and a refused code leaves only a DM with the bot.
    await q("insert into owner_dm (owner, channel) values ($1, $2) on conflict (owner) do update set channel = excluded.channel", [owner, channel]);
    const r = await ctx.host("pairing.redeem", { connection: "slack", code: str(held.code), identity: owner });
    if (!isMap(r) || r.paired !== true) {
      console.error(`slack: a pairing code from ${owner} was refused (${isMap(r) ? str(r.why) : ""})`);
      await noteRefused(ctx).catch(() => undefined);
    }
  }
  await q("delete from pending_pairs where key = $1", [key]);
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  if (handler !== "owner_input") throw new Error(`no handler ${handler}`);
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind === "slack.action") out.push(...(str(dataOf(e).action).startsWith(QUESTION_TAP) ? await onQuestion(ctx.db.query, e) : await onTap(ctx.db.query, ctx, e)));
    else if (e.kind === "reply.outcome") await onOutcome(ctx.db.query, ctx, e);
    else if (e.kind === "slack.pair") {
      const key = str(dataOf(e).key);
      if (key) out.push({ kind: "emit", position: e.position, event: "slack.due", body: { pair: key } });
    } else if (e.kind === "slack.due" && ownWork(e) && isMap(e.body)) {
      if (typeof e.body.pair === "string") await onPair(ctx.db.query, ctx, e.body.pair);
      if (typeof e.body.redraw === "string" && typeof e.body.key === "string") await redrawDue(ctx.db.query, ctx, e.body.redraw, e.body.key);
    }
  }
  return out;
}
