import type { RunEndCode } from "../kinds/index.ts";

// `failed` and `error` name no specific failure; grouping by them alone would merge unrelated ones.
const GENERIC_ENDS: readonly RunEndCode[] = ["failed", "error"];
const SQL_GENERIC_ENDS = GENERIC_ENDS.map((c) => `'${c}'`).join(", ");

/** A failed attempt's stable identity for grouping: its end code when specific, else its words. SQL for a `core.attempts` alias. */
export const FAILURE_KEY = (alias?: string): string => {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  const code = `${column("outcome")}->>'code'`;
  return `(case when nullif(${code}, '') not in (${SQL_GENERIC_ENDS}) then 'code:' || (${code}) else 'why:' || coalesce(${column("why")}, '') end)`;
};

/** The same identity for rows read in JS: a specific end code, else the reason the caller normalized. */
export const failureKey = (code: string | null | undefined, why: string): string => {
  const specific = code && !GENERIC_ENDS.some((c) => c === code) ? code : undefined;
  return specific ? `code:${specific}` : `why:${why}`;
};
