// The findings that wait for Security Watch's judgment, one group at a time: the same package, version and vulnerability on every
// target that still needs a verdict. `finding_next` reads the group with one opaque evidence version; `finding_verdict` recomputes
// that version under the lock every scan takes, so a verdict never lands on evidence its judge did not see.
import { createHash } from "node:crypto";
import { Refused, text, z, type HostApi } from "@aidenhq/core-sdk";
import { EXPLOITED } from "./exploited.ts";
import { owe } from "./fixes.ts";
import { imageNote } from "./image-source.ts";

type Query = HostApi["db"]["query"];
type Row = Record<string, unknown>;

// More targets than this come as the next group.
const GROUP = 15;
// A Zero Wire briefing of the last 30 days (`zerowire z`) that names the finding's vulnerability: evidence, whatever it says of exploitation.
export const NAMES_IT = "z.ingested_at >= now() - interval '30 days' and (f.vuln_id = any(z.cves) or f.aliases && z.cves)";
// Unjudged and worth a judgment now (a high one only once a release fixes it, as until then there is nothing to do), exploited with something its verdict did not see, or named by a briefing no verdict has seen.
const WAITING = `f.present and f.out_of_scope_reason is null and (
  (f.verdict is null and (f.severity = 'critical' or (f.severity = 'high' and coalesce(f.fixed_version, '') <> '') or ${EXPLOITED}))
  or (f.verdict is not null and ${EXPLOITED} and f.seq is distinct from f.at_seq)
  or exists (select 1 from zerowire z where ${NAMES_IT} and z.seq > coalesce(f.at_seq, 0)))`;
const RANK = `case when ${EXPLOITED} then 0 else 10 end + case f.severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`;
const GROUPS = `select min(${RANK})::int as rank, f.package, f.version, f.vuln_id from findings f where ${WAITING} group by f.package, f.version, f.vuln_id`;

/** How many groups wait for a verdict. */
export const waitingGroups = async (q: Query): Promise<number> => Number((await q(`select count(*)::int as n from (${GROUPS}) g`)).rows[0]?.n);

/** A tool's input, or its first problem as a refusal the caller can act on. */
export function parsed<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const [issue] = r.error.issues;
  throw new Refused(`${issue?.path.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "invalid input"}`);
}

const Place = z.tuple([z.number(), z.string(), z.string(), z.string()]);
type Place = z.infer<typeof Place>;
/** Where a version stands in the order, and the digest of what its reader saw. */
function placeOf(version: string): { place: Place; digest: string } {
  const [place = "", digest = ""] = version.split(".");
  try {
    return { place: Place.parse(JSON.parse(Buffer.from(place, "base64url").toString("utf8"))), digest };
  } catch {
    throw new Refused("that is not an evidence_version finding_next returned");
  }
}

type Group = { rows: Row[]; briefings: Row[]; digest: string };
async function group(q: Query, [, pkg, version, vuln]: Place): Promise<Group> {
  const key = [pkg, version, vuln];
  const rows = (await q(`select f.*, ${EXPLOITED} as exploited from findings f where f.package = $1 and f.version = $2 and f.vuln_id = $3 and ${WAITING} order by f.target limit ${GROUP}`, key)).rows;
  const briefings = (await q(
    `select z.guid, z.seq, z.title, z.url, z.published, z.exploitation from zerowire z
      where exists (select 1 from findings f where f.finding_id = any($1::text[]) and ${NAMES_IT}) order by z.seq desc`,
    [rows.map((r) => text(r.finding_id))],
  )).rows;
  const seen = JSON.stringify([rows.map((r) => [r.finding_id, String(r.seq)]), briefings.map((b) => String(b.seq))]);
  return { rows, briefings, digest: createHash("sha256").update(seen).digest("hex").slice(0, 16) };
}

const Next = z.strictObject({ after: z.string().optional() });

