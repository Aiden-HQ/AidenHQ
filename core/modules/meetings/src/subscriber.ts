// Meetings' subscribers (C3, C4). Handlers only record: `on_drive` notes a Drive document the log announced, `on_published`
// marks a publication owed to the filer. The one dispatcher (`work`, on `meetings.due` and the tick) does the owed work:
// it files each publication's actions as tasks through the core's writer and settles the publication only once the core
// shows every filing key, and it hands Nora the Drive files and source revisions that are due, claimed so a dead run's
// claim expires and the rows come due again. Each event's row changes and effects commit under its position, so a retried
// batch replays the first answer instead of acting on rows already claimed or backed off. Each unit is bounded by the call's
// deadline: a cut commits only the units that finished, returns their effects plus a continuation, and leaves the rest due.
import { dateIn, deliverBatch, EVENT_BUDGET_MS, isMap, isPassCut, PassCut, passRead, passRoom, RetryAt, type HostApi } from "@aidenhq/core-sdk";
import { onCall } from "./call.ts";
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
  | ({ kind: "create_task"; title: string; body: string; key: string; dedupe_closed: true; reconcile?: true; labels: string[]; priority: "low" | "medium" | "high"; evidence: Record<string, unknown>; of?: string[] } & ({ owner: true } | { agent: string }))
  | { kind: "emit"; event: string; body: Record<string, unknown> };
export type Effect = { position: string } & Out;

const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
// as: a publication's actions and a meeting's attendees are this module's own stored values, written by saveNote and upsertMeeting.
const fromJson = <T>(v: unknown): T => v as T;
const KINDS = new Set(["enqueue", "create_task", "emit"]);
const stored = (effects: unknown): Effect[] =>
  Array.isArray(effects) ? effects.filter((o): o is Effect => isMap(o) && typeof o.kind === "string" && KINDS.has(o.kind)) : [];
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const tag = (position: string, out: Out[]): Effect[] => out.map((o) => ({ position, ...o }));
const receiptKey = (position: string) => `own|${position}`;
const stageKey = (position: string) => `own|${position}|staged`;
const claimPrefix = (position: string) => `own|${position}|`;

/** A transaction in the work pass: its body commits only when it finishes with room left. If the room runs out while a read is
 *  in flight, the pass stops waiting and the transaction rolls back rather than committing work the pass gave up on. */
