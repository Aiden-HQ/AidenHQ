// Meetings' subscribers (C3, C4). Handlers only record: `on_drive` notes a Drive document the log announced, `on_published`
// marks a publication owed to the filer. The one dispatcher (`work`, on `meetings.due` and the tick) does the owed work:
// it files each publication's actions as tasks through the core's writer and settles the publication only once the core
// shows every filing key, and it hands Nora the Drive files and source revisions that are due, claimed so a dead run's
// claim expires and the rows come due again. Each event's row changes and effects commit under its position, so a retried
// batch replays the first answer instead of acting on rows already claimed or backed off.
import { dateIn, deliverBatch, deliverEach, EVENT_BUDGET_MS, isMap, type HostApi } from "@aidenhq/core-sdk";
import { inline, type Action } from "./extraction.ts";
import { words } from "./text.ts";

type Query = HostApi["db"]["query"];
export const AGENT = "meetings";
export const ROUTINE = "meetings.meeting-work";
export const DUE = "meetings.due";
const TICK = "meetings.tick";
// Effects one dispatcher pass returns at most (the kernel takes 500 a batch); the rest stay due and the pass asks again.
const PASS_EFFECTS = 200;
// Publications one pass looks at; the lease a dispatch holds its rows for.
const PASS_PUBLICATIONS = 25;
const LEASE = "30 minutes";

export type Delivered = { position: string; source: string; connection?: string; kind: string; body: unknown; at?: string };
type Out =
  | { kind: "enqueue"; agent: string; routine: string; body: Record<string, unknown>; of?: string[] }
  | ({ kind: "create_task"; title: string; body: string; key: string; dedupe_closed: true; labels: string[]; priority: "low" | "medium" | "high"; evidence: Record<string, unknown>; of?: string[] } & ({ owner: true } | { agent: string }))
  | { kind: "emit"; event: string; body: Record<string, unknown> };
export type Effect = { position: string } & Out;

const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
// as: a publication's actions and a meeting's attendees are this module's own stored values, written by saveNote and upsertMeeting.
const fromJson = <T>(v: unknown): T => v as T;
const KINDS = new Set(["enqueue", "create_task", "emit"]);
const stored = (effects: unknown): Effect[] =>
  Array.isArray(effects) ? effects.filter((o): o is Effect => isMap(o) && typeof o.kind === "string" && KINDS.has(o.kind)) : [];
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

// A meeting older than this at filing time files no tasks: backfilled notes of old meetings are history, not open loops.
const MAX_FILING_AGE_DAYS = 14;

/** The filing key of one meeting action: the core answers for it (open or closed), so an action is never filed twice. */
export const filingKey = (meetingId: string, actionKey: string): string => `meeting:${meetingId}:${actionKey}`;

/** The owner's own name against an action's owner text, for a publication that predates `mine`: the full name, or the first name alone. */
function ownerMatches(actionOwner: string | null, ownerName: string | undefined): boolean {
  if (!actionOwner || !ownerName) return false;
  const a = words(actionOwner);
  const full = words(ownerName);
  const first = full[0];
  return (full.length > 0 && full.every((w) => a.includes(w))) || (first !== undefined && a.length === 1 && a[0] === first);
}

type Attendee = { name?: string; email?: string };
/** The attendees a commitment's owner text names (every word of it in the attendee's name). */
function attendeesNamed(who: string, attendees: Attendee[]): Attendee[] {
  const want = words(who).filter((w) => w.length > 1);
  return want.length ? attendees.filter((p) => p.name && want.every((w) => words(p.name ?? "").includes(w))) : [];
}

/** The one attendee a commitment's owner text names; none or several: undefined, the commitment's person is not verified. */
function counterpartyOf(who: string, attendees: Attendee[]): { name: string; address?: string } | undefined {
  const hit = attendeesNamed(who, attendees);
  const [one] = hit;
  return hit.length === 1 && one?.name ? { name: one.name, ...(one.email ? { address: one.email.toLowerCase() } : {}) } : undefined;
}

type Teammate = { key: string; name: string };
/** The one enabled teammate whose whole name an action's owner text is (case-insensitive); none or several: undefined. */
function teammateOf(who: string | null, roster: Teammate[]): Teammate | undefined {
  const want = (who ?? "").trim().toLowerCase();
  const hit = want ? roster.filter((t) => t.name.trim().toLowerCase() === want) : [];
  return hit.length === 1 ? hit[0] : undefined;
}

