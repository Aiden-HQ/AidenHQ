import { z } from "zod";
import type { Principal, RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";

// Who is asking, from attested facts only. The identity source (`team_identity`; unset: the one attesting connection whose paired
// owner has facts) answers per person `{ member, guest, org, email, ns }`; `refreshPrincipal` records that in
// `core.principal_facts` outside any transaction, and `principalOf` reads only the record. A person is `team` while their facts
// come from the identity source's own issuer, say a non-guest member of the owner's org, and are fresh. Anything else (no
// identity source, no facts, a lapsed or failed lookup, another workspace, mail, bots) is `anyone`.

/** How long a lookup keeps a person `team`. The module's own cache (at most 10 minutes) comes on top of it. */
export const TEAM_FRESH_MS = 60 * 60_000;
/** A record older than this is looked up again by the next refresh, well inside `TEAM_FRESH_MS`, so an active conversation never lapses. */
export const LOOKUP_AFTER_MS = 15 * 60_000;

type TeamIdentity = { issuer: string; org: string };
type FactsRow = { issuer: string; member: boolean; guest: boolean; org: string | null; verified_at: Date };

/** The one team rule: the identity source's issuer, a non-guest member of its org, verified within `TEAM_FRESH_MS`. */
export function isTeam(facts: FactsRow, identity: TeamIdentity | null, now: Date): boolean {
  if (!identity) return false;
  const age = now.getTime() - facts.verified_at.getTime();
  return facts.issuer === identity.issuer && facts.member && !facts.guest && facts.org !== null && facts.org === identity.org && age >= -60_000 && age <= TEAM_FRESH_MS;
}

/** The connection an issuer (`<connection>:<namespace>`) belongs to. */
const connectionOf = (issuer: string): string => issuer.slice(0, Math.max(0, issuer.indexOf(":")));

const Row = z.object({ issuer: z.string(), member: z.boolean(), guest: z.boolean(), org: z.string().nullable(), email: z.string().nullable(), verified_at: z.date() });

const Owner = Row.omit({ email: true }).extend({ connection: z.string() });

/**
 * The identity source: the connection `team_identity` names (unset: the only one with a current owner record), with the issuer
 * and org of its paired owner's latest facts. The connection must still be connected and paired, and the owner's latest facts
 * fresh and a non-guest member; otherwise, or when that leaves more than one, there is none.
 */
export async function teamIdentity(tx: Tx, ws: WorkspaceId, now: Date = new Date()): Promise<TeamIdentity | null> {
  const set = (await tx.query("select value #>> '{}' as v from core.settings where workspace_id = $1 and key = 'team_identity'", [ws])).rows[0]?.v;
  const named = typeof set === "string" && set !== "" ? set : null;
  const { rows } = await tx.query(
    `select o.connection, f.issuer, f.member, f.guest, f.org, f.verified_at from core.connection_owners o
       join core.connections c on c.workspace_id = o.workspace_id and c.name = o.connection and c.status in ('connected', 'problem')
       join core.principal_facts f on f.workspace_id = o.workspace_id and f.subject = o.identity and split_part(f.issuer, ':', 1) = o.connection
      where o.workspace_id = $1 and ($2::text is null or o.connection = $2)
      order by o.connection, f.verified_at desc`,
    [ws, named],
  );
  // Each connection's owner as last verified: every record tied for the latest, which must all name one org to count.
  const latest = new Map<string, z.infer<typeof Owner>[]>();
  for (const r of rows) {
    const f = Owner.parse(r);
    const top = latest.get(f.connection);
    if (!top) latest.set(f.connection, [f]);
    else if (top[0]?.verified_at.getTime() === f.verified_at.getTime()) top.push(f);
  }
  const owners = [...latest.values()]
    .filter((tied) => tied.every((f) => f.issuer === tied[0]?.issuer && f.org === tied[0]?.org && f.member === tied[0]?.member && f.guest === tied[0]?.guest))
    .map((tied) => tied[0])
    .filter((f) => f !== undefined && f.org !== null && isTeam(f, { issuer: f.issuer, org: f.org }, now));
  const [one] = owners;
  return owners.length === 1 && one?.org ? { issuer: one.issuer, org: one.org } : null;
}

async function factsOf(tx: Tx, ws: WorkspaceId, who: { issuer: string; id: string }): Promise<z.infer<typeof Row> | undefined> {
  const r = (await tx.query("select issuer, member, guest, org, email, verified_at from core.principal_facts where workspace_id = $1 and issuer = $2 and subject = $3", [ws, who.issuer, who.id])).rows[0];
  return r ? Row.parse(r) : undefined;
}

/** Who an event's sender is: the subject from the logged actor, `team` only from the identity source's fresh facts. */
export async function principalOf(tx: Tx, ws: WorkspaceId, sender: { issuer: string; id: string }, now: Date = new Date()): Promise<Principal> {
  const facts = await factsOf(tx, ws, sender);
  const team = facts !== undefined && isTeam(facts, await teamIdentity(tx, ws, now), now);
  return {
    subject: sender,
    represents: null,
    org: team ? facts.org : null,
    email: team ? facts.email : null,
    team,
    verifiedAt: team ? facts.verified_at.toISOString() : null,
    delegation: null,
  };
}

/** A bound policy's principal as of now: a team principal is decided again from the current record (a lapsed one is `anyone`). */
export async function currentPrincipal(tx: Tx, ws: WorkspaceId, policy: RequestPolicy, now: Date = new Date()): Promise<Principal> {
  const p = policy.principal;
  if (!p.team) return p;
  const fresh = await principalOf(tx, ws, p.subject, now);
  return { ...p, org: fresh.org, email: fresh.email, team: fresh.team, verifiedAt: fresh.verifiedAt };
}

/**
 * What refreshing needs of the host: `identityOf`, the identity tool (`<connection>.<tool>`) a connection declares, and only for a
 * connection that attests (any other answers undefined, so its people are never looked up); `read`, that tool run as the owner's call.
 */
export type IdentityDeps = {
  store: Store;
  now(): Date;
  identityOf(connection: string): string | undefined;
  read(ref: string, args: Record<string, unknown>): Promise<unknown>;
};

/** One person as the identity source states them; `ns` is the vendor namespace they were looked up in. */
export const IdentityAnswer = z.object({ member: z.boolean(), guest: z.boolean(), org: z.string().min(1).nullable(), email: z.string().nullable(), ns: z.string().min(1) });
export type IdentityAnswer = z.infer<typeof IdentityAnswer>;

/** Records what the identity source said of one person under `issuer`. A person looked up in another namespace is no member here. */
export async function recordFacts(tx: Tx, ws: WorkspaceId, f: { who: { issuer: string; id: string }; answer: IdentityAnswer; at: Date }): Promise<void> {
  const { who, answer: a, at } = f;
  const here = `${connectionOf(who.issuer)}:${a.ns}` === who.issuer;
  const member = here && a.member;
  const email = member && !a.guest && a.email ? a.email.slice(0, 320) : null;
  await tx.query(
    `insert into core.principal_facts (workspace_id, issuer, subject, member, guest, org, email, verified_at) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, issuer, subject) do update set member = excluded.member, guest = excluded.guest, org = excluded.org, email = excluded.email, verified_at = excluded.verified_at`,
    [ws, who.issuer, who.id, member, a.guest, here ? a.org : null, email, at],
  );
}

const stale = async (tx: Tx, ws: WorkspaceId, who: { issuer: string; id: string }, now: Date): Promise<boolean> => {
  const f = await factsOf(tx, ws, who);
  return !f || now.getTime() - f.verified_at.getTime() > LOOKUP_AFTER_MS;
};

/** Asks the identity source about one person; undefined when it can't say (no source, a failed or unreadable lookup): nothing is recorded then. */
async function lookUp(d: IdentityDeps, connection: string, id: string): Promise<IdentityAnswer | undefined> {
  const tool = d.identityOf(connection);
  if (!tool) return undefined;
  // ignore: a failed lookup records nothing, so the person stays as recorded and lapses to `anyone` (fail closed)
  const got = IdentityAnswer.safeParse(await d.read(tool, { user: id }).catch(() => undefined));
  return got.success ? got.data : undefined;
}

/**
 * Looks the sender up again when their record is missing or older than `LOOKUP_AFTER_MS`, and the paired owner of the same
 * connection likewise (the identity org is theirs). Runs outside any transaction: the vendor is asked first, then one short
 * write records the answer.
 */
export async function refreshPrincipal(d: IdentityDeps, ws: WorkspaceId, sender: { issuer: string; id: string }): Promise<void> {
  const connection = connectionOf(sender.issuer);
  if (!connection || !d.identityOf(connection)) return;
  const now = d.now();
  const owner = await d.store.tx(async (tx) => {
    const o = (await tx.query("select identity from core.connection_owners where workspace_id = $1 and connection = $2", [ws, connection])).rows[0]?.identity;
    return typeof o === "string" ? o : undefined;
  });
  const due = await d.store.tx(async (tx) => {
    // The owner's record is under whichever namespace the source last placed them in.
    const at = owner === undefined ? undefined : (await tx.query("select max(verified_at) as at from core.principal_facts where workspace_id = $1 and subject = $2 and split_part(issuer, ':', 1) = $3", [ws, owner, connection])).rows[0]?.at;
    return { sender: await stale(tx, ws, sender, now), owner: owner !== undefined && (!(at instanceof Date) || now.getTime() - at.getTime() > LOOKUP_AFTER_MS) };
  });
  const people = [...(due.sender ? [sender.id] : []), ...(due.owner && owner !== undefined && owner !== sender.id ? [owner] : [])];
  for (const id of people) {
    const a = await lookUp(d, connection, id);
    if (!a) continue;
    // The owner is recorded under the namespace they were looked up in: that is the identity org's issuer.
    const issuer = id === owner ? `${connection}:${a.ns}` : sender.issuer;
    await d.store.tx((tx) => recordFacts(tx, ws, { who: { issuer, id }, answer: a, at: d.now() }));
  }
}