async function passTx<T>(ctx: HostApi, what: string, run: (q: Query) => Promise<T>, o: { reserve?: number } = {}): Promise<T> {
  const room = ctx.call.deadline() - Date.now() - (o.reserve ?? 3_000);
  if (room <= 0) throw new PassCut(what);
  let cut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tx = ctx.db.tx(async ({ query }) => {
    const out = await run(query);
    if (cut) throw new PassCut(what);
    return out;
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cut = true;
      reject(new PassCut(what));
    }, room);
  });
  try {
    return await Promise.race([tx, timeout]);
  } catch (err) {
    if (isPassCut(err)) void tx.catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Effects a completed unit commits are staged with its rows; the final write adds the continuation and moves them to the
 *  event's complete receipt, so a pass cut or redelivered half-way resumes rather than replaying a partial answer. */
const appendStaged = (q: Query, key: string, effects: Effect[]) =>
  effects.length
    ? q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do update set effects = deliveries.effects || excluded.effects, at = now()", [key, JSON.stringify(effects)])
    : Promise.resolve();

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
async function teamRoster(ctx: Pick<HostApi, "call">, host: HostApi["host"]): Promise<Teammate[]> {
  const raw = await passRead(ctx, "reading the team directory", () => host("agents.directory", { connections: [] }));
  return (Array.isArray(raw) ? raw : []).flatMap((t) => (isMap(t) && t.enabled === true && typeof t.key === "string" && typeof t.name === "string" ? [{ key: t.key, name: t.name }] : []));
}

type Found = { key: string; open: boolean; evidence?: Record<string, unknown> };
/** The filing keys the core shows, any status, read back (never assumed). */
async function found(ctx: Pick<HostApi, "call">, host: HostApi["host"], keys: string[]): Promise<Map<string, Found>> {
  const out = new Map<string, Found>();
  let after: string | undefined;
  if (!keys.length) return out;
  do {
    const r = await passRead(ctx, "reading filed tasks", () => host("tasks.find", { keys, ...(after ? { after } : {}) }));
    const tasks = isMap(r) && Array.isArray(r.tasks) ? r.tasks : [];
    for (const t of tasks) {
      if (!isMap(t) || !Array.isArray(t.filings)) continue;
      for (const f of t.filings) {
        if (isMap(f) && typeof f.key === "string" && keys.includes(f.key)) {
          out.set(f.key, { key: f.key, open: t.status === "open" || t.status === "waiting_owner", ...(isMap(f.evidence) ? { evidence: f.evidence } : {}) });
        }
      }
    }
    after = isMap(r) && typeof r.next === "string" ? r.next : undefined;
  } while (after);
  return out;
}

async function ownerSettings(ctx: Pick<HostApi, "call">, host: HostApi["host"]): Promise<{ name?: string; timezone: string }> {
  const got = await passRead(ctx, "reading the owner's settings", () => host("settings.read", { keys: ["timezone", "owner_name"] }));
  const at = (k: string) => (isMap(got) && isMap(got[k]) ? str(got[k].value) : undefined);
  const name = at("owner_name");
  return { ...(name ? { name } : {}), timezone: at("timezone") ?? "UTC" };
}

/** The owner's timezone for an event delivery, whose deadline has no room for a pass reserve. */
async function callTimezone(host: HostApi["host"]): Promise<string> {
  const got = await host("settings.read", { keys: ["timezone"] });
  return (isMap(got) && isMap(got.timezone) ? str(got.timezone.value) : undefined) ?? "UTC";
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
    return { kind: "create_task", owner: true, title: inline(a.action).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["meeting-action"], priority: soon ? "high" : "medium", evidence: { origin, deadline: a.deadline ?? null, ...(due ? { due } : {}) }, ...of };
  }
  if (given) return { kind: "create_task", agent: teammate.key, title: inline(a.action).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["meeting-action"], priority: soon ? "high" : "medium", evidence: { origin, deadline: a.deadline ?? null, ...(due ? { due } : {}) }, ...of };
  if (!who) return undefined;
  return { kind: "create_task", owner: true, title: inline(`${who.name}: ${a.action}`).slice(0, 500), body, key: filingKey(m.id, a.key), dedupe_closed: true, labels: ["waiting-on"], priority: "low", evidence: { origin, counterparty: who, deadline: a.deadline ?? null, ...(due ? { due } : {}) }, ...of };
}

const deadlineKey = (a: Action): string => JSON.stringify([a.deadline ?? null, a.due ?? null]);

const backoffMin = (fails: number): number => Math.min(2 ** fails, 60);
type Pass = { position: string; stage: string; out: Effect[]; held: Set<string> };

async function releasePublication(ctx: HostApi, token: string): Promise<boolean> {
  try {
    await passTx(ctx, "releasing a publication claim", (q) => q("update publications set claim = null, claim_until = null where claim = $1", [token]), { reserve: 1_000 });
    return true;
  } catch (err) {
    if (isPassCut(err)) return false;
    throw err;
  }
}

/** The publications owed their filing: claims a bounded page with skip-locked semantics, then reads the core and finalizes
 *  each publication in its own bounded transaction, so no row lock is held across a host call. */
