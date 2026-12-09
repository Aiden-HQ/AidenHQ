import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { Refusal, parse, who } from "./util.ts";

// People across sources (ported from apps-mcp people.ts): `person` (one row per human) and `person_identity` (a source's user
// id linked to a person, proposed or approved). The module is the one writer. A link is proposed only where the sources
// themselves agree (the same email, exact and case-insensitive, on users of two or more sources); everything else stays
// unlinked, and names, above all model-extracted ones, never link anyone. A proposal is never overwritten; deciding one is the
// librarian's (the grant of `person_identity_decide` is the role) and records who and why.

type SourceUser = { source: string; user_id: string; email: string | null; display_name: string | null; is_bot: boolean | null };
type Linked = { source: string; source_user_id: string; person_id: number };
type Proposal = { email: string; display_name: string | null; person_id: number | null; members: { source: string; user_id: string; display_name: string | null }[] };

const SKIP = /^(no-?reply|notifications?|bot|mailer-daemon)@|@users\.noreply\.github\.com$/;

/**
 * Links to propose: per email, the users not yet linked. They join the person an already-linked user of that email has;
 * with none, a new person, but only when the email spans two or more sources. An email whose users are linked to
 * different people is left alone (the librarian's lint flags it).
 */
function proposals(users: SourceUser[], linked: Linked[]): Proposal[] {
  const personOf = new Map(linked.map((l) => [`${l.source}/${l.source_user_id}`, l.person_id]));
  const byEmail = new Map<string, SourceUser[]>();
  for (const u of users) {
    const email = u.email?.trim().toLowerCase();
    if (!email || u.is_bot || SKIP.test(email)) continue;
    byEmail.set(email, [...(byEmail.get(email) ?? []), u]);
  }
  const out: Proposal[] = [];
  for (const [email, us] of byEmail) {
    const people = new Set(us.map((u) => personOf.get(`${u.source}/${u.user_id}`)).filter((p) => p != null));
    if (people.size > 1) continue;
    const person_id = people.size ? ([...people][0] ?? null) : null;
    if (person_id == null && new Set(us.map((u) => u.source)).size < 2) continue;
    const members = us.filter((u) => !personOf.has(`${u.source}/${u.user_id}`)).map((u) => ({ source: u.source, user_id: u.user_id, display_name: u.display_name }));
    if (members.length) out.push({ email, display_name: us.find((u) => u.display_name)?.display_name ?? null, person_id, members });
  }
  return out;
}

const SOURCE = /^src_([a-z][a-z0-9_]{0,39})$/;
const PAGE = 1000;
const UserRow = z.object({ user_id: z.string(), r: z.record(z.string(), z.unknown()) });

/** Every source's users with an email, read as the agents' reader: the sources whose `users` table is open to readers. */
async function sourceUsers(ctx: HostApi): Promise<SourceUser[]> {
  const read = async (sql: string, params: unknown[] = []) => Rows.parse(await ctx.host("warehouse.read", { sql, params })).rows;
  // A users table readers can see, with the identity columns as text (another shape is not a people table).
  const schemas = (await read("select table_schema as s from information_schema.columns where table_name = 'users' and column_name in ('user_id', 'email') and data_type = 'text' group by table_schema having count(*) = 2 order by 1"))
    .flatMap((r) => {
      const m = SOURCE.exec(String(r.s))?.[1];
      return m ? [m] : [];
    });
  const users: SourceUser[] = [];
  for (const source of schemas) {
    // A page at a time (the reader returns at most 1,001 rows), after the last user id; one row per user id.
    let after = "";
    for (;;) {
      const page = (await read(`select distinct on (user_id) user_id, to_jsonb(u) - 'tsv' as r from src_${source}.users u where email is not null and user_id > $1 order by user_id limit ${PAGE}`, [after])).map((x) => UserRow.parse(x));
      for (const { user_id, r } of page) {
        const name = typeof r.display_name === "string" && r.display_name ? r.display_name : typeof r.handle === "string" ? r.handle : null;
        users.push({ source, user_id, email: typeof r.email === "string" ? r.email : null, display_name: name, is_bot: r.is_bot === true });
      }
      if (page.length < PAGE) break;
      after = page.at(-1)?.user_id ?? after;
    }
  }
  return users;
}