/** The next group worth judging with its evidence: exploited first, then by severity. `after` passes over a group without judging it. */
export async function findingNext(input: unknown, ctx: HostApi): Promise<unknown> {
  const { after } = parsed(Next, input);
  const q = ctx.db.query;
  const from = after === undefined ? undefined : placeOf(after).place;
  const next = (await q(
    `select *, count(*) over ()::int as waiting from (${GROUPS}) g
     ${from ? "where (rank, package, version, vuln_id) > ($1::int, $2::text, $3::text, $4::text)" : ""}
     order by rank, package, version, vuln_id limit 1`,
    from ?? [],
  )).rows[0];
  if (!next) return { waiting: 0 };
  const place: Place = [Number(next.rank), text(next.package), text(next.version), text(next.vuln_id)];
  const g = await group(q, place);
  const [first] = g.rows;
  // A scan or another verdict took the group between the two reads.
  if (!first) return findingNext(input, ctx);
  const judged = (await q("select target, verdict, verdict_reason as reason, verdict_at from findings where package = $1 and version = $2 and vuln_id = $3 and verdict is not null order by verdict_at desc limit 5", place.slice(1))).rows;
  return {
    waiting: next.waiting,
    evidence_version: `${Buffer.from(JSON.stringify(place)).toString("base64url")}.${g.digest}`,
    package: first.package, version: first.version, pkg_type: first.pkg_type, vuln_id: first.vuln_id, aliases: first.aliases,
    title: first.title, description: first.description, url: first.url, cvss: first.cvss,
    exploited: g.rows.some((r) => r.exploited === true), kev: first.kev === true, kev_added: first.kev_added, epss: first.epss,
    targets: g.rows.map((r) => ({
      target: r.target, severity: r.severity, fixed_version: r.fixed_version, fix_state: r.fix_state, locations: Array.isArray(r.locations) ? r.locations.slice(0, 3) : [],
      ...(text(r.target).startsWith("image:") ? { fix_goes: imageNote(text(r.target)) } : {}),
    })),
    briefings: g.briefings.slice(0, 5).map(({ guid: _g, seq: _s, ...b }) => b),
    judged,
  };
}

const Verdict = z.strictObject({
  evidence_version: z.string(),
  verdict: z.enum(["confirmed", "not-affected"]),
  reason: z.string().trim().min(1).max(2000),
  change: z.string().trim().min(1).max(1000).optional(),
  whose: z.enum(["fleet", "owner"]).default("fleet"),
  targets: z.array(z.string()).min(1).optional(),
}).refine((v) => v.verdict !== "confirmed" || v.change !== undefined, "a confirmed verdict says the change that fixes it, or what the owner must decide, in `change`");

/** Records the judgment on the group its version names. A confirmed one owes its fix task in the same transaction (`fixes.ts` files it). */
export async function findingVerdict(input: unknown, ctx: HostApi): Promise<{ verdict: string; targets: string[]; waiting: number }> {
  const v = parsed(Verdict, input);
  const { place, digest } = placeOf(v.evidence_version);
  const by = String(ctx.call.ref?.agent ?? "unknown");
  const done = await ctx.db.tx(async ({ query }) => {
    await query("select pg_advisory_xact_lock(hashtext('security.seq'))");
    const g = await group(query, place);
    if (g.digest !== digest) throw new Refused("the evidence changed since you read it, or the group was judged already: nothing was recorded. Read finding_next again");
    const unknown = (v.targets ?? []).filter((t) => !g.rows.some((r) => r.target === t));
    if (unknown.length) throw new Refused(`${unknown.join(", ")} is not in this group: nothing was recorded`);
    const rows = v.targets ? g.rows.filter((r) => v.targets?.includes(text(r.target))) : g.rows;
    const fix = v.verdict === "confirmed" ? v.whose : null;
    await query(
      `update findings f set verdict = $2, verdict_reason = $3, verdict_by = $4, verdict_at = now(), at_severity = severity, at_fixed_version = fixed_version, at_fix_state = fix_state, at_present = present,
         at_kev = kev, at_kev_added = kev_added, fix = $5, fix_change = $6, seq = n.seq, at_seq = n.seq, changed_at = greatest(changed_at, now())
       from (select finding_id, nextval('seq') as seq from findings where finding_id = any($1::text[])) n where f.finding_id = n.finding_id`,
      [rows.map((r) => r.finding_id), v.verdict, v.reason, by, fix, fix ? v.change : null],
    );
    await owe(query, rows.flatMap((r) => [
      // A task that covered it before loses it.
      ...(r.fix && r.fix !== fix ? [{ target: text(r.place), whose: text(r.fix), news: null }] : []),
      ...(fix ? [{ target: text(r.place), whose: fix, news: `Confirmed: ${text(r.severity)} ${text(r.vuln_id)} in ${text(r.package)} ${text(r.version)}${r.exploited === true ? ", exploited" : ""}.` }] : []),
    ]));
    const waiting = await waitingGroups(query);
    return { targets: rows.map((r) => text(r.target)), waiting, now: waiting === 0 || rows.some((r) => r.exploited === true) };
  });
  // An exploited finding is filed at once and the rest when the queue is empty, so a target's findings reach its task together. The
  // hourly tick files what a run cut short, or a lost event, left.
  if (done.now) await ctx.events.append({ kind: "security.judged", sourceId: `judged:${ctx.call.id}`, body: { resource: "findings" } }).catch((e: unknown) => console.error(`security: a verdict's follow-up waits for the next tick: ${e instanceof Error ? e.message : String(e)}`));
  return { verdict: v.verdict, targets: done.targets, waiting: done.waiting };
}