async function file(ctx: HostApi, pass: Pass): Promise<boolean> {
  const prefix = claimPrefix(pass.position);
  const token = `${prefix}${crypto.randomUUID()}`;
  pass.held.add(token);
  let rows: Record<string, unknown>[];
  try {
    rows = await passTx(ctx, "claiming due publications", async (q) => {
      const claimed = await q(
        `with due as (
           select ctid, next_at, rev from publications
           where filed_at is null and next_at <= now() and (claim is null or claim_until < now() or starts_with(claim, $2))
           order by next_at, rev limit ${PASS_PUBLICATIONS}
           for update skip locked
         ), claimed as (
           update publications p set claim = $1, claim_until = now() + interval '${LEASE}'
           from due where p.ctid = due.ctid
           returning p.meeting_id, p.rev, p.actions, p.legacy, p.position, p.fails, due.next_at as order_at, due.rev as order_rev
         )
         select meeting_id, rev, actions, legacy, position, fails from claimed order by order_at, order_rev`,
        [token, prefix],
      );
      // Hold the staged row until this claim commits, so a pass finalization that started on a cut waits for the claims before releasing them.
      if (claimed.rowCount) await q("select 1 from deliveries where position = $1 for update", [pass.stage]);
      return claimed.rows;
    });
  } catch (err) {
    if (isPassCut(err)) return true;
    pass.held.delete(token);
    throw err;
  }
  if (!rows.length) {
    pass.held.delete(token);
    return false;
  }
  try {
    const owner = await ownerSettings(ctx, ctx.host);
    const roster = await teamRoster(ctx, ctx.host);
    for (const r of rows) {
      if (pass.out.length >= PASS_EFFECTS || !passRoom(ctx)) return true;
      const meetingId = String(r.meeting_id);
      const where = [r.meeting_id, r.rev, token];
      const { rows: ms } = await passRead(ctx, `reading the meeting for publication ${meetingId}`, () => ctx.db.query(
        "select id, title, start_at, attendees, html_link, organized_by_owner, dated, deleted from meetings where id = $1",
        [r.meeting_id],
      ));
      const m = ms[0];
      const actions = Array.isArray(r.actions) ? fromJson<Action[]>(r.actions) : [];
      const meeting = m && { id: String(m.id), title: String(m.title), start_at: m.start_at instanceof Date ? m.start_at.toISOString() : String(m.start_at), attendees: Array.isArray(m.attendees) ? fromJson<Attendee[]>(m.attendees) : [], ...(str(m.html_link) ? { html_link: str(m.html_link) } : {}), organized_by_owner: m.organized_by_owner === true, dated: m.dated !== false };
      // A meeting that lost its last source is retired: its publication settles without filing anything.
      const previous = meeting && m?.deleted !== true
        ? await passRead(ctx, `reading the previous publication for meeting ${meetingId}`, async () => {
            const { rows } = await ctx.db.query("select actions from publications where meeting_id = $1 and rev < $2 order by rev desc limit 1", [r.meeting_id, r.rev]);
            return Array.isArray(rows[0]?.actions) ? fromJson<Action[]>(rows[0].actions) : [];
          })
        : [];
      const priorDeadlines = new Map(previous.flatMap((a) => (a.key === undefined ? [] : [[a.key, deadlineKey(a)] as const])));
      const wanted = meeting && m?.deleted !== true ? actions.flatMap((a) => {
        const t = taskFor(a, meeting, owner, r.legacy === true, str(r.position) ?? null, roster);
        if (!t || t.kind !== "create_task") return [];
        const reconcile = a.key !== undefined && priorDeadlines.has(a.key) && priorDeadlines.get(a.key) !== deadlineKey(a);
        return [reconcile ? { ...t, reconcile: true as const } : t];
      }) : [];
      const have = await found(ctx, ctx.host, wanted.map((t) => t.key));
      const missing = wanted.filter((t) => {
        const prior = have.get(t.key);
        if (!prior) return true;
        if (!t.reconcile || !prior.open) return false;
        const evidence = prior.evidence;
        return !evidence || !Object.hasOwn(evidence, "deadline") || evidence.deadline !== t.evidence.deadline || (evidence.due ?? null) !== (t.evidence.due ?? null);
      });
      const fails = Number(r.fails) || 0;
      const effects = tag(pass.position, missing);
      const committed = await passTx(ctx, `finalizing publication ${meetingId}`, async (q) => {
        if (!missing.length) {
          const settled = await q("update publications set filed_at = now(), next_at = null, fails = 0, claim = null, claim_until = null where meeting_id = $1 and rev = $2 and claim = $3", where);
          return settled.rowCount > 0 ? [] : undefined;
        }
        // The next look reads the core back; a refused or lost effect is asked for again, backing off.
        const backed = await q(
          "update publications set fails = $4, next_at = now() + make_interval(mins => $5), claim = null, claim_until = null where meeting_id = $1 and rev = $2 and claim = $3 returning meeting_id",
          [...where, fails + 1, backoffMin(fails)],
        );
        if (!backed.rowCount) return undefined;
        await appendStaged(q, pass.stage, effects);
        return effects;
      });
      if (committed === undefined) continue;
      pass.out.push(...committed);
    }
    return false;
  } catch (err) {
    if (await releasePublication(ctx, token).catch(() => false)) pass.held.delete(token);
    if (!isPassCut(err)) throw err;
    return true;
  }
}

