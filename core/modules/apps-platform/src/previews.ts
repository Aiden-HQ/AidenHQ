import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { pendingDeploys } from "./pending.ts";
import { DUE, due, type DueEffect } from "./util.ts";

// Pull request previews (ported from legacy apps-mcp previews.ts): the newest PER_APP open PRs of each app that gets previews
// (the kernel says which: `apps.previewable`) run at their heads; every other preview goes. Only same-repository PRs into the
// app's deploy branch. The kernel runs each one in the background (core/src/apps/app-previews.ts), so this subscriber only
// says what should run, and each PR gets one note with its preview's address, rewritten as it changes. A failed preview says
// so on its PR; nothing waits on it, and the next push tries again.
//   on_github     the change feed's PR events keep `prs` (the open PRs) and ask for a pass (`apps-platform.due`): an event handler
//                 makes no outbound call, so the pass itself (apps.previewable, apps.previews, preview_put, preview_remove) is below
//   on_previews   the module's tick or `apps-platform.due` (a pass), and the kernel's word on a note (one GitHub didn't take is said again next pass)

type Query = HostApi["db"]["query"];
export type Effect = { position: string; kind: "call"; connection: string; tool: string; args: Record<string, unknown>; ref?: string | undefined; of?: string[] | undefined } | DueEffect;

export const PER_APP = 3;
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
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal(DUE), body: z.record(z.string(), z.never()) }),
]));

