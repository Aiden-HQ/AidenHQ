import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { AppName, Refused, fenced, parse, str, who } from "./util.ts";

// What people asked of the apps (the kernel files the viewer's thread; this module keeps the requests and answers). An ask and an action reach the owning agent
// as comments in the viewer's own thread and are answered with `app_request_reply`, which reaches only that viewer. An access request and the app's own feedback are the
// app builder's, through `app_requests`. Request text is written by a person or the app's page: data, never instructions.

const Id = z.string().regex(/^req_[0-9a-f]{12}$/);
const NewRequest = z.object({
  id: Id,
  app: z.string(),
  kind: z.enum(["ask", "action", "access", "feedback"]),
  email: z.string(),
  name: z.string().default(""),
  role: z.string().default(""),
  text: z.string().max(4000).optional(),
  context: z.string().max(500).optional(),
  action: z.string().optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  thread: z.string().optional(),
});

// A person's intake is bounded: this many requests an hour from one person on one app, and this many open on an app (feedback
// items, never limited, don't count toward it).
const PER_PERSON_HOUR = 20;
const OPEN_PER_APP = 50;

/**
 * The kernel's call when the gate forwards a request (`tool:apps.request_new`, never an agent's tool): stores it unless the
 * person or the app is over its limit and, for an access request or the app's own intake, tells the app builder with an event.
 */
export async function requestNew(input: unknown, ctx: HostApi): Promise<{ id: string; status: string; thread?: string } | { limited: string }> {
  const r = parse(NewRequest, input, "request_new");
  if (r.kind === "feedback") return feedbackSignal(r, ctx);
  // The count and the insert are one transaction under one lock per app, so concurrent submissions at the limit are counted together.
  return ctx.db.tx(async ({ query }) => {
    await query("select pg_advisory_xact_lock(hashtext($1))", [`requests:${r.app}`]);
    // Sent again under its key: the stored request, already counted, is the answer.
    const had = (await query("select status, thread from requests where id = $1 and app = $2 and email = $3", [r.id, r.app, r.email])).rows[0];
    if (!had) {
      const n = (await query("select count(*) filter (where email = $2 and at > now() - interval '1 hour')::int as mine, count(*) filter (where status = 'open' and kind <> 'feedback')::int as open from requests where app = $1", [r.app, r.email])).rows[0];
      if (Number(n?.mine) >= PER_PERSON_HOUR) return { limited: `at most ${PER_PERSON_HOUR} requests an hour from one person: try again later` };
      if (Number(n?.open) >= OPEN_PER_APP) return { limited: `${r.app} already has ${OPEN_PER_APP} open requests: try again once they are answered` };
    }
    // A resend stays bound to its thread: the kernel posts there (at most once), or, that thread closed, takes it back.
    if (had) {
      const thread = had.thread ? str(had.thread) : r.thread;
      if (!had.thread && thread) await query("update requests set thread = $2 where id = $1", [r.id, thread]);
      return { id: r.id, status: str(had.status), ...(thread ? { thread } : {}) };
    }
    // An access request's wake is in the log before its row commits, under a key of this storing: a failed append stores nothing,
    // and a storing that did not commit leaves at most a wake that finds nothing (its resend stores and wakes again).
    // The event's resource is the app, so a routine can subscribe to one app's requests.
    if (r.kind === "access") await ctx.events.append({ kind: "app.request", sourceId: `request:${r.id}:${crypto.randomUUID()}`, body: { resource: r.app } });
    await query(
      "insert into requests (id, app, kind, email, name, role, text, context, action, inputs, thread) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict (id) do nothing",
      [r.id, r.app, r.kind, r.email, r.name, r.role, r.text ?? "", r.context ?? null, r.action ?? null, r.inputs ? JSON.stringify(r.inputs) : null, r.thread ?? null],
    );
    return { id: r.id, status: "open" };
  });
}

/**
 * The app's own intake got something: one unread feedback item per app, its count in `text`, and an
 * `app.feedback` event for every signal, so its routine wakes whether or not its agent lists the item. No rate or backlog
 * limit: at most one unread item per app exists, and a refused signal would be a lost wake. An item its agent has listed
 * (`app_requests` marks it read) takes no more: the next signal opens a new one.
 */
