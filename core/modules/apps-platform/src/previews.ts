import type { HostApi } from "@aidenhq/core-sdk";
import { isPassCut, passRead, z } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { Changed, reconcileBuilds } from "./builds.ts";
import { inPass, WRITE_RESERVE_MS } from "./pass.ts";
import { pendingDeploys } from "./pending.ts";
import { DUE, DueFields, due, type DueEffect } from "./util.ts";

// Pull request previews: the newest PER_APP open PRs of each app that gets previews
// (the kernel says which: `apps.previewable`) run at their heads; every other preview goes. Only same-repository PRs into the
// app's deploy branch. The kernel runs each one in the background (core/src/apps/app-previews.ts), so this subscriber only
// says what should run, and each PR gets one note with its preview's address, rewritten as it changes. A failed preview says
// so on its PR; nothing waits on it, and the next push tries again.
//   on_github     the change feed's PR events keep `prs` (the open PRs) and ask for a pass (`apps-platform.due`): an event handler
//                 makes no outbound call, so the pass itself (apps.previewable, apps.previews, preview_put, preview_remove) is below
//   on_previews   the module's tick or `apps-platform.due` (a pass), and the kernel's word on a note (one GitHub didn't take is said again next pass)

type Query = HostApi["db"]["query"];
export type Effect = { position: string; kind: "call"; connection: string; tool: string; args: Record<string, unknown>; ref?: string | undefined; of?: string[] | undefined } | DueEffect | z.infer<typeof Changed>;

const PER_APP = 3;
const SHA = /^[0-9a-f]{40}$/;
// A removal note sent and waiting on GitHub's word: `said` is gone:<sha>.
const GONE = "gone:";
const NOTE = { connection: "github", tool: "pr_note_put" } as const;
// A redelivered event is answered from here this long.
const KEEP_DELIVERIES = "2 days";

const Delivered = z.object({ position: z.string(), kind: z.string(), body: z.unknown() });
const Pr = z.object({ number: z.number().int().positive(), head: z.string().optional(), base_ref: z.string().optional(), fork: z.boolean().optional() }).loose();
const Feed = z.object({ resource: z.string(), data: Pr.extend({ change: z.string().optional(), open: z.array(Pr).optional() }).partial({ number: true }).optional() }).loose();
const Previewable = z.object({ apps: z.array(z.object({ app: z.string(), repo: z.string(), branch: z.string(), host: z.string() })) });
const Live = z.object({ previews: z.array(z.object({ name: z.string(), app: z.string(), pr: z.number(), sha: z.string(), state: z.string(), reason: z.string().optional(), url: z.string().optional() })) });
const Outcome = z.object({ ref: z.string(), outcome: z.string() }).loose();
const Stored = z.array(z.union([
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional(), of: z.array(z.string()).optional() }),
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal(DUE), body: DueFields }),
  Changed,
]));

/** The note a preview's PR gets: its address, why it didn't come up, or that it is gone. */
function noteBody(o: { app: string; sha: string; state: "healthy" | "failed" | "removed"; url?: string | undefined; reason?: string | undefined }): string {
  const at = `\`${o.sha.slice(0, 12)}\``;
  if (o.state === "removed") return `**Preview** of ${at} removed.`;
  if (o.state === "failed") return `**Preview** of ${at} didn't come up: ${o.reason ?? "it didn't build, start or get healthy"}. The next push tries again. Nothing waits on it.`;
  return `**Preview** of ${at}: ${o.url ?? "(no address yet)"}\n\nSame access as \`${o.app}\`. It has its own empty database (never the live data), placeholder secrets and no connections to other apps. It follows every push and is removed when this PR closes. Nothing waits on it.`;
}
/** A short stand-in for an address in a note's key (the key rides in a call's `ref`, at most 200 characters): FNV-1a, 32 bits. */
const digest = (t: string) => {
  let h = 0x811c9dc5;
  for (const c of t) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};
const marker = (app: string) => `aidenhq-preview-${app}`;
const name = (app: string, pr: number) => `${app}-pr-${pr}`;

