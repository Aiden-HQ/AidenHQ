// The owner's own input from Slack, as the Slack source logs it on the attesting `slack` connection:
//   slack.command  `/aiden assign-channel <agent>`, `unassign-channel` or `channels` (the channel bindings);
//   slack.action   a press on one of the owner's buttons (`owner_tap:<n>`, value `{ l, t, w? }`): its label is the owner's
//                  reply on task `t`, bound to the exact wait `w` when the buttons asked a question;
//   reply.outcome  the kernel's word on that reply, which this module shows on the pressed message.
// Only the attested owner counts. Each press is keyed by its message (`<channel>:<message ts>`): the first label wins
// and any later press on that message applies nothing. The rows of one event are written under its position, so a rerun
// batch returns the same effects, which the kernel keys by position.
import type { HostApi } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export type Delivered = { position: string; source: string; connection?: string; kind: string; actor: unknown; body: unknown };
export type Effect = { kind: "reply"; position: string; task: string; wait?: string; body: string };

const TAP = "owner_tap:";
const CHANNEL = /^[CG][A-Z0-9]{6,}$/;
const AGENT = /^[a-z][a-z0-9-]{0,63}$/;
// What the owner sees must be what is sent: printable ASCII, at most Slack's button length (the rendering's rule).
const LABEL = /^[\x20-\x7E]{1,75}$/;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const dataOf = (e: Delivered): Record<string, unknown> => (isMap(e.body) && isMap(e.body.data) ? e.body.data : {});
const fromOwner = (e: Delivered) => isMap(e.actor) && e.actor.kind === "connector" && e.actor.connection === "slack" && e.actor.attestedOwner === true;
// The self-hosted app's `/aiden`, or a hosted app's own `/aiden-<slug>`.
const ownCommand = (c: string) => c === "/aiden" || /^\/aiden-[a-z0-9-]{1,25}$/.test(c);

function tapOf(value: string): { l: string; t: string; w?: string } | undefined {
  let v: unknown;
  try {
    v = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!isMap(v) || typeof v.l !== "string" || !LABEL.test(v.l) || typeof v.t !== "string" || !v.t) return undefined;
  return { l: v.l, t: v.t, ...(typeof v.w === "string" && v.w ? { w: v.w } : {}) };
}

// Best effort, as Slack's own response_url is: the outcome is already recorded.
async function respond(ctx: HostApi, url: string, body: Record<string, unknown>): Promise<void> {
  if (!url) return;
  await ctx.http.fetch({ url, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
}

async function onTap(q: Query, e: Delivered): Promise<Effect[]> {
  const d = dataOf(e);
  if (!fromOwner(e) || !str(d.action).startsWith(TAP)) return [];
  const tap = tapOf(str(d.value));
  const channel = str(d.channel);
  const ts = str(d.message_ts);
  if (!tap || !channel || !ts) return [];
  await q("insert into taps (key, position, label, task, wait, response_url, message_text) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [
    `${channel}:${ts}`, e.position, tap.l, tap.t, tap.w ?? null, str(d.response_url) || null, str(d.message_text) || null,
  ]);
  const first = await q("select position from taps where key = $1", [`${channel}:${ts}`]);
  if (first.rows[0]?.position !== e.position) return [];
  return [{ kind: "reply", position: e.position, task: tap.t, ...(tap.w ? { wait: tap.w } : {}), body: tap.l }];
}

// The pressed message with its buttons replaced by one line saying what happened.
async function onOutcome(q: Query, ctx: HostApi, e: Delivered): Promise<void> {
  if (e.source !== "slack" || !isMap(e.actor) || e.actor.kind !== "system" || !isMap(e.body)) return;
  const { rows } = await q("select label, response_url, message_text from taps where position = $1", [str(e.body.position)]);
  const t = rows[0];
  if (!t) return;
  const line = e.body.outcome === "applied" ? `✓ You chose: ${str(t.label)}` : "Already answered, or the question changed.";
  const text = str(t.message_text);
  await respond(ctx, str(t.response_url), {
    replace_original: true,
    text: text || line,
    blocks: [...(text ? [{ type: "section", text: { type: "mrkdwn", text } }] : []), { type: "context", elements: [{ type: "plain_text", text: line }] }],
  });
}

async function command(q: Query, e: Delivered): Promise<string | undefined> {
  const d = dataOf(e);
  const name = str(d.command);
  if (!ownCommand(name)) return undefined;
  if (!fromOwner(e)) return `Only the owner can use ${name}.`;
  const [cmd, agent] = (isMap(e.body) ? str(e.body.text) : "").trim().split(/\s+/);
  const channel = str(d.channel);
  if (cmd === "channels") {
    const { rows } = await q("select channel, agent from bindings order by channel");
    return rows.length ? rows.map((r) => `<#${str(r.channel)}> → ${str(r.agent)}`).join("\n") : "No channel is assigned to an agent.";
  }
  if (cmd !== "assign-channel" && cmd !== "unassign-channel") return `Use \`${name} assign-channel <agent-key>\`, \`${name} unassign-channel\` or \`${name} channels\`.`;
  if (!CHANNEL.test(channel)) return "Run it in a channel (a public or private channel, not a DM).";
  if (cmd === "unassign-channel") {
    await q("delete from bindings where channel = $1", [channel]);
    return `Done: <#${channel}> is no longer assigned.`;
  }
  if (!agent || !AGENT.test(agent)) return `Which agent? \`${name} assign-channel <agent-key>\``;
  const by = isMap(e.body) ? str(e.body.author) : "";
  await q("insert into bindings (channel, agent, by_user) values ($1, $2, $3) on conflict (channel) do update set agent = excluded.agent, by_user = excluded.by_user, at = now()", [channel, agent, by]);
  return `Done: <#${channel}> is assigned to ${agent}. Invite the bot to this channel if it isn't in it, then @mention it to hand ${agent} a task.`;
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "owner_input") throw new Error(`no handler ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind === "slack.action") out.push(...(await ctx.db.tx((t) => onTap(t.query, e))));
    else if (e.kind === "reply.outcome") await onOutcome(ctx.db.query, ctx, e);
    else if (e.kind === "slack.command") {
      const text = await ctx.db.tx((t) => command(t.query, e));
      if (text) await respond(ctx, str(dataOf(e).response_url), { response_type: "ephemeral", text });
    }
  }
  return out;
}
