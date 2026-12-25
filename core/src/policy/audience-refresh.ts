import { z } from "zod";
import type { RequestPolicy, WorkspaceId } from "../kinds/index.ts";
import { IdentityAnswer, recordFacts, type IdentityDeps } from "./principal.ts";

// The conversation's members as fetched when an ask is admitted (`core.ask_audiences`), from the read tool the source's
// `summon.audience` names. The members' team status is not stored here: it joins `core.principal_facts` by the one rule
// (`isTeam`). The identity source's own answer also records each member's facts; another connection's answer lists members only.

/** A member that stands for everyone the source could not list (a conversation larger than it reads): it has no facts, so it is `anyone`. */
export const UNLISTED = "*";

const Member = IdentityAnswer.extend({ subject: z.string().min(1).max(200), agent: z.boolean() });
/** The audience tool's answer: the members, and whether that is all of them. */
// `whole`: the members are everyone who can read the conversation (a direct message, a private one); never a public channel.
const AudienceAnswer = z.object({ members: z.array(Member).max(1000), complete: z.boolean(), whole: z.boolean().default(false) });

export type AudienceDeps = IdentityDeps & { audienceOf(connection: string): string | undefined };

/**
 * Reads the ask's conversation's members and replaces the ask's snapshot with them. False when nothing could be fetched (no
 * audience tool, a failed or unreadable read): any earlier snapshot is then removed, and the delivery check refuses on none.
 */
export async function refreshAudience(d: AudienceDeps, ws: WorkspaceId, policy: RequestPolicy, ask: string): Promise<boolean> {
  const row = await d.store.tx(async (tx) => (await tx.query("select conversation, message, first_position from core.asks where workspace_id = $1 and id = $2", [ws, ask])).rows[0]);
  // A refresh that can't read the audience drops the ask's earlier snapshot: an old one may predate who joined since.
  const drop = async () => {
    await d.store.tx((tx) => tx.query("delete from core.ask_audiences where workspace_id = $1 and ask_id = $2", [ws, ask]));
    return false;
  };
  if (!row) return drop();
  const conversation = String(row.conversation);
  const [connection = "", ns = ""] = conversation.split("|");
  const tool = connection ? d.audienceOf(connection) : undefined;
  if (!tool) return drop();
  // The account the ask came in through (the summons claim that holds its message): the audience is read as that sign-in.
  const claimed = await d.store.tx(async (tx) => (await tx.query("select account from core.summon_claims where workspace_id = $1 and conversation = $2 and $3::bigint = any(events) order by opened_at desc limit 1", [ws, conversation, String(row.first_position)])).rows[0]?.account);
  const account = typeof claimed === "string" && claimed ? { account: claimed } : {};
  // ignore: an audience that can't be read is left missing, and the delivery check refuses on that (fail closed)
  const got = AudienceAnswer.safeParse(await d.read(tool, { conversation, message: String(row.message), ...account }).catch(() => undefined));
  if (!got.success) return drop();
  // Only the identity source states who is a member; anyone else's answer only lists who is there.
  const attests = d.identityOf(connection) !== undefined;
  const at = d.now();
  // Only the identity source's word that the list is the whole readership counts, and only for a list it calls complete.
  const whole = attests && got.data.complete && got.data.whole;
  await d.store.tx(async (tx) => {
    await tx.query("delete from core.ask_audiences where workspace_id = $1 and ask_id = $2", [ws, ask]);
    const members = [...got.data.members.map((m) => ({ issuer: `${connection}:${m.ns}`, subject: m.subject, agent: m.agent, facts: m })), ...(got.data.complete ? [] : [{ issuer: `${connection}:*`, subject: UNLISTED, agent: false, facts: undefined }])];
    for (const m of members) {
      await tx.query(
        "insert into core.ask_audiences (workspace_id, policy_id, ask_id, issuer, subject, is_agent, whole, fetched_at) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (workspace_id, ask_id, issuer, subject) do nothing",
        [ws, policy.id, ask, m.issuer, m.subject, m.agent, whole, at],
      );
      // Only a person of the conversation's own namespace: the source never speaks for another workspace's people here.
      if (attests && m.facts && !m.agent && m.facts.ns === ns) await recordFacts(tx, ws, { who: { issuer: m.issuer, id: m.subject }, answer: m.facts, at });
    }
  });
  return true;
}