/** What the change feed says of one PR, kept in `prs`: an open PR at its head and base, or gone once it closes. */
async function record(q: Query, kind: string, body: unknown): Promise<void> {
  const f = Feed.safeParse(body);
  if (!f.success) return;
  const repo = f.data.resource.toLowerCase();
  const d = f.data.data ?? {};
  const put = (p: z.infer<typeof Pr>) =>
    q(
      `insert into prs (repo, number, head, base_ref, fork) values ($1, $2, $3, $4, $5)
       on conflict (repo, number) do update set head = coalesce(excluded.head, prs.head), base_ref = coalesce(excluded.base_ref, prs.base_ref), fork = excluded.fork`,
      [repo, p.number, p.head && SHA.test(p.head) ? p.head : null, p.base_ref ?? null, p.fork === true],
    );
  if (kind === "github.resync") {
    // The feed's baseline: exactly these PRs are open now.
    const open = d.open ?? [];
    await q("insert into prs_known (repo) values ($1) on conflict do nothing", [repo]);
    await q("delete from prs where repo = $1 and not (number = any($2::int[]))", [repo, open.map((p) => p.number)]);
    for (const p of open) await put(p);
    return;
  }
  if (d.number === undefined) return;
  const closed = kind === "pull_request.closed" || (kind === "codehost.pr_changed" && (d.change === "closed" || d.change === "merged"));
  if (closed) await q("delete from prs where repo = $1 and number = $2", [repo, d.number]);
  else if (kind.startsWith("pull_request.")) await put({ ...d, number: d.number });
}

const parseEvents = (input: unknown): z.infer<typeof Delivered>[] =>
  z.object({ events: z.array(z.unknown()) }).catch({ events: [] }).parse(input).events.flatMap((v) => {
    const e = Delivered.safeParse(v);
    return e.success ? [e.data] : [];
  });

/** `subscriber:apps-platform.on_github` (database only): the open PRs follow the feed, and the pass is asked for. */
export const onGithub = (input: unknown, ctx: HostApi) =>
  onceEvent(ctx, input, async (q, events) => {
    for (const e of events) await record(q, e.kind, e.body);
    const last = events.at(-1);
    return last ? [due(last.position)] : [];
  });