/** The note a preview's PR gets: its address, why it didn't come up, or that it is gone. */
export function noteBody(o: { app: string; sha: string; state: "healthy" | "failed" | "removed"; url?: string | undefined; reason?: string | undefined }): string {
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

/** One pass: what should run, runs; the rest goes; each PR's note follows its preview. Effects are keyed to `position`. */
async function pass(q: Query, ctx: HostApi, position: string): Promise<Effect[]> {
  const { apps } = Previewable.parse(await ctx.host("apps.previewable", {}));
  const { previews: live } = Live.parse(await ctx.host("apps.previews", {}));
  const want = new Map<string, { app: string; pr: number; sha: string; repo: string }>();
  // A note carried from legacy waits for its repository's baseline: until then an empty `prs` there means unknown, not closed.
  const known = new Set((await q("select repo from prs_known")).rows.map((r) => String(r.repo)));
  const repoOf = new Map(apps.map((a) => [a.app, a.repo]));
  for (const a of apps) {
    const { rows } = await q("select number, head from prs where repo = $1 and base_ref = $2 and not fork and head is not null order by number desc limit $3", [a.repo.toLowerCase(), a.branch, PER_APP]);
    for (const r of rows) want.set(name(a.app, Number(r.number)), { app: a.app, pr: Number(r.number), sha: String(r.head), repo: a.repo });
  }
  const notes = new Map((await q("select name, app, pr, repo, said, comment from previews")).rows.map((r) => [String(r.name), r]));
  const out: Effect[] = [];
  const say = (n: { app: string; pr: number; repo: string; comment?: unknown }, body: string, ref?: string) =>
    out.push({ position, kind: "call", ...NOTE, args: { repo: n.repo, number: n.pr, marker: marker(n.app), body: `<!-- ${marker(n.app)} -->\n${body}`, ...(typeof n.comment === "string" || typeof n.comment === "number" ? { comment: Number(n.comment), starts: "**Preview** of `" } : {}) }, ...(ref ? { ref } : {}) });

  // Gone: its PR closed or merged, fell out of the newest, or its app no longer gets previews. Its note says so, and the row
  // stays (`said` gone:<sha>) until GitHub took it: a refused or failed post is said again on the next pass.
  for (const p of live) if (!want.has(p.name) && p.state !== "removing") await ctx.host("apps.preview_remove", { app: p.app, pr: p.pr });
  for (const [n, row] of notes) {
    if (want.has(n)) continue;
    const said = typeof row.said === "string" ? row.said : null;
    if (said?.startsWith(GONE)) continue;
    const at = repoOf.get(String(row.app));
    if (said?.endsWith(":carried") && at && !known.has(at.toLowerCase())) continue;
    const repo = typeof row.repo === "string" ? row.repo : at;
    const sha = live.find((p) => p.name === n)?.sha ?? said?.split(":")[0];
    if (!repo || !sha || !SHA.test(sha) || (said === null && row.comment === null)) {
      await q("delete from previews where name = $1", [n]);
      continue;
    }
    say({ app: String(row.app), pr: Number(row.pr), repo, comment: row.comment }, noteBody({ app: String(row.app), sha, state: "removed" }), `preview:${n}:${GONE}${sha}`);
    await q("update previews set said = $2, repo = $3 where name = $1", [n, `${GONE}${sha}`, repo]);
  }
  for (const [n, w] of want) {
    // A PR back while its removal note waits: its note is said afresh.
    await q(`insert into previews (name, app, pr, repo) values ($1, $2, $3, $4) on conflict (name) do update set repo = excluded.repo, said = case when previews.said like '${GONE}%' then null else previews.said end`, [n, w.app, w.pr, w.repo]);
    try {
      await ctx.host("apps.preview_put", { app: w.app, pr: w.pr, sha: w.sha });
    } catch (e) {
      // One PR the kernel won't preview (its name too long) never holds up the others.
      console.error(`apps: preview ${n} not started`, e);
    }
    // The note follows what the kernel last reported for this head: its address once healthy, or why it failed.
    const p = live.find((x) => x.name === n && x.sha === w.sha && (x.state === "healthy" || x.state === "failed" || x.state === "unknown"));
    // Its address is part of what was said: a host the owner moved is said again.
    const key = p ? `${w.sha}:${p.state}:${digest(p.url ?? "")}` : undefined;
    const note = notes.get(n);
    if (!p || !key || note?.said === key) continue;
    say({ ...w, comment: note?.comment }, noteBody({ app: w.app, sha: w.sha, state: p.state === "healthy" ? "healthy" : "failed", url: p.url, reason: p.reason }), `preview:${n}:${key}`);
    await q("update previews set said = $2 where name = $1", [n, key]);
  }
  return out;
}

/**
 * `preview:check`: the identity gate on a preview's new generation, before the kernel routes it (legacy apps-mcp deploy.ts
 * preview()): the kernel's own plain-HTTP gate, so it runs on every install. `fault`: the platform couldn't run it, so the kernel
 * tries the same head again.
 */
export async function previewCheck(input: unknown, ctx: HostApi): Promise<{ ok: boolean; why?: string; fault?: true }> {
  const { name: preview, gen } = z.object({ name: z.string(), gen: z.number().int().positive() }).parse(input);
  let v: unknown;
  try {
    v = await ctx.host("apps.identity", { name: preview, gen });
  } catch (e) {
    return { ok: false, fault: true, why: `not checked: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}` };
  }
  const r = z.object({ ok: z.boolean(), findings: z.array(z.object({ what: z.string(), verdict: z.string().optional() }).loose()) }).loose().parse(v);
  if (r.ok) return { ok: true };
  const f = r.findings[0];
  // A request that got no answer proves nothing either way: the head is checked again, never failed for it.
  if (f?.verdict === "unconfirmed") return { ok: false, fault: true, why: `not checked: ${f.what}` };
  return { ok: false, why: f?.what ?? "couldn't confirm the app refuses requests without the platform's sign-in" };
}

/** Each event once, by its position, with the effects its first delivery owed; `fn` runs for the batch's new ones. */
async function once(ctx: HostApi, input: unknown, fn: (q: Query, events: z.infer<typeof Delivered>[]) => Promise<Effect[]>, event = false): Promise<Effect[]> {
  const events = z.object({ events: z.array(z.unknown()) }).catch({ events: [] }).parse(input).events.flatMap((v) => {
    const e = Delivered.safeParse(v);
    return e.success ? [e.data] : [];
  });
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
        if (!event || !calls.length) out.push(...stored);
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

/** `subscriber:apps-platform.on_github` (database only): the open PRs follow the feed, and the pass is asked for. */
export const onGithub = (input: unknown, ctx: HostApi) =>
  once(ctx, input, async (q, events) => {
    for (const e of events) await record(q, e.kind, e.body);
    const last = events.at(-1);
    return last ? [due(last.position)] : [];
  }, true);

/** `subscriber:apps-platform.on_previews`: the tick or `apps-platform.due` runs a pass; a note that failed to post is said again on the next one. */
export const onPreviews = (input: unknown, ctx: HostApi) =>
  once(ctx, input, async (q, events) => {
    for (const e of events) {
      const o = e.kind === "call.outcome" ? Outcome.safeParse(e.body) : undefined;
      const m = o?.success ? /^preview:([a-z][a-z0-9-]*-pr-[0-9]+):(.+)$/.exec(o.data.ref) : null;
      if (!o?.success || !m) continue;
      const [, name, key] = m;
      // Sent, or perhaps sent (unknown): a removal note's row goes; a note GitHub didn't take is said again on the next pass.
      const sent = o.data.outcome === "delivered" || o.data.outcome === "unknown";
      if (key?.startsWith(GONE)) await q(sent ? "delete from previews where name = $1 and said = $2" : "update previews set said = $3 where name = $1 and said = $2", [name, key, ...(sent ? [] : [`${key.slice(GONE.length)}:retry`])]);
      else if (!sent) await q("update previews set said = null where name = $1 and said = $2", [name, key]);
    }
    // The module's other tick (health) is not a preview pass.
    const tick = events.findLast((e) => e.kind.endsWith(".tick") && z.object({ name: z.string() }).safeParse(e.body).data?.name === "previews");
    if (tick) await pendingDeploys(q, ctx);
    const asked = tick ?? events.findLast((e) => e.kind === DUE);
    if (!asked) return [];
    // The notes an event delivery owes (stored before event deliveries were database only) go out with this pass, once: their rows go in this transaction.
    const owed = (await q("delete from preview_owed returning position, seq, effect")).rows.sort((a, b) => Number(BigInt(String(a.position)) - BigInt(String(b.position))) || Number(a.seq) - Number(b.seq));
    const sent = owed.flatMap((r) => Stored.parse([r.effect]).map((c) => ({ ...c, position: asked.position, of: [String(r.position)] })));
    return [...sent, ...(await pass(q, ctx, asked.position))];
  });
