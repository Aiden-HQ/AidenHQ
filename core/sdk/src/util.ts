import type { HostApi } from "./module.ts";

/** A plain JSON object (not null, not an array). */
export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A GitHub repository as `owner/name`. */
export const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** The issues of `repo` a text closes by GitHub's own keywords (`Fixes #12`, `closes: acme/api#12`); another repository's are not this repo's. */
export function closedIssues(text: string, repo: string): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d{1,10})\b/gi)) {
    if (m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase()) found.add(Number(m[2]));
  }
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
