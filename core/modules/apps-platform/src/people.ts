import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { parse, who } from "./util.ts";

// People across sources (ported from apps-mcp people.ts): `person` (one row per human) and `person_identity` (a source's user
// id linked to a person, proposed or approved). A link is proposed only where the sources themselves agree (the same email on
// users of two or more sources); names, above all model-extracted ones, never link anyone. A proposal is never overwritten;
// deciding one is the librarian's (the grant of `person_identity_decide` is the role) and records who and why.

const Args = z.strictObject({
  source: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  source_user_id: z.string().min(1).max(200),
  decision: z.enum(["confirm", "reject"]),
  reason: z.string().min(5).max(500),
});
const same = (x: unknown) => String(x ?? "").trim().toLowerCase();
const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });

/** Confirms or rejects one proposed link (and only a proposed one), recording who decided and why. */
export async function decideIdentity(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = parse(Args, input, "person_identity_decide");
  const by = (await who(ctx)).key;
  const at = `${a.source}/${a.source_user_id}`;
  // The source's own current users (its email may have changed since the proposal): read with the agents' reader.
  const currentEmail = async (source: string, id: string): Promise<string | undefined> => {
    const exists = Rows.parse(await ctx.host("warehouse.read", { sql: "SELECT to_regclass($1) IS NOT NULL AS ok", params: [`src_${source}.users`] })).rows[0]?.ok;
    if (exists !== true) return undefined;
    const r = Rows.parse(await ctx.host("warehouse.read", { sql: `SELECT email FROM src_${source}.users WHERE user_id = $1`, params: [id] })).rows[0];
    return r ? String(r.email ?? "") : undefined;
  };
  // Everything below runs in one transaction. A confirm locks the person's row first, so a second confirm of another account
  // on the same person and source waits, then sees the first one's approved row.
  return ctx.db.tx(async ({ query }) => {
    const row = (await query("select i.status, i.email, i.person_id, p.email as person_email from person_identity i join person p using (person_id) where i.source = $1 and i.source_user_id = $2", [a.source, a.source_user_id])).rows[0];
    if (!row) throw new Error(`no identity link for ${at}`);
    if (row.status !== "proposed") throw new Error(`${at} is already ${String(row.status)}; only a proposed link can be decided`);
    if (a.decision === "confirm") {
      await query("select 1 from person where person_id = $1 for update", [row.person_id]);
      const fresh = (await query("select status from person_identity where source = $1 and source_user_id = $2", [a.source, a.source_user_id])).rows[0];
      if (fresh?.status !== "proposed") throw new Error(`${at} was decided at the same time; read it again`);
      // A confirm needs: the link's email to equal the person's; every proposed or approved link on that person (this one included) to still
      // carry that email in its source; and no other approved account from the same source on that person.
      if (!same(row.email) || same(row.email) !== same(row.person_email)) throw new Error(`${at}: its email doesn't match the person's email, so it can't be confirmed (reject it, or leave it proposed with the reason)`);
      const siblings = (await query("select source, source_user_id from person_identity where person_id = $1 and status in ('proposed', 'approved') order by source, source_user_id", [row.person_id])).rows;
      for (const u of siblings) {
        const source = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).parse(u.source);
        const current = await currentEmail(source, String(u.source_user_id));
        if (current === undefined) throw new Error(`${at}: linked ${source}/${String(u.source_user_id)} is no longer in src_${source}.users, so the person can't be confirmed (reject it, or leave it proposed with the reason)`);
        if (same(current) !== same(row.email)) throw new Error(`${at}: ${source} now shows email ${same(current) || "(none)"} for ${String(u.source_user_id)}, not ${same(row.email)}; reject the stale link (or leave it proposed with the reason)`);
      }
      const other = (await query("select source_user_id from person_identity where person_id = $1 and source = $2 and status = 'approved' and source_user_id <> $3 limit 1", [row.person_id, a.source, a.source_user_id])).rows[0];
      if (other) throw new Error(`${at}: this person already has ${a.source}/${String(other.source_user_id)} approved, so a second ${a.source} account can't be confirmed (leave it proposed with the reason)`);
    }
    const next = a.decision === "confirm" ? "approved" : "rejected";
    const done = await query("update person_identity set status = $3, decided_at = now(), decided_by = $4, decision_reason = $5 where source = $1 and source_user_id = $2 and status = 'proposed'", [a.source, a.source_user_id, next, by, a.reason]);
    if (done.rowCount !== 1) throw new Error(`${at} was decided at the same time; read it again`);
    return { source: a.source, source_user_id: a.source_user_id, status: next, decided_by: by };
  });
}