/** Hands Nora the Drive files and source revisions that are due, claimed until the lease ends, in one bounded transaction with
 *  the enqueue, so a cut rolls the claims back rather than leaving them held. */
async function hand(ctx: HostApi, pass: Pass): Promise<boolean> {
  if (!passRoom(ctx)) return true;
  try {
    const effects = await passTx(ctx, "claiming meetings files and sources", async (q) => {
      const files = await q(
        `update files set claim = $1, claim_until = now() + interval '${LEASE}', fails = fails + 1,
           next_at = now() + make_interval(mins => least(power(2, least(fails + 1, 6))::int, 60))
         where file_id in
           (select file_id from files where next_at <= now() and (claim is null or claim_until < now())
              and (read_revision is null or listed_revision is null or revision_newer(listed_revision, read_revision))
            order by next_at limit 25 for update skip locked) returning file_id`,
        [pass.position],
      );
      const sources = await q(
        `update sources set claim = $1, claim_until = now() + interval '${LEASE}' where id in
           (select id from sources where status in ('pending', 'matched', 'unmatched', 'failed') and next_at <= now() and (claim is null or claim_until < now()) order by next_at limit 25 for update skip locked) returning id`,
        [pass.position],
      );
      if (!files.rowCount && !sources.rowCount) return [];
      const enqueued = tag(pass.position, [{ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: { kind: "meetings.work", claim: pass.position, files: files.rowCount, sources: sources.rowCount, text: "Meet documents and sources wait for you. Follow your skill meeting-notes: call meetings_scan with this claim." } }]);
      await appendStaged(q, pass.stage, enqueued);
      return enqueued;
    });
    pass.out.push(...effects);
    return false;
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
}

async function work(ctx: HostApi, position: string): Promise<Effect[]> {
  const key = receiptKey(position);
  const stage = stageKey(position);
  let prior: unknown;
  try {
    const opened = await passTx(ctx, "opening the meetings pass receipt", async (q) => {
      await q("insert into deliveries (position, effects) values ($1, '[]') on conflict (position) do nothing", [stage]);
      // A final commit that was in flight during the open may have completed and deleted the stage: its answer wins.
      const complete = (await q("select effects from deliveries where position = $1", [key])).rows[0];
      if (complete) {
        await q("delete from deliveries where position = $1", [stage]);
        return { complete: true as const, effects: complete.effects };
      }
      return { complete: false as const, effects: (await q("select effects from deliveries where position = $1", [stage])).rows[0]?.effects };
    });
    if (opened.complete) return stored(opened.effects);
    prior = opened.effects;
  } catch (err) {
    if (isPassCut(err)) throw new RetryAt("meetings: the pass ran out of room starting its work: it runs again shortly", Date.now() + 1_000);
    throw err;
  }
  const out = stored(prior);
  const held = new Set<string>();
  const pass = { position, stage, out, held };
  const fileMore = await file(ctx, pass);
  const handed = out.some((e) => e.kind === "enqueue" && e.agent === AGENT && e.routine === ROUTINE);
  const handMore = handed ? false : out.length >= PASS_EFFECTS || !passRoom(ctx) ? true : await hand(ctx, pass);
  const more = fileMore || handMore;
  try {
    return await passTx(
      ctx,
      "storing the meetings pass answer",
      async (q) => {
        // A unit transaction still committing holds this row, so this wait sees its committed rows and staged effects together.
        const staged = (await q("select effects from deliveries where position = $1 for update", [stage])).rows[0];
        const effects = stored(staged?.effects);
        if (more) effects.push({ position, kind: "emit", event: DUE, body: {} });
        await q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do update set effects = excluded.effects, at = now()", [key, JSON.stringify(effects)]);
        if (held.size) await q("update publications set claim = null, claim_until = null where claim = any($1::text[])", [[...held]]);
        await q("delete from deliveries where position = $1", [stage]);
        return effects;
      },
      { reserve: 1_000 },
    );
  } catch (err) {
    if (isPassCut(err)) throw new RetryAt("meetings: the pass ran out of room storing its answer: it runs again shortly", Date.now() + 1_000);
    throw err;
  }
}

/** One `own` work batch: each event's receipt is replayed as the first answer, and the wake event runs the bounded work pass,
 *  its receipt committed with each unit so a cut returns the completed effects plus a continuation. */
async function ownBatch(ctx: HostApi, events: Delivered[], wake: string): Promise<Effect[]> {
  const start = Date.now();
  let fresh = 0;
  const out: Effect[] = [];
  for (const e of events) {
    const key = receiptKey(e.position);
    let prior: Record<string, unknown> | undefined;
    try {
      prior = (await passRead(ctx, "reading meetings' delivery receipt", () => ctx.db.query("select effects from deliveries where position = $1", [key]))).rows[0];
    } catch (err) {
      if (isPassCut(err)) throw new RetryAt("meetings: the pass ran out of room reading its delivery receipt: it runs again shortly", Date.now() + 1_000);
      throw err;
    }
    if (prior) {
      out.push(...stored(prior.effects));
      continue;
    }
    if (fresh > 0 && (Date.now() - start >= EVENT_BUDGET_MS || !passRoom(ctx))) {
      throw new RetryAt(`${fresh} events handled in ${Date.now() - start} ms: the rest run in the next call`, Date.now());
    }
    fresh++;
    if (e.position !== wake) {
      try {
        await passTx(ctx, "recording a meetings event", (q) => q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [key, "[]"]), { reserve: 1_000 });
      } catch (err) {
        if (isPassCut(err)) throw new RetryAt("meetings: the pass ran out of room recording an event: it runs again shortly", Date.now() + 1_000);
        throw err;
      }
      continue;
    }
    out.push(...(await work(ctx, e.position)));
  }
  return out;
}