/** The install's enabled agents, from the core's team directory. */
async function teamRoster(host: HostApi["host"]): Promise<Teammate[]> {
  const raw = await host("agents.directory", { connections: [] });
  return (Array.isArray(raw) ? raw : []).flatMap((t) => (isMap(t) && t.enabled === true && typeof t.key === "string" && typeof t.name === "string" ? [{ key: t.key, name: t.name }] : []));
}

type Found = { key: string; open: boolean };
/** The filing keys the core shows, any status, read back (never assumed). */
async function found(host: HostApi["host"], keys: string[]): Promise<Map<string, Found>> {
  const out = new Map<string, Found>();
  let after: string | undefined;
  if (!keys.length) return out;
  do {
    const r = await host("tasks.find", { keys, ...(after ? { after } : {}) });
    const tasks = isMap(r) && Array.isArray(r.tasks) ? r.tasks : [];
    for (const t of tasks) {
      if (!isMap(t) || !Array.isArray(t.filings)) continue;
      for (const f of t.filings) if (isMap(f) && typeof f.key === "string" && keys.includes(f.key)) out.set(f.key, { key: f.key, open: t.status === "open" || t.status === "waiting_owner" });
    }
    after = isMap(r) && typeof r.next === "string" ? r.next : undefined;
  } while (after);
  return out;
}

async function ownerSettings(host: HostApi["host"]): Promise<{ name?: string; timezone: string }> {
  const got = await host("settings.read", { keys: ["timezone", "owner_name"] });
  const at = (k: string) => (isMap(got) && isMap(got[k]) ? str(got[k].value) : undefined);
  const name = at("owner_name");
  return { ...(name ? { name } : {}), timezone: at("timezone") ?? "UTC" };
}


/**
 * One action as the task code files for it: the owner's own (`meeting-action`), or another person's commitment (`waiting-on`),
 * filed only when the owner organised the meeting or is owed the deliverable, and only for the one attendee its owner text names.
 * An action the owner gave to a teammate by name (they ran the meeting, or the extraction says they asked) is that agent's task.
 */
export function taskFor(a: Action, m: { id: string; title: string; start_at: string; attendees: Attendee[]; html_link?: string | undefined; organized_by_owner?: boolean | undefined; dated?: boolean | undefined }, owner: { name?: string; timezone: string }, legacy: boolean, position: string | null, roster: Teammate[] = []): Out | undefined {
  if (!a.key) return undefined;
  if (m.dated === false || Date.now() - Date.parse(m.start_at) > MAX_FILING_AGE_DAYS * 86_400_000) return undefined;
  const mine = a.mine ?? ownerMatches(a.owner, owner.name);
  // Publications made before `mine` existed file only the owner's own actions: others' commitments start from the switch.
  if (!mine && (legacy || !a.owner)) return undefined;
  const teammate = mine ? undefined : teammateOf(a.owner, roster);
  // An explicit `asked_by_owner: false` stands, and a name that is also one or several attendees' is no verified teammate.
  const given = teammate !== undefined && a.asked_by_owner !== false && (m.organized_by_owner === true || a.asked_by_owner === true) && attendeesNamed(a.owner ?? "", m.attendees).length === 0;
  const who = mine || given ? undefined : counterpartyOf(a.owner ?? "", m.attendees);
  // Another person's commitment needs a verified person, and a reason for the owner to follow it: they ran the meeting or are owed it.
  if (!mine && !given && (!who || (a.mine === undefined && ownerMatches(a.owner, owner.name)) || !(m.organized_by_owner === true || a.owed_to_owner === true))) return undefined;
  const due = typeof a.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.due) ? a.due : undefined;
  const day = dateIn(Date.parse(m.start_at), owner.timezone);
  const body = [
    "## Source",
    "",
    `Meeting: ${inline(m.title)} (${day})`,
    ...(a.source_quote ? [`Quote: "${inline(a.source_quote)}"`] : []),
    ...(a.deadline ? [`Deadline: ${inline(a.deadline)}${due ? ` (${due})` : ""}`] : []),
    "",
    "## Reason",
    "",
    mine ? "The owner took this on in the meeting." : given ? `The owner asked ${inline(teammate.name)} to take this on in the meeting.` : `${inline(a.owner ?? "Someone")} took this on in the meeting.`,
    "",
    "## Suggested action",
    "",
    mine || given ? inline(a.action) : "Check it was done; Open Loops follows it up.",
  ].join("\n");
  const origin = { connection: "meetings", account: "", conversation: m.id, at: m.start_at, ...(m.html_link ? { url: m.html_link } : {}) };
  const soon = due !== undefined && due <= dateIn(Date.now() + 86_400_000, owner.timezone);
  const of = position ? { of: [position] } : {};
  if (mine) {
    return { kind: "create_task", owner: true, title: inline(a.action).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["meeting-action"], priority: soon ? "high" : "medium", evidence: { origin, ...(due ? { due } : {}) }, ...of };
  }
  if (given) return { kind: "create_task", agent: teammate.key, title: inline(a.action).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["meeting-action"], priority: soon ? "high" : "medium", evidence: { origin, ...(due ? { due } : {}) }, ...of };
  if (!who) return undefined;
  return { kind: "create_task", owner: true, title: inline(`${who.name}: ${a.action}`).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["waiting-on"], priority: "low", evidence: { origin, counterparty: who, ...(due ? { due } : {}) }, ...of };
}

