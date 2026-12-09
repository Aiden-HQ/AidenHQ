import type { HostApi } from "./module.ts";

const REFUSED = Symbol.for("aidenhq.refused");

/**
 * What module code throws when the arguments or a precondition make a call impossible, before anything was sent or
 * written: the agent reads the message, and a write that ends this way is `failed`, never `unknown`. Throw any other error
 * only after the write may have left. Recognised by a marker, so a copy bundled into a module still counts.
 */
export class Refused extends Error {
  readonly [REFUSED] = true;
}
export const isRefused = (err: unknown): err is Error => err instanceof Error && (err as { [REFUSED]?: unknown })[REFUSED] === true;

/** A plain JSON object (not null, not an array). */
export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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
