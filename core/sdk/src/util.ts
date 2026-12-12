import type { HostApi } from "./module.ts";
import { RetryAt } from "./source-module.ts";

const REFUSED = Symbol.for("aidenhq.refused");

/**
 * What module code throws when the arguments or a precondition make a call impossible, before anything was sent or
 * written: the agent reads the message, and a write that ends this way is `failed`, never `unknown`. Throw any other error
 * only after the write may have left. Recognised by a marker, so a copy bundled into a module still counts.
 */
export class Refused extends Error {
  readonly [REFUSED] = true;
}
export const isRefused = (err: unknown): err is Refused => err instanceof Error && REFUSED in err && err[REFUSED] === true;

/** A plain JSON object (not null, not an array). */
export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The key and name of the agent this call runs as (the kernel's, never an argument), or undefined when no agent's own call is asking. */
export async function callingAgent(ctx: Pick<HostApi, "host">): Promise<{ key: string; name: string } | undefined> {
  const who = await ctx.host("agent.key", {}).catch(() => undefined);
  return isMap(who) && typeof who.key === "string" && typeof who.name === "string" ? { key: who.key, name: who.name } : undefined;
}

/** A GitHub repository as `owner/name`. */
export const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** The issues of `repo` a text closes by GitHub's own closing keywords (`Fixes`, `closes:`, with an optional `owner/name` before the number); another repository's are not this repo's. */
export function closedIssues(text: string, repo: string): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d{1,10})\b/gi)) {
    if (m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase()) found.add(Number(m[2]));
  }
  return [...found];
}

/** The GitHub issues (or PRs) a text names with their repository, as `owner/name#n` in lower case: an `/issues/n` or `/pull/n` address, or `owner/name#n`. */
export function issueRefs(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<![\w.-])github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/(?:issues|pull)\/(\d{1,10})\b/gi)) found.add(`${m[1]}#${m[2]}`.toLowerCase());
  for (const m of text.matchAll(/(?<![\w./-])([\w.-]{1,100}\/[\w.-]{1,100})#(\d{1,10})\b/g)) found.add(`${m[1]}#${m[2]}`.toLowerCase());
  return [...found];
}

// Exactly once for a subscriber ([R:design.one-way]): the kernel keys every effect a handler returns `sub:<id>:<position>:<n>`, so a handler
// whose effects are a pure function of its events keeps no table, and the same batch delivered again files nothing twice. A handler that
// changes its own rows must give a re-delivery the effects the first returned: it uses `deliverOnce`, `deliverEach` or `deliverBatch`
// below, in the transaction that writes its rows, never a read, replay and insert of its own. A module whose handlers share one `deliveries` table passes `scope: <handler>`: the receipt key is `<handler>|<position>`.

/**
 * One subscriber event handled once, by its position, in the module's own `deliveries` table (`position` text primary key,
 * `effects` jsonb): a re-delivery returns the effects the first stored, as `stored` reads them, and `work` runs only the
 * first time. Run it in the transaction that writes the event's rows, so the rows and the effects commit together.
 */
export async function deliverOnce<E>(query: HostApi["db"]["query"], position: string, stored: (effects: unknown) => E[], work: () => Promise<E[]>): Promise<E[]> {
  const prior = (await query("select effects from deliveries where position = $1", [position])).rows[0];
  if (prior) return stored(prior.effects);
  const mine = await work();
  await query("insert into deliveries (position, effects) values ($1, $2)", [position, JSON.stringify(mine)]);
  return mine;
}

/** What a batch helper takes beyond its events: `scope` names the handler when one module's handlers share the `deliveries` table (the same event may reach two of them), so a receipt is keyed `<scope>|<position>`. */
export type DeliverOpts = { scope?: string };
const receipt = (opts: DeliverOpts, position: string) => (opts.scope ? `${opts.scope}|${position}` : position);

/** How long a subscriber call starts new events before it hands the rest back: well inside the kernel's 30 s per call. */
export const EVENT_BUDGET_MS = 10_000;

/**
 * A subscriber batch, each event in its own transaction and handled once (`deliverOnce`). Past `budgetMs` of the call, once at
 * least one event was handled afresh, the rest are handed back as `RetryAt(now)`: the kernel runs the batch again at once
 * without counting a try, the handled events replay from their rows, and a slow batch never meets the call's deadline.
 */
export async function deliverEach<V extends { position: string }, E>(
  ctx: { db: Pick<HostApi["db"], "tx"> },
  events: V[],
  stored: (effects: unknown) => E[],
  work: (e: V, tx: { query: HostApi["db"]["query"] }) => Promise<E[]>,
  opts: DeliverOpts & { budgetMs?: number } = {},
): Promise<E[]> {
  const budgetMs = opts.budgetMs ?? EVENT_BUDGET_MS;
  const start = Date.now();
  let fresh = 0;
  const out: E[] = [];
  for (const e of events) {
    out.push(...(await ctx.db.tx(async (tx) => {
      const key = receipt(opts, e.position);
      const prior = (await tx.query("select effects from deliveries where position = $1", [key])).rows[0];
      if (prior) return stored(prior.effects);
      if (fresh > 0 && Date.now() - start >= budgetMs) throw new RetryAt(`${fresh} events handled in ${Date.now() - start} ms: the rest run in the next call`, Date.now());
      fresh++;
      const mine = await work(e, tx);
      await tx.query("insert into deliveries (position, effects) values ($1, $2)", [key, JSON.stringify(mine)]);
      return mine;
    })));
  }
  return out;
}

/**
 * A subscriber batch in one transaction, each event handled once by its position (`deliverOnce`) with two queries for the whole
 * batch: the stored rows read together and the new ones written together. For a handler whose work per event is a query or two of
 * its own, so the batch stays a few milliseconds; one that reads or calls out takes `deliverEach`.
 */
export async function deliverBatch<V extends { position: string }, E>(
  ctx: { db: Pick<HostApi["db"], "tx"> },
  events: V[],
  stored: (effects: unknown) => E[],
  work: (e: V, tx: { query: HostApi["db"]["query"] }) => Promise<E[]>,
  opts: DeliverOpts = {},
): Promise<E[]> {
  if (!events.length) return [];
  return ctx.db.tx(async (tx) => {
    const prior = new Map((await tx.query("select position, effects from deliveries where position = any($1::text[])", [events.map((e) => receipt(opts, e.position))])).rows.map((r) => [String(r.position), r.effects]));
    const out: E[] = [];
    const fresh: { position: string; effects: string }[] = [];
    for (const e of events) {
      const key = receipt(opts, e.position);
      if (prior.has(key)) {
        out.push(...stored(prior.get(key)));
        continue;
      }
      const mine = await work(e, tx);
      out.push(...mine);
      fresh.push({ position: key, effects: JSON.stringify(mine) });
      prior.set(key, mine);
    }
    if (fresh.length) await tx.query("insert into deliveries (position, effects) select p, e::jsonb from unnest($1::text[], $2::text[]) as t(p, e)", [fresh.map((f) => f.position), fresh.map((f) => f.effects)]);
    return out;
  });
}