const backoffMin = (fails: number): number => Math.min(2 ** fails, 60);

/** The publications owed their filing: files each missing action's task, settles one the core shows complete. */
async function file(q: Query, host: HostApi["host"], out: Out[]): Promise<boolean> {
  const { rows } = await q(
    `select p.meeting_id, p.rev, p.actions, p.legacy, p.position, p.fails from publications p where p.filed_at is null and p.next_at <= now() and (p.claim is null or p.claim_until < now())
     order by p.next_at, p.rev limit ${PASS_PUBLICATIONS} for update skip locked`,
  );
  if (!rows.length) return false;
  const owner = await ownerSettings(host);
  const roster = await teamRoster(host);
  let more = false;
  for (const r of rows) {
    if (out.length >= PASS_EFFECTS) {
      more = true;
      break;
    }
    const { rows: ms } = await q("select id, title, start_at, attendees, html_link, organized_by_owner, dated, deleted from meetings where id = $1", [r.meeting_id]);
    const m = ms[0];
    const actions = Array.isArray(r.actions) ? fromJson<Action[]>(r.actions) : [];
    const meeting = m && { id: String(m.id), title: String(m.title), start_at: m.start_at instanceof Date ? m.start_at.toISOString() : String(m.start_at), attendees: Array.isArray(m.attendees) ? fromJson<Attendee[]>(m.attendees) : [], ...(str(m.html_link) ? { html_link: str(m.html_link) } : {}), organized_by_owner: m.organized_by_owner === true, dated: m.dated !== false };
    // A meeting that lost its last source is retired: its publication settles without filing anything.
    const wanted = meeting && m?.deleted !== true ? actions.flatMap((a) => { const t = taskFor(a, meeting, owner, r.legacy === true, str(r.position) ?? null, roster); return t && t.kind === "create_task" ? [t] : []; }) : [];
    const have = await found(host, wanted.map((t) => t.key));
    const missing = wanted.filter((t) => !have.has(t.key));
    const fails = Number(r.fails) || 0;
    if (!missing.length) {
      await q("update publications set filed_at = now(), next_at = null, fails = 0, claim = null, claim_until = null where meeting_id = $1 and rev = $2", [r.meeting_id, r.rev]);
      continue;
    }
    out.push(...missing);
    // The next look reads the core back; a refused or lost effect is asked for again, backing off.
    await q("update publications set fails = $3, next_at = now() + make_interval(mins => $4), claim = null where meeting_id = $1 and rev = $2", [r.meeting_id, r.rev, fails + 1, backoffMin(fails)]);
  }
  return more;
}

/** Hands Nora the Drive files and source revisions that are due, claimed until the lease ends. */
async function hand(q: Query, position: string, out: Out[]): Promise<void> {
  const files = await q(
    `update files set claim = $1, claim_until = now() + interval '${LEASE}', fails = fails + 1,
       next_at = now() + make_interval(mins => least(power(2, least(fails + 1, 6))::int, 60))
     where file_id in
       (select file_id from files where next_at <= now() and (claim is null or claim_until < now())
          and (read_revision is null or (listed_revision is not null and revision_newer(listed_revision, read_revision)))
        order by next_at limit 25 for update skip locked) returning file_id`,
    [position],
  );
  const sources = await q(
    `update sources set claim = $1, claim_until = now() + interval '${LEASE}' where id in
       (select id from sources where status in ('pending', 'matched', 'unmatched', 'failed') and next_at <= now() and (claim is null or claim_until < now()) order by next_at limit 25 for update skip locked) returning id`,
    [position],
  );
  if (!files.rowCount && !sources.rowCount) return;
  out.push({ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: { kind: "meetings.work", claim: position, files: files.rowCount, sources: sources.rowCount, text: "Meet documents and sources wait for you. Follow your skill meeting-notes: call meetings_scan with this claim." } });
}