/** Each feed event once, by its position, with the effects its first delivery owed. */
async function onceEvent(ctx: HostApi, input: unknown, fn: (q: Query, events: z.infer<typeof Delivered>[]) => Promise<Effect[]>): Promise<Effect[]> {
  const events = parseEvents(input);
  return ctx.db.tx(async ({ query: q }) => {
    // One pass at a time: the feed's subscriber and the tick never both say a note.
    await q("select pg_advisory_xact_lock(hashtext('apps-platform:previews'))");
    await q(`delete from preview_deliveries where at < now() - interval '${KEEP_DELIVERIES}'`);
    const out: Effect[] = [];
    const fresh: z.infer<typeof Delivered>[] = [];
    for (const e of events) {
      const prior = (await q("select effects from preview_deliveries where position = $1", [e.position])).rows[0];
      if (!prior) fresh.push(e);
      else {
        const stored = Stored.parse(prior.effects);
        const calls = stored.filter((x) => x.kind === "call");
        // An event delivery returns no call: a note stored before event deliveries were database only is owed to the pass, which sends it once.
        if (!calls.length) out.push(...stored);
        else {
          for (const [i, c] of calls.entries()) await q("insert into preview_owed (position, seq, effect) values ($1, $2, $3) on conflict do nothing", [e.position, i, JSON.stringify(c)]);
          const rest = stored.filter((x) => x.kind !== "call");
          await q("update preview_deliveries set effects = $2 where position = $1", [e.position, JSON.stringify(rest)]);
          out.push(...rest, due(e.position));
        }
      }
    }
    if (!fresh.length) return out;
    const owed = await fn(q, fresh);
    for (const e of fresh) await q("insert into preview_deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(owed.filter((x) => x.position === e.position))]);
    return [...out, ...owed];
  });
}

const emptyReceipts = async (ctx: HostApi, events: { position: string }[]) => {
  await passTx(ctx, "storing the preview tick's receipts", async (q) => {
    await q("select pg_advisory_xact_lock(hashtext('apps-platform:previews'))");
    await q(`delete from preview_deliveries where at < now() - interval '${KEEP_DELIVERIES}'`);
    for (const e of events) await q("insert into preview_deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [e.position, JSON.stringify([])]);
  });
};

/** `subscriber:apps-platform.on_previews`: the tick or `apps-platform.due` runs a pass; a note that failed to post is said again on the next one.
 *  Host calls stay outside every transaction; the pass's rows and receipts commit together at the end. */
export async function onPreviews(input: unknown, ctx: HostApi, by?: number): Promise<{ effects: Effect[]; more: boolean }> {
  const events = parseEvents(input);
  if (!events.length) return { effects: [], more: false };
  let priorRows: Record<string, unknown>[];
  try {
    priorRows = (await passRead(ctx, "reading the preview deliveries", () => ctx.db.query("select position, effects, more from preview_deliveries where position = any($1::text[])", [events.map((e) => e.position)]))).rows;
  } catch (err) {
    if (isPassCut(err)) return { effects: [], more: true };
    throw err;
  }
  const prior = new Map(priorRows.map((r) => [String(r.position), { effects: Stored.parse(r.effects), more: r.more === true }]));
  const out: Effect[] = [];
  const fresh: z.infer<typeof Delivered>[] = [];
  let priorMore = false;
  for (const e of events) {
    const p = prior.get(e.position);
    if (!p) {
      fresh.push(e);
      continue;
    }
    out.push(...p.effects);
    if (p.more) priorMore = true;
  }
  if (!fresh.length) return { effects: out, more: priorMore };

  // Call outcomes are small database updates: they run even when the pass has no room for host calls.
  for (const e of fresh) {
    if (e.kind !== "call.outcome") continue;
    const o = Outcome.safeParse(e.body);
    const m = o.success ? /^preview:([a-z][a-z0-9-]*-pr-[0-9]+):(.+)$/.exec(o.data.ref) : null;
    if (!o.success || !m) continue;
    const [, n, key] = m;
    // Sent, or perhaps sent (unknown): a removal note's row goes; a note GitHub didn't take is said again on the next pass.
    const sent = o.data.outcome === "delivered" || o.data.outcome === "unknown";
    if (key?.startsWith(GONE)) await ctx.db.query(sent ? "delete from previews where name = $1 and said = $2" : "update previews set said = $3 where name = $1 and said = $2", [n, key, ...(sent ? [] : [`${key.slice(GONE.length)}:retry`])]);
    else if (!sent) await ctx.db.query("update previews set said = null where name = $1 and said = $2", [n, key]);
  }

  // The module's other tick (health) is not a preview pass.
  const tick = fresh.findLast((e) => e.kind.endsWith(".tick") && z.object({ name: z.string() }).safeParse(e.body).data?.name === "previews");
  const asked = tick ?? fresh.findLast((e) => e.kind === DUE);
  if (!asked) {
    try {
      await emptyReceipts(ctx, fresh);
    } catch (err) {
      if (!isPassCut(err)) throw err;
    }
    return { effects: out, more: priorMore };
  }
  if (!inPass(ctx, by)) return { effects: out, more: true };

  let pendingMore = false;
  try {
    if (await pendingDeploys(ctx, by, Boolean(tick))) pendingMore = true;
  } catch (err) {
    if (isPassCut(err)) pendingMore = true;
    else throw err;
  }
  const result = await runPreviewPass(ctx, asked.position, fresh, { by, pendingMore });
  if (!result) return { effects: out, more: true };
  return { effects: [...out, ...result.effects], more: result.more || priorMore };
}

type Op = { sql: string; params: unknown[] };

/** One preview pass: host reads and preview_put/preview_remove outside the transaction, then one short transaction commits state and receipts. */
async function runPreviewPass(ctx: HostApi, position: string, fresh: z.infer<typeof Delivered>[], o: { by?: number | undefined; pendingMore: boolean }): Promise<{ effects: Effect[]; more: boolean } | null> {
  const { by, pendingMore } = o;
  let plan: z.infer<typeof Previewable>;
  let live: z.infer<typeof Live>["previews"];
  try {
    plan = Previewable.parse(await passRead(ctx, "reading previewable apps", () => ctx.host("apps.previewable", {})));
    live = Live.parse(await passRead(ctx, "reading live previews", () => ctx.host("apps.previews", {}))).previews;
  } catch (err) {
    if (isPassCut(err)) return null;
    throw err;
  }

  let snap: { known: Set<string>; notes: Map<string, Record<string, unknown>>; want: Map<string, { app: string; pr: number; sha: string; repo: string }>; previewCursor: { after: string; retry: string } };
  try {
    snap = await passTx(ctx, "reading preview state", async (q) => {
      const known = new Set((await q("select repo from prs_known")).rows.map((r) => String(r.repo)));
      const notes = new Map((await q("select name, app, pr, repo, said, comment from previews")).rows.map((r) => [String(r.name), r]));
      const cursorRow = (await q("select after, retry from preview_cursor where id")).rows[0];
      const previewCursor = { after: String(cursorRow?.after ?? ""), retry: String(cursorRow?.retry ?? "") };
      const want = new Map<string, { app: string; pr: number; sha: string; repo: string }>();
      if (plan.apps.length) {
        const { rows } = await q(
          `select a.app, a.repo, p.number, p.head
           from unnest($1::text[], $2::text[], $3::text[]) as a(app, repo, branch)
           join lateral (
             select number, head from prs
             where repo = lower(a.repo) and base_ref = a.branch and not fork and head is not null
             order by number desc limit $4
           ) p on true`,
          [plan.apps.map((a) => a.app), plan.apps.map((a) => a.repo), plan.apps.map((a) => a.branch), PER_APP],
        );
        for (const r of rows) want.set(name(String(r.app), Number(r.number)), { app: String(r.app), pr: Number(r.number), sha: String(r.head), repo: String(r.repo) });
      }
      return { known, notes, want, previewCursor };
    });
  } catch (err) {
    if (isPassCut(err)) return null;
    throw err;
  }

  const repoOf = new Map(plan.apps.map((a) => [a.app, a.repo]));
  const ops: Op[] = [];
  const noteEffects: Effect[] = [];
  const say = (n: { app: string; pr: number; repo: string; comment?: unknown }, body: string, ref?: string) =>
    noteEffects.push({ position, kind: "call", ...NOTE, args: { repo: n.repo, number: n.pr, marker: marker(n.app), body: `<!-- ${marker(n.app)} -->\n${body}`, ...(typeof n.comment === "string" || typeof n.comment === "number" ? { comment: Number(n.comment), starts: "**Preview** of `" } : {}) }, ...(ref ? { ref } : {}) });
  let passMore = false;

  // Gone: its PR closed or merged, fell out of the newest, or its app no longer gets previews.
  for (const p of live) {
    if (snap.want.has(p.name) || p.state === "removing") continue;
    if (!inPass(ctx, by)) {
      passMore = true;
      break;
    }
    try {
      await passRead(ctx, `removing preview ${p.name}`, () => ctx.host("apps.preview_remove", { app: p.app, pr: p.pr }));
    } catch (err) {
      if (isPassCut(err)) {
        passMore = true;
        break;
      }
      throw err;
    }
  }

  // Its note says so, and the row stays (`said` gone:<sha>) until GitHub took it: a refused or failed post is said again on the next pass.
  for (const [n, row] of snap.notes) {
    if (snap.want.has(n)) continue;
    if (!inPass(ctx, by)) {
      passMore = true;
      break;
    }
    const said = typeof row.said === "string" ? row.said : null;
    if (said?.startsWith(GONE)) continue;
    const at = repoOf.get(String(row.app));
    if (said?.endsWith(":carried") && at && !snap.known.has(at.toLowerCase())) continue;
    const repo = typeof row.repo === "string" ? row.repo : at;
    const sha = live.find((p) => p.name === n)?.sha ?? said?.split(":")[0];
    if (!repo || !sha || !SHA.test(sha) || (said === null && row.comment === null)) {
      ops.push({ sql: "delete from previews where name = $1", params: [n] });
      continue;
    }
    say({ app: String(row.app), pr: Number(row.pr), repo, comment: row.comment }, noteBody({ app: String(row.app), sha, state: "removed" }), `preview:${n}:${GONE}${sha}`);
    ops.push({ sql: "update previews set said = $2, repo = $3 where name = $1", params: [n, `${GONE}${sha}`, repo] });
  }

  let wantCursor = snap.previewCursor.after;
  let retry = snap.previewCursor.retry;
  if (retry && !snap.want.has(retry)) retry = "";
  let nextRetry = retry;
  let wantMore = false;
  // Entries settle in name order. A put that succeeds, is refused, or is not needed advances the cursor. A put cut by the
  // deadline is left unsettled and retried once by the next continuation (`retry`); if it is cut again the cursor moves
  // past it, so a stuck prefix cannot starve later previews. The cursor clears when the sweep finishes, so a settled entry
  // cut by the deadline is tried again on the next sweep.
  for (const [n, w] of [...snap.want.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const retrying = retry === n;
    const skipPut = !retrying && n <= wantCursor;
    if (!inPass(ctx, by)) {
      passMore = true;
      wantMore = true;
      break;
    }
    if (retrying) nextRetry = "";
    const note = snap.notes.get(n);
    // A PR back while its removal note waits: its note is said afresh.
    if (!note || String(note.repo ?? "") !== w.repo || (typeof note.said === "string" && note.said.startsWith(GONE))) {
      ops.push({ sql: `insert into previews (name, app, pr, repo) values ($1, $2, $3, $4) on conflict (name) do update set repo = excluded.repo, said = case when previews.said like '${GONE}%' then null else previews.said end`, params: [n, w.app, w.pr, w.repo] });
    }
    const current = live.find((x) => x.name === n && x.sha === w.sha);
    if (!skipPut && (!current || current.state === "unknown" || current.state === "removing")) {
      try {
        await passRead(ctx, `starting preview ${n}`, () => ctx.host("apps.preview_put", { app: w.app, pr: w.pr, sha: w.sha }));
      } catch (err) {
        if (isPassCut(err)) {
          passMore = true;
          wantMore = true;
          if (retrying) wantCursor = n;
          else nextRetry = n;
          break;
        }
        // One PR the kernel won't preview (its name too long) never holds up the others.
        console.error(`apps: preview ${n} not started`, err);
      }
    }
    if (n > wantCursor) wantCursor = n;
    // The note follows what the kernel last reported for this head: its address once healthy, or why it failed.
    const p = live.find((x) => x.name === n && x.sha === w.sha && (x.state === "healthy" || x.state === "failed" || x.state === "unknown"));
    // Its address is part of what was said: a host the owner moved is said again.
    const key = p ? `${w.sha}:${p.state}:${digest(p.url ?? "")}` : undefined;
    if (!p || !key || note?.said === key) continue;
    say({ ...w, comment: note?.comment }, noteBody({ app: w.app, sha: w.sha, state: p.state === "healthy" ? "healthy" : "failed", url: p.url, reason: p.reason }), `preview:${n}:${key}`);
    ops.push({ sql: "update previews set said = $2 where name = $1", params: [n, key] });
  }

  const buildMore = await reconcileBuilds(ctx, by);

  try {
    return await passTx(ctx, "saving the preview pass", async (q) => {
      await q("select pg_advisory_xact_lock(hashtext('apps-platform:previews'))");
      await q(`delete from preview_deliveries where at < now() - interval '${KEEP_DELIVERIES}'`);
      // The notes an event delivery owes (stored before event deliveries were database only) go out with this pass, once.
      const owed = (await q("delete from preview_owed returning position, seq, effect")).rows.sort((a, b) => Number(BigInt(String(a.position)) - BigInt(String(b.position))) || Number(a.seq) - Number(b.seq));
      const sent: Effect[] = [];
      for (const r of owed) {
        const c = Stored.parse([r.effect])[0];
        if (!c) continue;
        sent.push(c.kind === "call" ? { ...c, position, of: [String(r.position)] } : { ...c, position });
      }
      const changed = (await q("select id, app from build_changes order by build_key, id limit 100")).rows;
      if (changed.length) await q("delete from build_changes where id = any($1::bigint[])", [changed.map((r) => Number(r.id))]);
      const changedEffects: Effect[] = changed.map((r) => ({ position, kind: "emit" as const, event: "app.changed", body: { app: String(r.app) } }));
      if (wantMore) await q("insert into preview_cursor (id, after, retry) values (true, $1, $2) on conflict (id) do update set after = excluded.after, retry = excluded.retry", [wantCursor, nextRetry]);
      else await q("delete from preview_cursor where id");
      for (const op of ops) await q(op.sql, op.params);
      const effects: Effect[] = [...sent, ...changedEffects, ...noteEffects];
      const more = passMore || buildMore || pendingMore || changed.length === 100;
      for (const e of fresh) await q("insert into preview_deliveries (position, effects, more) values ($1, $2, $3)", [e.position, JSON.stringify(effects.filter((x) => x.position === e.position)), e.position === position ? more : false]);
      return { effects, more };
    }, { reserve: WRITE_RESERVE_MS });
  } catch (err) {
    if (isPassCut(err)) return null;
    throw err;
  }
}
