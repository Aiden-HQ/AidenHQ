// Ship's cutover import: the legacy service's state.json keeps one record per adopted PR. Each becomes an `adoptions` row (its
// hand-off generation, how it was handed over, hold, wake and round counts, the merge asked) and the fixes already asked of the
// Engineer at its head, so a PR in flight carries on without a second hand-off, a repeated fix or a reset cap.
import { legacyImport, tally, z, type LegacyResult } from "@aidenhq/core-sdk";

export const SHIP_STATE = "data/modules/ship/ship/state.json";

// A legacy trigger kind as `adoptions.via`: a fleet task's PR is `task`; a label and a comment are themselves; a member's hand-off
// through a tool and `handoff: all` are recorded as `label`, as the subscriber records a hand-off it takes without a label event.
const VIA = { fleet: "task", label: "label", comment: "comment", tool: "label", all: "label" } as const;
// `repair` is also in the legacy `acted` for a branch update (the non-conflict path): it never meant a conflict fix was asked.
const FIX = [["fix_ci", "ci"], ["fix_review", "review"]] as const;

const Hold = z.object({ kind: z.enum(["stalled", "handed_back", "stopped"]), reason: z.string().default("") }).loose();
const Record_ = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
  generation: z.number().int().positive().default(1),
  trigger: z.object({ kind: z.enum(["fleet", "label", "comment", "tool", "all"]), actor: z.string().optional(), at: z.string().optional(), head: z.string().optional() }).loose(),
  task: z.string().optional(),
  owner: z.union([z.object({ kind: z.literal("task"), task: z.string() }), z.object({ kind: z.literal("member"), login: z.string() })]).optional(),
  hold: Hold.nullable().default(null),
  seen: z.object({ head: z.string().optional() }).loose().optional(),
  counters: z.object({ head: z.string().optional(), wakes: z.number().default(0), rounds: z.number().default(0), ci: z.number().default(0), lastRound: z.string().optional(), acted: z.array(z.string()).optional() }).loose().optional(),
  merge: z.object({ head: z.string(), attempt: z.number().default(1) }).loose().optional(),
  fork: z.boolean().optional(),
}).loose();
const State = z.object({ records: z.record(z.string(), z.unknown()).default({}) });

// A hold decides the state: a stop stays stopped. A stall is worked again: what it waits on is derived by the first round from
// GitHub (a PR closed meanwhile is closed by it, one still blocked says so again). Otherwise a round that ended the adoption
// (closed, or done) is closed, and anything else is still being worked. A hand-back has no row at all: the new Ship has no state for
// "a person took it" that a reopen would not undo, and only a fresh hand-off takes the PR again, which adopts it anew.
function stateOf(r: z.infer<typeof Record_>): "active" | "stopped" | "closed" {
  if (r.hold?.kind === "stopped") return "stopped";
  if (r.hold?.kind === "stalled") return "active";
  const last = r.counters?.lastRound;
  return last === "closed" || last?.endsWith(":done") ? "closed" : "active";
}

