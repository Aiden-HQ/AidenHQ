import { z } from "zod";
import { read } from "../events/index.ts";
import { Principal, type Delivery, type PolicyCall, type RequestPolicy, type Tier, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { isTeam, TEAM_FRESH_MS, teamIdentity } from "./principal.ts";

// Who can see a bound run's answer, from the members snapshot the settle run records at each admission (`core.ask_audiences`,
// read with the identity source's facts in `core.principal_facts`). Without a fresh snapshot the audience is what the ask's own
// event proves, and that fails closed: a group's other members are unknown, so `anyone`; only a direct conversation with the
// agent or the owner is the asker alone. Delivery needs a fresh snapshot.

export type Member = { principal: Principal; agent: boolean };

/** How long a members snapshot stands for the conversation: an older one is looked up again at the next admission. */
export const AUDIENCE_FRESH_MS = 30 * 60_000;



/** A recipient as releases name them: `<issuer>:<id>`. */
const recipientKey = (p: Pick<Principal, "subject">): string => `${p.subject.issuer}:${p.subject.id}`;

const anyone = (issuer: string, id: string, f: { verifiedAt?: string | null; org?: string | null; email?: string | null } = {}): Principal => ({ subject: { issuer, id }, represents: null, org: f.org ?? null, email: f.email ?? null, team: false, verifiedAt: f.verifiedAt ?? null, delegation: null });
// The member the fallback cannot name: everyone else who may be in a group. Never team, never a recipient a release names.
const UNKNOWN: Member = { principal: anyone("aidenhq", "unknown-members"), agent: false };
// Ours: the agent addressed, or the owner in a direct message to them.
const OURS: Member = { principal: { ...anyone("aidenhq", "ours"), team: true }, agent: true };

const Facts = z.object({ member: z.boolean().nullable(), guest: z.boolean().nullable(), org: z.string().nullable(), email: z.string().nullable(), verified_at: z.date().nullable() });
const SnapRow = Facts.extend({ issuer: z.string(), subject: z.string(), is_agent: z.boolean(), fetched_at: z.date(), whole: z.boolean().nullable() });
/** A person as the identity source says now: verified only with its facts, team only by its rule; with none, an unverified `anyone`. */
const personOf = (issuer: string, subject: string, f: z.infer<typeof Facts>, identity: { issuer: string; org: string } | null, now: Date): Principal => {
  const team = f.member !== null && f.guest !== null && f.verified_at !== null && isTeam({ issuer, member: f.member, guest: f.guest, org: f.org, verified_at: f.verified_at }, identity, now);
  // A verification stands as long as a team one does: older, the person is unverified until looked up again.
  const current = f.verified_at !== null && now.getTime() - f.verified_at.getTime() <= TEAM_FRESH_MS;
  return { ...anyone(issuer, subject, { verifiedAt: current ? (f.verified_at?.toISOString() ?? null) : null, org: f.org, email: f.email }), team };
};
const FACTS = "select member, guest, org, email, verified_at from core.principal_facts where workspace_id = $1 and issuer = $2 and subject = $3";
// `whole`: every row says its members are the conversation's whole readership (a DM, a private conversation); a public
// channel's never are, so it is never a one-to-one.
type Snapshot = { at: Date; members: Member[]; whole: boolean };

/**
 * The newest members snapshot among the asks `where` selects, with each member's identity facts; undefined when none. Snapshots
 * recorded at the same instant are read as one, the union of their members: the wider audience holds.
 */
async function snapshot(tx: Tx, ws: WorkspaceId, where: { sql: string; args: unknown[] }, now: Date): Promise<Snapshot | undefined> {
  const { rows } = await tx.query(
    `with mine as (select a.ask_id, a.fetched_at from core.ask_audiences a join core.asks k on k.workspace_id = a.workspace_id and k.id = a.ask_id
                   where a.workspace_id = $1 and ${where.sql}),
          newest as (select distinct ask_id from mine where fetched_at = (select max(fetched_at) from mine))
     select distinct on (a.issuer, a.subject) a.issuer, a.subject, a.is_agent, a.fetched_at,
       bool_and(a.whole) over () as whole, f.member, f.guest, f.org, f.email, f.verified_at from core.ask_audiences a
     join newest n on n.ask_id = a.ask_id
     left join core.principal_facts f on f.workspace_id = a.workspace_id and f.issuer = a.issuer and f.subject = a.subject
     where a.workspace_id = $1 order by a.issuer, a.subject, a.is_agent`,
    [ws, ...where.args],
  );
  const snap = rows.map((r) => SnapRow.parse(r));
  const first = snap[0];
  if (!first) return undefined;
  const identity = await teamIdentity(tx, ws);
  const members = snap.map((r): Member => ({ principal: personOf(r.issuer, r.subject, r, identity, now), agent: r.is_agent }));
  const whole = first.whole === true;
  // A list that is not the whole readership (a public channel) has readers it does not name: they are `anyone`.
  return { at: first.fetched_at, members: whole ? members : [...members, UNKNOWN], whole };
}
const fresh = (s: Snapshot | undefined, now: Date): s is Snapshot => s !== undefined && now.getTime() - s.at.getTime() <= AUDIENCE_FRESH_MS;

const AskRow = z.object({ principal: Principal, first_position: z.coerce.bigint() });
const Direct = z.looseObject({ addressing: z.looseObject({ conversation: z.enum(["direct", "group", "channel"]).nullable() }).optional() });
/**
 * The audience the conversation's newest ask proves by itself: in a direct conversation the asker and us, elsewhere the asker
 * and unknown others. The asker is as the identity source says now (the ask's own record may have lapsed).
 */
async function provenBy(tx: Tx, ws: WorkspaceId, conversation: string, now: Date): Promise<Member[]> {
  const { rows } = await tx.query("select principal, first_position from core.asks where workspace_id = $1 and conversation = $2 order by at desc, first_position desc limit 1", [ws, conversation]);
  if (!rows[0]) return [];
  const ask = AskRow.parse(rows[0]);
  const e = (await read(tx, ws, ask.first_position - 1n, { limit: 1 })).rows[0];
  // An ask is recorded only by the router, from an attesting connection, so its event's addressing is the connection's word.
  const direct = e?.position === ask.first_position && Direct.safeParse(e.body).data?.addressing?.conversation === "direct";
  const { issuer, id } = ask.principal.subject;
  const f = Facts.optional().parse((await tx.query(FACTS, [ws, issuer, id])).rows[0]);
  const asker = personOf(issuer, id, f ?? { member: null, guest: null, org: null, email: null, verified_at: null }, await teamIdentity(tx, ws), now);
  return [{ principal: asker, agent: false }, direct ? OURS : UNKNOWN];
}

/** The conversation's current members with their principal facts (for mail: the ask's From, To and Cc). */
export async function audienceOf(tx: Tx, ws: WorkspaceId, conversation: string, now = new Date()): Promise<Member[]> {
  return (await audience(tx, ws, conversation, now)).members;
}
/** The audience and whether it is the conversation's whole readership: a fresh snapshot's word, else a direct conversation's. */
async function audience(tx: Tx, ws: WorkspaceId, conversation: string, now: Date): Promise<{ members: Member[]; whole: boolean }> {
  const snap = await snapshot(tx, ws, { sql: "k.conversation = $2", args: [conversation] }, now);
  if (fresh(snap, now)) return snap;
  const members = await provenBy(tx, ws, conversation, now);
  return { members, whole: !members.includes(UNKNOWN) };
}

/** The lowest tier among the people in an audience; nobody known is `anyone`. */
const floorOf = (members: Member[]): Tier => {
  const people = members.filter((m) => !m.agent);
  return people.length > 0 && people.every((m) => m.principal.team) ? "team" : "anyone";
};
/** Whether the people in an audience are exactly one person the identity source verified, the asker: a personal projection may go only there. */
const oneToOneWith = (members: Member[], principal: Principal): boolean => {
  const people = members.filter((m) => !m.agent);
  return people.length === 1 && people[0] !== undefined && recipientKey(people[0].principal) === recipientKey(principal) && people[0].principal.verifiedAt !== null;
};

/** The conversation's audience as a bound call is decided on: its lowest tier, and whether it is a verified one-to-one with the principal. */
export async function audienceFacts(tx: Tx, ws: WorkspaceId, policy: RequestPolicy, now = new Date()): Promise<{ floor: Tier; oneToOne: boolean }> {
  const a = policy.conversation === null ? { members: [], whole: false } : await audience(tx, ws, policy.conversation, now);
  return { floor: floorOf(a.members), oneToOne: a.whole && oneToOneWith(a.members, policy.principal) };
}

/** The capability names a bound policy allows at this audience. */
export const allowedCapabilities = (policy: RequestPolicy, audience: { floor: Tier; oneToOne: boolean }): string[] =>
  policy.uses.filter((c) => (c.tier === "anyone" || audience.floor === "team") && (c.release === "conversation" || audience.oneToOne)).map((c) => c.name);

const ReleaseRow = z.object({ id: z.string(), tier: z.enum(["team", "anyone"]), recipients: z.array(z.string()).nullable() });
const Pointer = z.looseObject({ arg: z.string() });
const Recipients = z.looseObject({ verify: z.looseObject({ recipient: z.union([Pointer, z.array(Pointer)]).optional() }).optional() });

/** The recipients a send's prepared arguments name (the tool's declared `verify.recipient` arguments: mail's To and Cc), lowercased. */
async function preparedRecipients(tx: Tx, ws: WorkspaceId, call: PolicyCall): Promise<string[] | null> {
  const { rows } = await tx.query("select sends from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
  const r = Recipients.safeParse(rows[0]?.sends ?? {}).data?.verify?.recipient;
  if (r === undefined) return null;
  const args = z.record(z.string(), z.unknown()).catch({}).parse(call.args);
  return (Array.isArray(r) ? r : [r]).flatMap((p) => {
    const v = args[p.arg];
    return (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  });
}

/**
 * Re-reads a bound reply's actual recipients and checks every release the run could have seen against them: its own, those of
 * earlier attempts of the same policy (a resumed session) and of its children. Each recipient must meet a release's tier and,
 * where the release names recipients, be one of them. The recipients are the conversation's newest members snapshot (any
 * admission in it records one; fresh, else refused); a send that names its recipients (mail) may name none beyond the people of
 * the ask it answers, and reaches only those it names.
 */
export async function deliverable(tx: Tx, ws: WorkspaceId, policy: RequestPolicy, call: PolicyCall): Promise<Delivery> {
  const now = new Date();
  const stale = (s: Snapshot | undefined): Delivery | undefined =>
    !s ? { ok: false, why: "nobody has looked up who is in this conversation, so the reply cannot be checked against its audience" } : !fresh(s, now) ? { ok: false, why: "who is in this conversation was last looked up too long ago to send this reply" } : undefined;
  const latest = policy.conversation === null ? undefined : await snapshot(tx, ws, { sql: "k.conversation = $2", args: [policy.conversation] }, now);
  const refused = stale(latest);
  if (refused || !latest) return refused ?? { ok: false, why: "no audience" };
  let people = latest.members.filter((m) => !m.agent);
  const named = await preparedRecipients(tx, ws, call);
  if (named !== null) {
    const asked = call.ask === null ? latest : await snapshot(tx, ws, { sql: "a.ask_id = $2", args: [call.ask] }, now);
    const no = stale(asked);
    if (no || !asked) return no ?? { ok: false, why: "no audience" };
    const known = new Map(asked.members.filter((m) => !m.agent).map((m) => [m.principal.subject.id.trim().toLowerCase(), m]));
    const beyond = named.filter((n) => !known.has(n));
    if (beyond.length) return { ok: false, why: `the reply is addressed to ${beyond.length} recipient(s) beyond the people who asked` };
    // Recipients the send has not been prepared with yet (its preparation adds them) may be any of the ask's people.
    people = named.length
      ? named.flatMap((n) => {
          const m = known.get(n);
          return m ? [m] : [];
        })
      : [...known.values()];
  }
  const { rows } = await tx.query(
    "select r.id, r.tier, r.recipients from core.request_releases r join core.request_policies p on p.workspace_id = r.workspace_id and p.id = r.policy_id where r.workspace_id = $1 and p.root_id = $2 order by r.id",
    [ws, policy.root],
  );
  for (const r of rows.map((x) => ReleaseRow.parse(x))) {
    for (const m of people) {
      const key = recipientKey(m.principal);
      if (r.tier === "team" && !m.principal.team) return { ok: false, why: `${key} may not see what the service looked up for the team` };
      if (r.recipients !== null && !r.recipients.includes(key)) return { ok: false, why: `${key} is not one of the people what the service looked up may go to` };
    }
  }
  return { ok: true };
}
