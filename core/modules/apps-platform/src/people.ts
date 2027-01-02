import type { HostApi } from "@aidenhq/core-sdk";
import { isPassCut, passRead, z } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { inPass, WRITE_RESERVE_MS } from "./pass.ts";
import { Refused, parse, who } from "./util.ts";

// People across sources: `person` (one row per human) and `person_identity` (a source's user
// id linked to a person, proposed or approved). The module is the one writer. A link is proposed only where the sources
// themselves agree (the same email, exact and case-insensitive, on users of two or more sources); everything else stays
// unlinked, and names, above all model-extracted ones, never link anyone. A proposal is never overwritten; deciding one is the
// librarian's (the grant of `person_identity_decide` is the role) and records who and why.

const SKIP = /^(no-?reply|notifications?|bot|mailer-daemon)@|@users\.noreply\.github\.com$/;
const SOURCE = /^src_([a-z][a-z0-9_]{0,39})$/;
const PAGE = 1000;
const PLAN_BATCH = 1000;
const UserRow = z.object({ user_id: z.string(), r: z.record(z.string(), z.unknown()) });
const Rows = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });
const State = z.object({
  phase: z.enum(["users", "linked", "plan", "write"]),
  source: z.string(),
  after_user: z.string(),
  linked_source: z.string(),
  linked_user: z.string(),
  after_email: z.string(),
});
type State = z.infer<typeof State>;

const PLAN_SQL = `with range as (
    select distinct email from people_scan_users where email > $1 order by email limit $2
  ), grouped as (
    select u.seq, u.email, u.source, u.user_id, u.display_name, l.person_id as linked_person
    from people_scan_users u
    left join people_scan_linked l on l.source = u.source and l.source_user_id = u.user_id
    where u.email in (select email from range)
  ), per_email as (
    select email,
           count(distinct source)::int as sources,
           array_remove(array_agg(distinct linked_person), null) as people,
           (array_agg(display_name order by seq) filter (where display_name is not null and display_name <> ''))[1] as display_name,
           jsonb_agg(jsonb_build_object('source', source, 'user_id', user_id, 'display_name', display_name) order by seq) filter (where linked_person is null) as members
    from grouped
    group by email
  ), inserted as (
    insert into people_scan_proposals (email, display_name, person_id, members)
    select email, display_name, case when cardinality(people) = 1 then people[1] else null end, members
    from per_email
    where cardinality(people) <= 1 and (cardinality(people) = 1 or sources >= 2) and members is not null
    on conflict (email) do nothing
    returning email
  )
  select (select count(*)::int from range) as n, (select max(email) from range) as last`;

const WRITE_SQL = `with g as (select * from jsonb_to_recordset($1::jsonb) as x(email text, display_name text, person_id bigint, members jsonb)),
  ins as (
    insert into person (email, display_name) select email, display_name from g where person_id is null
    on conflict (email) do update set updated_at = now() returning person_id, email
  ),
  p as (select g.email, coalesce(g.person_id, ins.person_id) as person_id, g.members from g left join ins using (email))
  insert into person_identity (source, source_user_id, person_id, confidence, status, evidence, display_name, email)
  select m.source, m.user_id, p.person_id, 1.0, 'proposed', 'exact email match: ' || p.email, m.display_name, p.email
  from p, jsonb_to_recordset(p.members) as m(source text, user_id text, display_name text)
  on conflict (source, source_user_id) do nothing`;

const read = (ctx: HostApi, what: string, sql: string, params: unknown[] = []) => passRead(ctx, what, () => ctx.db.query(sql, params));
const unreadableSource = (err: unknown): boolean => /relation "(?:[^"]*\.)?users" does not exist|permission denied|insufficient privilege/i.test(err instanceof Error ? err.message : String(err));