async function work(q: Query, host: HostApi, position: string): Promise<Out[]> {
  const out: Out[] = [];
  const more = await file(q, host.host, out);
  await hand(q, position, out);
  if (more) out.push({ kind: "emit", event: DUE, body: {} });
  return out;
}

const DOC_MIME = "application/vnd.google-apps.document";
// Meet's own names: the transcript and the Gemini notes (a Drive feed carries every file, so the name picks them out).
const MEET_NAME = /transcript|notes by gemini/i;

/** A Drive document the log announced: noted as owed by the revision it names, nothing read from Drive here. */
async function onDrive(q: Query, e: Delivered): Promise<Out[]> {
  const b = isMap(e.body) ? e.body : {};
  const data = isMap(b.data) ? b.data : {};
  const fileId = str(data.file_id) ?? str(b.object);
  if (!fileId || data.mime_type !== DOC_MIME || !MEET_NAME.test(str(b.text) ?? "")) return [];
  // A replay's log time is not the file's time: the announcement's own revision decides, and the listing time only shows.
  const listed = str(data.modified_time) ?? str(b.occurred_at) ?? new Date().toISOString();
  const announced = str(b.revision);
  // Only a revision newer than the one already announced is news, and it is owed only while newer than what was read.
  await q(
    `insert into files (file_id, account, title, listed_at, listed_revision, announced_at, next_at) values ($1, $2, $3, $4, $5, clock_timestamp(), '-infinity')
     on conflict (file_id) do update set account = coalesce(excluded.account, files.account), title = excluded.title,
       listed_at = greatest(files.listed_at, excluded.listed_at),
       listed_revision = case when excluded.listed_revision is null then files.listed_revision
         when files.listed_revision is null or revision_newer(excluded.listed_revision, files.listed_revision) then excluded.listed_revision
         else files.listed_revision end,
       announced_at = case when excluded.listed_revision is not null
           and (files.listed_revision is null or revision_newer(excluded.listed_revision, files.listed_revision))
         then excluded.announced_at else files.announced_at end,
       next_at = case when excluded.listed_revision is not null
           and (files.listed_revision is null or revision_newer(excluded.listed_revision, files.listed_revision))
           and (files.read_revision is null or revision_newer(excluded.listed_revision, files.read_revision))
         then '-infinity'::timestamptz else files.next_at end`,
    [fileId, str(data.account) ?? null, str(b.text) ?? null, listed, announced ?? null],
  );
  return [{ kind: "emit", event: DUE, body: {} }];
}

/** A publication the source announced: its filing is due, and it keeps the event's position (the authority its tasks carry). */
async function onPublished(q: Query, e: Delivered): Promise<Out[]> {
  const b = isMap(e.body) ? e.body : {};
  const data = isMap(b.data) ? b.data : {};
  const meeting = str(b.resource) ?? str(b.object);
  const rev = typeof data.rev === "number" ? data.rev : Number(str(b.revision));
  if (!meeting || !Number.isFinite(rev)) return [];
  await q("update publications set position = coalesce(position, $3), next_at = case when filed_at is null then '-infinity'::timestamptz else next_at end where meeting_id = $1 and rev = $2", [meeting, rev, e.position]);
  return [{ kind: "emit", event: DUE, body: {} }];
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "on_drive" && handler !== "own") throw new Error(`meetings has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  // One dispatcher pass a batch, at its first wake.
  const wake = events.find((e) => e.kind === DUE || e.kind === TICK)?.position;
  const tag = (position: string, out: Out[]): Effect[] => out.map((o) => ({ position, ...o }));
  if (handler === "own" && wake !== undefined) {
    return deliverEach(
      ctx,
      events,
      stored,
      async (e, { query: q }) => tag(e.position, e.position === wake ? await work(q, ctx, e.position) : []),
      EVENT_BUDGET_MS,
      handler,
    );
  }
  return deliverBatch(
    ctx,
    events,
    stored,
    async (e, { query: q }) => tag(e.position, handler === "on_drive" ? await onDrive(q, e) : e.kind === "meeting_published" ? await onPublished(q, e) : []),
    handler,
  );
}