/** Every link already made (any status), a page at a time: a module query returns at most 10,000 rows. */
async function linkedAll(ctx: HostApi): Promise<Linked[]> {
  const out: Linked[] = [];
  let after: [string, string] = ["", ""];
  for (;;) {
    const page = (await ctx.db.query("select source, source_user_id, person_id from person_identity where (source, source_user_id) > ($1, $2) order by source, source_user_id limit 5000", after)).rows.map((l) => ({ source: String(l.source), source_user_id: String(l.source_user_id), person_id: Number(l.person_id) }));
    out.push(...page);
    const last = page.at(-1);
    if (page.length < 5000 || !last) return out;
    after = [last.source, last.source_user_id];
  }
}

/** One pass: reads every source's users and writes the new proposals. Returns how many links it proposed. */
export async function proposeIdentities(ctx: HostApi): Promise<number> {
  const todo = proposals(await sourceUsers(ctx), await linkedAll(ctx));
  // New people by email (ON CONFLICT: a person left without identities is reused), then their links; existing links untouched.
  // A statement per 100 groups, so a first pass over a large directory stays a few calls.
  let n = 0;
  for (let i = 0; i < todo.length; i += 100)
    n += (await ctx.db.query(
      `with g as (select * from jsonb_to_recordset($1::jsonb) as x(email text, display_name text, person_id bigint, members jsonb)),
       ins as (
         insert into person (email, display_name) select email, display_name from g where person_id is null
         on conflict (email) do update set updated_at = now() returning person_id, email
       ),
       p as (select g.email, coalesce(g.person_id, ins.person_id) as person_id, g.members from g left join ins using (email))
       insert into person_identity (source, source_user_id, person_id, confidence, status, evidence, display_name, email)
       select m.source, m.user_id, p.person_id, 1.0, 'proposed', 'exact email match: ' || p.email, m.display_name, p.email
       from p, jsonb_to_recordset(p.members) as m(source text, user_id text, display_name text)
       on conflict (source, source_user_id) do nothing`,
      [JSON.stringify(todo.slice(i, i + 100))],
    )).rowCount;
  return n;
}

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
    if (!row) throw new Refusal(`no identity link for ${at}`);
    if (row.status !== "proposed") throw new Refusal(`${at} is already ${String(row.status)}; only a proposed link can be decided`);
    if (a.decision === "confirm") {
      await query("select 1 from person where person_id = $1 for update", [row.person_id]);
      const fresh = (await query("select status from person_identity where source = $1 and source_user_id = $2", [a.source, a.source_user_id])).rows[0];
      if (fresh?.status !== "proposed") throw new Refusal(`${at} was decided at the same time; read it again`);
      // A confirm needs: the link's email to equal the person's; every proposed link on that person (this one included) to still
      // carry that email in its source; and no other approved account from the same source on that person. Approved links are
      // not re-read: they were confirmed when decided and can't be rejected, so a later drift there must not lock the person out
      // of ever confirming another source (the librarian records the stale approved link instead).
      if (!same(row.email) || same(row.email) !== same(row.person_email)) throw new Refusal(`${at}: its email doesn't match the person's email, so it can't be confirmed (reject it, or leave it proposed with the reason)`);
      const siblings = (await query("select source, source_user_id from person_identity where person_id = $1 and status = 'proposed' order by source, source_user_id", [row.person_id])).rows;
      for (const u of siblings) {
        const source = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).parse(u.source);
        const current = await currentEmail(source, String(u.source_user_id));
        if (current === undefined) throw new Refusal(`${at}: linked ${source}/${String(u.source_user_id)} is no longer in src_${source}.users, so the person can't be confirmed (reject it, or leave it proposed with the reason)`);
        if (same(current) !== same(row.email)) throw new Refusal(`${at}: ${source} now shows email ${same(current) || "(none)"} for ${String(u.source_user_id)}, not ${same(row.email)}; reject the stale link (or leave it proposed with the reason)`);
      }
      const other = (await query("select source_user_id from person_identity where person_id = $1 and source = $2 and status = 'approved' and source_user_id <> $3 limit 1", [row.person_id, a.source, a.source_user_id])).rows[0];
      if (other) throw new Refusal(`${at}: this person already has ${a.source}/${String(other.source_user_id)} approved, so a second ${a.source} account can't be confirmed (leave it proposed with the reason)`);
    }
    const next = a.decision === "confirm" ? "approved" : "rejected";
    const done = await query("update person_identity set status = $3, decided_at = now(), decided_by = $4, decision_reason = $5 where source = $1 and source_user_id = $2 and status = 'proposed'", [a.source, a.source_user_id, next, by, a.reason]);
    if (done.rowCount !== 1) throw new Refusal(`${at} was decided at the same time; read it again`);
    return { source: a.source, source_user_id: a.source_user_id, status: next, decided_by: by };
  });
}