/** One bounded pass of the people proposal scan: pages a scan cursor, stages its pages, then plans and writes proposals in batches. */
export async function proposeIdentities(ctx: HostApi, by?: number): Promise<{ proposed: number; more: boolean }> {
  if (!inPass(ctx, by)) return { proposed: 0, more: true };
  let state: State;
  try {
    const row = (await read(ctx, "reading the people scan's cursor", "select phase, source, after_user, linked_source, linked_user, after_email from people_scan where id")).rows[0];
    if (row) {
      state = State.parse(row);
    } else {
      const schemas = Rows.parse(
        await passRead(ctx, "reading the open users tables", () =>
          ctx.host("warehouse.read", {
            sql: "select table_schema as s from information_schema.columns where table_name = 'users' and column_name in ('user_id', 'email') and data_type = 'text' group by table_schema having count(*) = 2 order by 1",
            params: [],
          }),
        ),
      ).rows;
      const sources = schemas.flatMap((r) => {
        const m = SOURCE.exec(String(r.s))?.[1];
        return m ? [m] : [];
      });
      const first: State = { phase: "users", source: sources[0] ?? "", after_user: "", linked_source: "", linked_user: "", after_email: "" };
      await passTx(ctx, "starting the people scan", async (q) => {
        await q("select pg_advisory_xact_lock(hashtext('apps-platform:people'))");
        await q("delete from people_scan_proposals");
        await q("delete from people_scan_linked");
        await q("delete from people_scan_users");
        await q("delete from people_scan_sources");
        await q("delete from people_scan");
        for (const [i, source] of sources.entries()) await q("insert into people_scan_sources (ordinal, source) values ($1, $2)", [i + 1, source]);
        if (sources.length) {
          await q("insert into people_scan (id, phase, source, after_user) values (true, 'users', $1, '')", [sources[0]]);
        }
      });
      if (!sources.length) return { proposed: 0, more: false };
      state = first;
    }
  } catch (err) {
    if (isPassCut(err)) return { proposed: 0, more: true };
    throw err;
  }

  let proposed = 0;
  const save = async (next: State) => {
    await passTx(ctx, "recording the people scan's cursor", (q) =>
      q("update people_scan set phase = $1, source = $2, after_user = $3, linked_source = $4, linked_user = $5, after_email = $6, at = now() where id", [next.phase, next.source, next.after_user, next.linked_source, next.linked_user, next.after_email]),
    );
    state = next;
  };

  while (inPass(ctx, by)) {
    if (state.phase === "users") {
      const src = (await read(ctx, "reading the people scan's source", "select ordinal, source from people_scan_sources where source = $1", [state.source])).rows[0];
      if (!src) {
        await save({ ...state, phase: "linked", source: "", after_user: "", linked_source: "", linked_user: "" });
        continue;
      }
      const ordinal = Number(src.ordinal);
      let raw: unknown;
      try {
        raw = await passRead(ctx, `reading ${state.source}'s users`, () =>
          ctx.host("warehouse.read", { sql: `select distinct on (user_id) user_id, to_jsonb(u) - 'tsv' as r from src_${state.source}.users u where email is not null and user_id > $1 order by user_id limit ${PAGE}`, params: [state.after_user] }),
        );
      } catch (err) {
        if (isPassCut(err)) return { proposed, more: true };
        if (!unreadableSource(err)) throw err;
        console.error(`apps: people scan skipped ${state.source}: ${String(err).slice(0, 300)}`);
        const current = state;
        try {
          state = await passTx(
            ctx,
            `skipping ${current.source}'s users`,
            async (q) => {
              const following = (await q("select source from people_scan_sources where ordinal > $1 order by ordinal limit 1", [ordinal])).rows[0];
              const next: State = following
                ? { ...current, source: String(following.source), after_user: "", after_email: "" }
                : { ...current, phase: "linked", source: "", after_user: "", linked_source: "", linked_user: "", after_email: "" };
              await q("update people_scan set phase = $1, source = $2, after_user = $3, linked_source = $4, linked_user = $5, after_email = $6, at = now() where id", [next.phase, next.source, next.after_user, next.linked_source, next.linked_user, next.after_email]);
              return next;
            },
            { reserve: WRITE_RESERVE_MS },
          );
        } catch (err2) {
          if (isPassCut(err2)) return { proposed, more: true };
          throw err2;
        }
        continue;
      }
      let page: z.infer<typeof UserRow>[];
      page = Rows.parse(raw).rows.map((x) => UserRow.parse(x));
      const staged: { source: string; user_id: string; email: string; display_name: string | null }[] = [];
      for (const { user_id, r } of page) {
        const name = typeof r.display_name === "string" && r.display_name ? r.display_name : typeof r.handle === "string" ? r.handle : null;
        const email = typeof r.email === "string" ? r.email.trim().toLowerCase() : "";
        if (!email || r.is_bot === true || SKIP.test(email)) continue;
        staged.push({ source: state.source, user_id, email, display_name: name });
      }
      const last = page.at(-1)?.user_id ?? state.after_user;
      let next: State;
      if (page.length < PAGE) {
        const following = (await read(ctx, "reading the people scan's next source", "select source from people_scan_sources where ordinal > $1 order by ordinal limit 1", [ordinal])).rows[0];
        next = following ? { ...state, source: String(following.source), after_user: "", after_email: "" } : { ...state, phase: "linked", source: "", after_user: "", linked_source: "", linked_user: "", after_email: "" };
      } else {
        next = { ...state, after_user: last };
      }
      try {
        await passTx(ctx, `staging ${state.source}'s users`, async (q) => {
          await q("select pg_advisory_xact_lock(hashtext('apps-platform:people'))");
          if (staged.length)
            await q(
              `insert into people_scan_users (source, user_id, email, display_name)
               select source, user_id, email, display_name from unnest($1::text[], $2::text[], $3::text[], $4::text[]) as u(source, user_id, email, display_name)
               on conflict (source, user_id) do nothing`,
              [staged.map((u) => u.source), staged.map((u) => u.user_id), staged.map((u) => u.email), staged.map((u) => u.display_name)],
            );
          await q("update people_scan set phase = $1, source = $2, after_user = $3, linked_source = $4, linked_user = $5, after_email = $6, at = now() where id", [next.phase, next.source, next.after_user, next.linked_source, next.linked_user, next.after_email]);
        }, { reserve: WRITE_RESERVE_MS });
      } catch (err) {
        if (isPassCut(err)) return { proposed, more: true };
        throw err;
      }
      state = next;
      continue;
    }
    if (state.phase === "linked") {
      let page: { source: string; source_user_id: string; person_id: number }[];
      try {
        page = (await passRead(ctx, "reading the people links", () => ctx.db.query("select source, source_user_id, person_id from person_identity where (source, source_user_id) > ($1, $2) order by source, source_user_id limit 5000", [state.linked_source, state.linked_user]))).rows.map((l) => ({
          source: String(l.source),
          source_user_id: String(l.source_user_id),
          person_id: Number(l.person_id),
        }));
      } catch (err) {
        if (isPassCut(err)) return { proposed, more: true };
        throw err;
      }
      const last = page.at(-1);
      const done = page.length < 5000 || !last;
      const next: State = done ? { ...state, phase: "plan", linked_source: "", linked_user: "", after_email: "" } : { ...state, linked_source: last.source, linked_user: last.source_user_id };
      try {
        await passTx(ctx, "staging the people links", async (q) => {
          await q("select pg_advisory_xact_lock(hashtext('apps-platform:people'))");
          if (page.length)
            await q(
              `insert into people_scan_linked (source, source_user_id, person_id)
               select source, source_user_id, person_id from unnest($1::text[], $2::text[], $3::bigint[]) as l(source, source_user_id, person_id)
               on conflict (source, source_user_id) do nothing`,
              [page.map((l) => l.source), page.map((l) => l.source_user_id), page.map((l) => l.person_id)],
            );
          await q("update people_scan set phase = $1, source = $2, after_user = $3, linked_source = $4, linked_user = $5, after_email = $6, at = now() where id", [next.phase, next.source, next.after_user, next.linked_source, next.linked_user, next.after_email]);
        }, { reserve: WRITE_RESERVE_MS });
      } catch (err) {
        if (isPassCut(err)) return { proposed, more: true };
        throw err;
      }
      state = next;
      continue;
    }
    if (state.phase === "plan") {
      let planned: { n: number; last: string | null };
      try {
        planned = await passTx(ctx, "planning the people proposals", async (q) => {
          await q("select pg_advisory_xact_lock(hashtext('apps-platform:people'))");
          const res = (await q(PLAN_SQL, [state.after_email, PLAN_BATCH])).rows[0];
          return { n: Number(res?.n ?? 0), last: res?.last === null || res?.last === undefined ? null : String(res.last) };
        });
      } catch (err) {
        if (isPassCut(err)) return { proposed, more: true };
        throw err;
      }
      if (planned.n < PLAN_BATCH) await save({ ...state, phase: "write", after_email: "" });
      else await save({ ...state, after_email: planned.last ?? state.after_email });
      continue;
    }
    let step: { done: boolean; n: number };
    try {
      step = await passTx(ctx, "writing the people proposals", async (q) => {
        await q("select pg_advisory_xact_lock(hashtext('apps-platform:people'))");
        const batch = (await q("select email, display_name, person_id, members from people_scan_proposals order by email limit 100")).rows;
        if (!batch.length) {
          await q("delete from people_scan where id");
          await q("delete from people_scan_proposals");
          await q("delete from people_scan_linked");
          await q("delete from people_scan_users");
          await q("delete from people_scan_sources");
          return { done: true, n: 0 };
        }
        const todo = batch.map((r) => ({
          email: String(r.email),
          display_name: r.display_name === null ? null : String(r.display_name),
          person_id: r.person_id === null ? null : Number(r.person_id),
          members: r.members,
        }));
        const written = await q(WRITE_SQL, [JSON.stringify(todo)]);
        await q("delete from people_scan_proposals where email = any($1::text[])", [batch.map((r) => String(r.email))]);
        return { done: false, n: written.rowCount };
      });
    } catch (err) {
      if (isPassCut(err)) return { proposed, more: true };
      throw err;
    }
    proposed += step.n;
    if (step.done) return { proposed, more: false };
  }
  return { proposed, more: true };
}

