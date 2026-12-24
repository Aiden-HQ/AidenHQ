import { z, type HostApi } from "@aidenhq/core-sdk";

// The kernel's `upgrade.problem` (its own check after an update, core/src/lifecycle/problems.ts) filed as a product bug:
// one `github_product_issue` call per problem on the repository the release came from (`upstream`: the product's own, owner
// 2026-12-09, whatever github_product_repo names), made as this module's own write, so the tool's scrub, fingerprint dedupe and
// comment-on-the-existing-issue all hold. The kernel built every word from a closed vocabulary; this only maps the fields.
// `ref` is the fingerprint: the kernel reads the call's outcome to tell the owner of a report nobody could file.
// The event handler (`onProblems`) only records each problem; the work pass (`problemCalls`, on `github.due`) files it, and the tick asks for a due pass when one is owed.

// The subscription reads retained history (for `deploy.settled`): a problem older than the kernel's one-day check, read again
// when the module is turned back on, is not filed twice.
const FRESH_MS = 86_400_000;
const RETRY_DUE = "sent is null and retry_at <= now()";
const Problem = z.object({
  position: z.string(),
  kind: z.literal("upgrade.problem"),
  at: z.string(),
  body: z.object({ fingerprint: z.string(), module: z.string(), title: z.string(), text: z.string(), reproduction: z.string(), log: z.string(), product: z.string() }).loose(),
});
type Call = { position: string; kind: "call"; connection: "github"; tool: "github_product_issue"; args: unknown; ref: string; key: string };
export type Wake = { position: string; kind: "emit"; event: string; body: Record<string, never> };
export const DUE = "github.due";
type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;

/** Records each fresh problem among the delivered events; says the work pass is owed when one is new. */
export async function onProblems(input: unknown, ctx: HostApi, now = Date.now()): Promise<Wake[]> {
  const out: Wake[] = [];
  for (const v of z.object({ events: z.array(z.unknown()) }).parse(input).events) {
    const e = Problem.safeParse(v);
    if (!e.success || now - Date.parse(e.data.at) > FRESH_MS) continue;
    const b = e.data.body;
    const args = { fingerprint: b.fingerprint, title: b.title, body: b.text, upstream: true, evidence: { module: b.module, version: b.product, reproduction: b.reproduction, log: b.log } };
    const { rowCount } = await ctx.db.query("insert into upgrade_problems (position, fingerprint, args) values ($1, $2, $3) on conflict (position) do nothing", [e.data.position, b.fingerprint, JSON.stringify(args)]);
    if (rowCount) out.push({ position: e.data.position, kind: "emit", event: DUE, body: {} });
  }
  return out;
}

/** The work pass: each recorded problem as its call, at the pass's `position`, inside the pass's transaction. */
export async function problemCalls(q: Query, position: string): Promise<Call[]> {
  await q("delete from upgrade_problems where at < now() - interval '7 days'");
  // One row per fingerprint per pass: an outcome names only its ref and this pass, so two same-fingerprint rows in one pass could not be told apart.
  const { rows } = await q(
    `select position, fingerprint, args
       from (
         select position, fingerprint, args, row_number() over (partition by fingerprint order by (sent = $1) desc nulls last, position::bigint) as n
           from upgrade_problems
           where sent = $1 or (${RETRY_DUE})
       ) picked
      where n = 1
      order by position::bigint
      limit 50`,
    [position],
  );
  if (rows.length) await q("update upgrade_problems set sent = $1 where position = any($2::text[]) and sent is null", [position, rows.map((r) => String(r.position))]);
  return rows.map((r) => ({ position, kind: "call", connection: "github", tool: "github_product_issue", ref: String(r.fingerprint), args: r.args, key: `upgrade:${String(r.position)}` }));
}

/** Whether a problem is still unsent (the wake it was recorded with was lost, or a pass stopped before filing it). */
export async function problemsOwed(q: Query): Promise<boolean> {
  return (await q(`select 1 from upgrade_problems where ${RETRY_DUE} limit 1`)).rowCount > 0;
}

const Outcome = z.object({
  position: z.string().optional(), ref: z.string().optional(), connection: z.string().optional(), tool: z.string().optional(), outcome: z.string().optional(),
  code: z.unknown().optional(), why: z.unknown().optional(),
}).loose();

// Before outcomes carried a code, a spend-limit refusal named the cap only in its text.
const SPEND_LIMIT_WHY = "the install's spend limit is reached";
const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Retryable outcomes clear this pass's claim; a repeated failure backs off so the minute tick does not keep calling GitHub. */
export async function onProblemOutcome(q: (sql: string, params?: unknown[]) => Promise<unknown>, body: unknown): Promise<void> {
  const o = Outcome.safeParse(body);
  if (!o.success || o.data.connection !== "github" || o.data.tool !== "github_product_issue" || o.data.ref === undefined || o.data.position === undefined) return;
  const code = textOf(o.data.code);
  const retryable = o.data.outcome === "unknown" ||
    (o.data.outcome === "refused" &&
      (code === "spend_limit" || code === "plan_unavailable" || (code === undefined && textOf(o.data.why) === SPEND_LIMIT_WHY)));
  if (!retryable) return;
  // Only the problem this pass recorded: a late outcome never clears a later pass's claim.
  await q(
    `update upgrade_problems
        set sent = null,
            tries = tries + 1,
            retry_at = case
              when tries = 0 then now()
              else now() + make_interval(mins => least(60, 5 * (1 << least(greatest(tries - 1, 0), 4))))
            end
      where fingerprint = $1 and sent = $2`,
    [o.data.ref, o.data.position],
  );
}