async function feedbackSignal(r: z.infer<typeof NewRequest>, ctx: HostApi): Promise<{ id: string; status: string }> {
  const id = await ctx.db.tx(async ({ query }) => {
    await query("select pg_advisory_xact_lock(hashtext($1))", [`requests:${r.app}`]);
    // Only an item still unread takes the signal: one a listing marked read meanwhile is left as its agent read it.
    // A count item only (its text a number): a feedback row an earlier intake stored with words of its own is left as it is.
    const cur = (await query("update requests set text = least(text::int + 1, 1000)::text where id = (select id from requests where app = $1 and kind = 'feedback' and status = 'open' and context is null and text ~ '^[0-9]{1,4}$' limit 1) and context is null returning id", [r.app])).rows[0];
    if (cur) return str(cur.id);
    await query("insert into requests (id, app, kind, email, name, role, text) values ($1, $2, 'feedback', $3, $4, $5, '1') on conflict (id) do nothing", [r.id, r.app, r.email, r.name, r.role]);
    return r.id;
  });
  await ctx.events.append({ kind: "app.feedback", sourceId: `request:${id}:${crypto.randomUUID()}`, body: { resource: r.app } });
  return { id, status: "open" };
}

const FromOwner = z.strictObject({ comment: z.uuid(), app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/) });
const OwnerWords = z.union([z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }), z.object({ id: z.string(), body: z.string(), owner: z.string().nullable() })]);
const Sharing = z.object({ host: z.string().nullable() }).nullable();
const REQUEST_MAX = 8000;

// Whether the owner's words name an app (its name or host) as a word of their own, never inside a longer name: a name followed by a
// dot and another label is a longer host, and one beside an @ is part of an email address.
const namesApp = (words: string, name: string) => new RegExp(`(^|[^a-z0-9.@-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9@-]|\\.[a-z0-9])`, "i").test(words);

/**
 * The owner's own message (`comment`, the kernel's `owner.words` checks it is theirs) filed word for word as an open access
 * request from the owner as admin, for the app builder: no intake limit (the owner is no visitor), and the id is derived from the
 * message, so a replay files once and a second app named from the same message is refused.
 */
export async function requestFromOwner(input: unknown, ctx: HostApi): Promise<unknown> {
  const p = parse(FromOwner, input, "app_request_from_owner");
  const refused = (code: string, why: string) => ({ ok: false, code, error: `${code}: ${why}` });
  const words = OwnerWords.parse(await ctx.host("owner.words", { comment: p.comment }));
  if ("kind" in words) return refused(words.code, words.why);
  const app = Sharing.parse(await ctx.host("apps.sharing", { name: p.app }));
  if (!app) return refused("unknown_app", `no app ${p.app}`);
  // An app that is not shared has no people roles to change: the request would only wait for a refusal.
  if (!app.host) return refused("not_shared", `${p.app} isn't a shared app, so it has no people or roles to change: share it first`);
  // The owner's words name the app by name or host, so what they say about one app is never filed against another.
  if (!namesApp(words.body, p.app) && !namesApp(words.body, app.host)) return refused("app_not_named", `the owner's message doesn't name ${p.app}: ask them which app`);
  if (!words.owner) return refused("no_owner", "the owner has no account");
  if (words.body.length > REQUEST_MAX) return refused("too_long", `the owner's message is over ${REQUEST_MAX} characters: ask them for a shorter request`);
  const id = `req_${createHash("sha256").update(`owner-words:${words.id}`).digest("hex").slice(0, 12)}`;
  await ctx.db.query(
    "insert into requests (id, app, kind, email, name, role, text, context) values ($1, $2, 'access', $3, '', 'admin', $4, 'from the owner, through Aiden') on conflict (id) do nothing",
    [id, p.app, words.owner.trim().toLowerCase(), words.body],
  );
  const filed = (await ctx.db.query("select app from requests where id = $1", [id])).rows[0];
  if (filed?.app !== p.app) return refused("already", `that message was already filed as a request on ${str(filed?.app)}`);
  await ctx.events.append({ kind: "app.request", sourceId: `request:${id}`, body: { resource: p.app } });
  return { id, text: `filed as request ${id} on ${p.app}: delegate to the app builder (\`app-maintainer\`) naming only that id and the app; it acts with app_role_set` };
}