const Args = z.strictObject({
  source: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  source_user_id: z.string().min(1).max(200),
  decision: z.enum(["confirm", "reject"]),
  reason: z.string().min(5).max(500),
});
const same = (x: unknown) => String(x ?? "").trim().toLowerCase();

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
    if (!row) throw new Refused(`no identity link for ${at}`);
    if (row.status !== "proposed") throw new Refused(`${at} is already ${String(row.status)}; only a proposed link can be decided`);
    if (a.decision === "confirm") {
      await query("select 1 from person where person_id = $1 for update", [row.person_id]);
      const fresh = (await query("select status from person_identity where source = $1 and source_user_id = $2", [a.source, a.source_user_id])).rows[0];
      if (fresh?.status !== "proposed") throw new Refused(`${at} was decided at the same time; read it again`);
      // A confirm needs: the link's email to equal the person's; every proposed link on that person (this one included) to still
      // carry that email in its source; and no other approved account from the same source on that person. Approved links are
      // not re-read: they were confirmed when decided and can't be rejected, so a later drift there must not lock the person out
      // of ever confirming another source (the librarian records the stale approved link instead).
      if (!same(row.email) || same(row.email) !== same(row.person_email)) throw new Refused(`${at}: its email doesn't match the person's email, so it can't be confirmed (reject it, or leave it proposed with the reason)`);
      const siblings = (await query("select source, source_user_id from person_identity where person_id = $1 and status = 'proposed' order by source, source_user_id", [row.person_id])).rows;
      for (const u of siblings) {
        const source = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).parse(u.source);
        const current = await currentEmail(source, String(u.source_user_id));
        if (current === undefined) throw new Refused(`${at}: linked ${source}/${String(u.source_user_id)} is no longer in src_${source}.users, so the person can't be confirmed (reject it, or leave it proposed with the reason)`);
        if (same(current) !== same(row.email)) throw new Refused(`${at}: ${source} now shows email ${same(current) || "(none)"} for ${String(u.source_user_id)}, not ${same(row.email)}; reject the stale link (or leave it proposed with the reason)`);
      }
      const other = (await query("select source_user_id from person_identity where person_id = $1 and source = $2 and status = 'approved' and source_user_id <> $3 limit 1", [row.person_id, a.source, a.source_user_id])).rows[0];
      if (other) throw new Refused(`${at}: this person already has ${a.source}/${String(other.source_user_id)} approved, so a second ${a.source} account can't be confirmed (leave it proposed with the reason)`);
    }
    const next = a.decision === "confirm" ? "approved" : "rejected";
    const done = await query("update person_identity set status = $3, decided_at = now(), decided_by = $4, decision_reason = $5 where source = $1 and source_user_id = $2 and status = 'proposed'", [a.source, a.source_user_id, next, by, a.reason]);
    if (done.rowCount !== 1) throw new Refused(`${at} was decided at the same time; read it again`);
    return { source: a.source, source_user_id: a.source_user_id, status: next, decided_by: by };
  });
}