export default legacyImport("ship", async (run) => {
  const text = run.file(SHIP_STATE);
  const t = tally();
  if (!text) return { counts: t.counts };
  const records = State.parse(JSON.parse(text)).records;
  t.read("records", Object.keys(records).length);
  let malformed = 0;
  let titleFixes = 0;
  let handedBack = 0;
  let stalled = 0;
  await run.db.tx(async (q) => {
    for (const raw of Object.values(records)) {
      const parsed = Record_.safeParse(raw);
      if (!parsed.success) {
        malformed++;
        t.skipped("records", "not in the legacy shape (no repo or number)");
        continue;
      }
      const r = parsed.data;
      if (r.hold?.kind === "handed_back") {
        handedBack++;
        t.skipped("records", "handed back: Ship adopts the PR again only on a fresh hand-off");
        continue;
      }
      const repo = r.repo.toLowerCase();
      if (r.hold?.kind === "stalled") stalled++;
      const head = r.counters?.head || r.seen?.head || r.trigger.head || "";
      const via = VIA[r.trigger.kind];
      // The Engineer's task for a member's PR is the record's own `task`; a fleet PR's is its owner. Both may push to the PR, so a
      // fix imported at the head carries it as the task that was asked.
      const taskOf = (id: string | undefined) => (id ? (run.idmap.tasks[id] ?? null) : null);
      const task = taskOf(r.owner?.kind === "task" ? r.owner.task : r.task);
      const fixTask = taskOf(r.task ?? (r.owner?.kind === "task" ? r.owner.task : undefined));
      const added = await q.query(
        `insert into adoptions (repo, number, state, via, head, generation, handed_by, merge_asked, merge_asked_at, fork, task, wakes, rounds, at, next_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8::text is null then null else now() end, $9, $10, $11, $12, $13, case when $3 = 'closed' then null else now() end) on conflict (repo, number) do nothing`,
        [repo, r.number, stateOf(r), via, head, r.generation, via === "task" ? null : (r.trigger.actor ?? null), r.merge?.head ?? null, r.fork === true, task, r.counters?.wakes ?? 0, r.counters?.rounds ?? 0, r.trigger.at ?? new Date(0).toISOString()],
      );
      t.carried("records");
      // Already there (a re-run): its fixes went in with it.
      if (!added.rowCount) continue;
      if (stateOf(r) !== "closed") await q.query("insert into due (repo, number, next_at) values ($1, $2, now()) on conflict do nothing", [repo, r.number]);
      // The fixes asked at the counters' head: each act is one fix of that head and generation.
      const asked = new Set<string>();
      for (const act of r.counters?.acted ?? []) {
        if (act === "fix_ci:title") {
          titleFixes++;
          continue;
        }
        const kind = FIX.find(([prefix]) => act === prefix || act.startsWith(`${prefix}:`))?.[1];
        if (!kind || !head || asked.has(kind)) continue;
        asked.add(kind);
        await q.query("insert into fixes (marker, repo, number, head, generation, task, kinds) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [`ship:fix:${repo}#${r.number}:${head}:g${r.generation}:${kind}`, repo, r.number, head, r.generation, fixTask, [kind]]);
      }
      // The CI-round cap counts this generation's `:ci` fixes: the legacy count of rounds is kept as that many fixes.
      for (let i = asked.has("ci") ? 1 : 0; i < (r.counters?.ci ?? 0); i++)
        await q.query("insert into fixes (marker, repo, number, head, generation, kinds) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [`ship:fix:${repo}#${r.number}:imported-${i + 1}:g${r.generation}:ci`, repo, r.number, `imported-${i + 1}`, r.generation, ["ci"]]);
    }
  });
  const dropped: NonNullable<LegacyResult["dropped"]> = [
    { table: "settings.ship actions, caps.same_check_heads, caps.usd, caps.requeue_on_timeout", why: "cut by the owner (2026-12-07): the repo workflow actions and these caps never ran in 30 days; a saved value carrying them is read without them" },
    { table: "records.did, seen, tasksClosed, report, said, assigned, holder, repair, approve, action, stack, retarget", why: "the legacy rounds' own bookkeeping (status comment, repairs, approvals, workflow actions, stacking): the new rounds read the PR's facts afresh" },
    { table: "records.merge.record", why: "the legacy merge request's record id: a merge asked at the head is waited for ten minutes, then asked again (the merge is bound to the head, so a repeat does nothing once it landed)" },
    { table: "records.counters.red", why: "the per-check red heads of the legacy same-check cap, which the new Ship does not read" },
    { table: "loop.json", why: "transient re-run bookkeeping, not staged by the cutover" },
    { table: "contributor-prs.json", why: "quiet-PR nudges (the `watched` table): not staged by the cutover; the feed's first read of each repo starts a quiet watch for every person's PR open then, from the cutover, so a PR legacy already reminded is reminded again after a full quiet period before it can close" },
  ];
  if (titleFixes) dropped.push({ table: "records.counters.acted", why: `${titleFixes} title-only wake(s): the new Ship files no title fixes` });
  if (stalled) dropped.push({ table: "records.hold", why: `${stalled} stall reason(s): Ship derives what a PR waits on from GitHub each round, so the first round says it again (or closes a PR closed meanwhile)` });
  if (handedBack) dropped.push({ table: "records.hold", why: `${handedBack} hand-back(s): a person took the PR; Ship adopts it again only on a fresh hand-off` });
  if (malformed) dropped.push({ table: "records", why: `${malformed} record(s) not in the legacy shape (no repo or number)` });
  return { counts: t.counts, dropped };
});