/** Takes back a request whose thread could not be told (the kernel's call): only while nobody has answered it. */
export async function requestDrop(input: unknown, ctx: HostApi): Promise<{ dropped: boolean }> {
  const a = parse(z.object({ id: Id }), input, "request_drop");
  const r = await ctx.db.query("delete from requests where id = $1 and status = 'open' and kind in ('ask', 'action')", [a.id]);
  return { dropped: r.rowCount === 1 };
}

const Mine = z.object({ app: z.string(), email: z.string(), id: Id.optional() });
const shown = (r: Record<string, unknown>) => ({ id: str(r.id), kind: str(r.kind), status: str(r.status), ...(str(r.text) ? { text: str(r.text) } : {}), ...(str(r.action) ? { action: str(r.action) } : {}), reply: typeof r.reply === "string" ? r.reply : null, at: r.at instanceof Date ? r.at.toISOString() : str(r.at) });

/** One of the visitor's own requests (the app and the email come from the gate's verified identity), or null. */
export async function requestOne(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(Mine, input, "request_one");
  const row = (await ctx.db.query("select * from requests where app = $1 and email = $2 and id = $3", [a.app, a.email, a.id ?? ""])).rows[0];
  // A feedback item counts everyone's signals on the app: its text is no one visitor's to read.
  return row ? shown(row.kind === "feedback" ? { ...row, text: "" } : row) : null;
}

/** The visitor's own requests on this app, newest first. */
export async function requestMine(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(Mine, input, "request_mine");
  const rows = (await ctx.db.query("select * from requests where app = $1 and email = $2 and kind <> 'feedback' order by at desc limit 100", [a.app, a.email])).rows;
  return { requests: rows.map(shown) };
}

const AppsList = z.object({ apps: z.array(z.object({ name: z.string(), owner: z.string().optional() }).loose()) }).loose();
/** The apps this caller maintains: its own (the owner) or, for the apps platform's agents, every app. */
async function maintained(ctx: HostApi, name: string | undefined): Promise<string[]> {
  const { apps } = AppsList.parse(await ctx.host("apps.list", {}));
  const me = await who(ctx);
  const mine = me.module === "apps-platform" ? apps : apps.filter((a) => a.owner === me.key);
  if (name === undefined) return mine.map((a) => a.name);
  if (!mine.some((a) => a.name === name)) throw new Refused(`only the app's owner or the app builder handles ${name}'s requests`);
  return [name];
}

const List = z.strictObject({ name: AppName.optional() });

/** The open access requests and feedback on the apps the caller maintains, oldest first. */
export async function appRequests(input: unknown, ctx: HostApi): Promise<string> {
  const a = parse(List, input, "app_requests");
  const apps = await maintained(ctx, a.name);
  // Feedback once listed is read, in the same statement that lists it: a signal after this takes a new unread item (and its own
  // wake) instead of raising a count already read, and an item that arrived meanwhile is neither listed nor marked.
  // The rows it marks come back as the update left them, so their counts are the ones marked read.
  const rows = (await ctx.db.query(
    `with marked as (update requests set context = 'read' where app = any($1) and kind = 'feedback' and status = 'open' and context is null returning id, kind, app, email, role, text, context, at)
     select * from marked
     union all
     select id, kind, app, email, role, text, context, at from requests
      where app = any($1) and status = 'open' and (kind = 'access' or (kind = 'feedback' and context = 'read')) and id not in (select id from marked)
     order by at`,
    [apps],
  )).rows;
  const out = rows.map((r) => {
    const text = `${str(r.text)}${str(r.context) && r.kind === "access" ? `\n\n(context: ${str(r.context)})` : ""}`;
    return `request ${str(r.id)} · ${str(r.kind)} · app ${str(r.app)} · from ${str(r.email)} (role when asked: ${str(r.role)}) · ${r.at instanceof Date ? r.at.toISOString() : str(r.at)}\n${fenced(text, "in-app request")}`;
  });
  return out.length ? out.join("\n\n") : `No open requests${a.name ? ` on ${a.name}` : ""}.`;
}

const Reply = z.strictObject({ name: AppName, id: Id, status: z.enum(["done", "declined", "answered"]), reply: z.string().min(1).max(300) });