const DOC_MIME = "application/vnd.google-apps.document";
// Meet's own names: the transcript and the Gemini notes (a Drive feed carries every file, so the name picks them out).
const MEET_NAME = /transcript|notes by gemini/i;

/** A Drive document the log announced: noted as owed by the revision it names (or the modified time it moved to when it names none), nothing read from Drive here. */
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
    `insert into files (file_id, account, title, listed_at, listed_revision, announced_at, next_at) values ($1, $2, $3, $4, $5, clock_timestamp(), now())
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
         then now()
         when excluded.listed_revision is null
           and files.listed_revision is null
           and excluded.listed_at > coalesce(files.read_at, '-infinity'::timestamptz)
         then now() else files.next_at end`,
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
  await q("update publications set position = coalesce(position, $3), next_at = case when filed_at is null then now() else next_at end where meeting_id = $1 and rev = $2", [meeting, rev, e.position]);
  return [{ kind: "emit", event: DUE, body: {} }, ...(await callNoted(q, meeting))];
}

/** A published meeting a call's transcript went into: the calls add-on tells the owner what came of it. */
async function callNoted(q: Query, meetingId: string): Promise<Out[]> {
  const { rows } = await q(
    `select s.file_id, m.title, m.extraction from meetings m join meeting_sources l on l.meeting_id = m.id join sources s on s.id = l.source_id
     where m.id = $1 and s.file_id like 'call:%' and s.status = 'processed' and m.extraction is not null`,
    [meetingId],
  );
  return rows.map((r) => {
    const x = fromJson<{ summary?: string; decisions?: unknown[]; actions?: unknown[] }>(r.extraction);
    return { kind: "emit", event: "meetings.call_noted", body: { call: String(r.file_id).slice("call:".length), title: String(r.title), summary: x.summary ?? "", decisions: x.decisions ?? [], actions: x.actions ?? [] } };
  });
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "on_drive" && handler !== "on_call" && handler !== "own") throw new Error(`meetings has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const timezone = handler === "on_call" && events.length ? await callTimezone(ctx.host) : "UTC";
  // One dispatcher pass a batch, at its first wake.
  const wake = events.find((e) => e.kind === DUE || e.kind === TICK)?.position;
  if (handler === "own" && wake !== undefined) return ownBatch(ctx, events, wake);
  return deliverBatch(
    ctx,
    events,
    stored,
    async (e, { query: q }) => {
      // A new source is work: the pass hands it to Nora now rather than at the next tick.
      if (handler === "on_call") return tag(e.position, (await onCall(q, e.body, timezone)) ? [{ kind: "emit", event: DUE, body: {} }] : []);
      return tag(e.position, handler === "on_drive" ? await onDrive(q, e) : e.kind === "meeting_published" ? await onPublished(q, e) : []);
    },
    handler,
  );
}