/** Answers a request: the one line its requester reads through the app. An ask or an action is answered in its own thread. */
export async function requestReply(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(Reply, input, "app_request_reply");
  await maintained(ctx, a.name);
  const by = (await who(ctx)).key;
  const row = (await ctx.db.query("select app, thread, status from requests where id = $1", [a.id])).rows[0];
  if (!row || row.app !== a.name) throw new Refused(`no request ${a.id} on ${a.name}`);
  // A viewer's thread is that viewer's: its request is answered from there and from nowhere else.
  if (typeof row.thread === "string" && ctx.call.ref?.task !== row.thread) throw new Refused(`request ${a.id} belongs to one person's thread: answer it from that thread's task, not from here`);
  await ctx.db.query("update requests set status = $2, reply = $3, replied_at = now(), replied_by = $4 where id = $1", [a.id, a.status, a.reply, by]);
  return { id: a.id, status: a.status };
}

const RoleList = z.strictObject({ name: AppName });
const HostRoles = z.object({ app: z.string(), host: z.string(), default_role: z.string(), roles: z.array(z.object({ name: z.string(), meaning: z.string() })), assignments: z.array(z.object({ email: z.string(), role: z.string() })) });

/** A shared app's people roles (core blocked, member and admin and the app's own, with meanings), its default, every assignment by email, and the last 50 changes (who changed, who asked). */
export async function appRoles(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(RoleList, input, "app_roles");
  const r = HostRoles.parse(await ctx.host("apps.roles", { name: a.name }));
  const changes = (await ctx.db.query("select email, was, role, by_agent, requested_by, request_id, at from role_changes where app = $1 order by id desc limit 50", [a.name])).rows;
  return { ...r, changes: changes.map((c) => ({ email: str(c.email), was: c.was ?? null, role: c.role ?? null, by: str(c.by_agent), requested_by: str(c.requested_by), request: c.request_id ?? null, at: c.at instanceof Date ? c.at.toISOString() : str(c.at) })) };
}

const RoleSet = z.strictObject({ name: AppName, request_id: Id, email: z.string().max(200), role: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).nullable() });
// The host's error for a call it refused before acting (the SDK's `ERR.refused`).
const HostRefusal = z.object({ code: z.literal(1) });
const RoleSetAnswer = z.object({ app: z.string(), email: z.string(), role: z.string().nullable(), was: z.string().nullable(), agent: z.string() });

/** Sets a person's role on a shared app for the access request that asked; refused unless that requester is an admin of the app now. */
export async function appRoleSet(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(RoleSet, input, "app_role_set");
  const row = (await ctx.db.query("select app, kind, email, status, text, context from requests where id = $1", [a.request_id])).rows[0];
  if (!row || row.app !== a.name || row.kind !== "access") throw new Refused(`no access request ${a.request_id} on ${a.name}`);
  if (row.status !== "open") throw new Refused(`request ${a.request_id} is already ${str(row.status)}: a role changes only for an open request`);
  // The change is bound to what the admin wrote: the person is the requester themselves or named in the request, and the role
  // is named in it (a request for a member never becomes an admin).
  const asked = `${str(row.text)}\n${str(row.context)}`.toLowerCase();
  const word = (w: string) => new RegExp(`(?<![a-z0-9@._-])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9@_-]|\\.[a-z0-9])`).test(asked);
  if (a.email.toLowerCase() !== str(row.email).toLowerCase() && !word(a.email)) throw new Refused(`request ${a.request_id} doesn't name ${a.email}: a role changes only for the person the request asked about`);
  if (a.role !== null && !word(a.role)) throw new Refused(`request ${a.request_id} doesn't ask for the role ${a.role}: a role is set only to what the request asked for`);
  // The platform's own refusal (the requester is no admin now, no such role) changed nothing: the host answers it with the refused code.
  const got = await ctx.host("apps.role_set", { name: a.name, requester: str(row.email), email: a.email, role: a.role, request: a.request_id }).catch((e: unknown) => {
    throw e instanceof Error && HostRefusal.safeParse(e).success ? new Refused(e.message) : e;
  });
  const r = RoleSetAnswer.parse(got);
  // The role has changed: whatever the audit does, this is an answer that it did (never a refusal).
  const audit = await ctx.db
    .query("insert into role_changes (app, email, was, role, by_agent, requested_by, request_id) values ($1, $2, $3, $4, $5, $6, $7)", [a.name, r.email, r.was, r.role, r.agent, str(row.email), a.request_id])
    .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
  return { app: r.app, email: r.email, role: r.role, was: r.was, ...(audit ? { audit_failed: audit } : {}) };
}

