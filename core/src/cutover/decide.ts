import { refuse, type Authority, type Refusal } from "../kinds/index.ts";

// The importer's mappings that branch, as data and pure functions; the shells read legacy rows and apply these.

/** Paperclip issue status → new task status; any other status fails the import naming it. */
export const ISSUE_STATUS: Record<string, "open" | "done" | "cancelled"> = {
  backlog: "open",
  todo: "open",
  in_progress: "open",
  in_review: "open",
  blocked: "open",
  done: "done",
  cancelled: "cancelled",
};
export function taskStatus(issue: string): "open" | "done" | "cancelled" | Refusal {
  return ISSUE_STATUS[issue] ?? refuse("unknown_status", `Paperclip status "${issue}" has no mapping`);
}

/** A legacy authority value (job, wake sender, record requester): only `owner` stays owner; anything else is external. */
export const authorityOf = (legacy: unknown): Authority => (legacy === "owner" ? "owner" : "external");

/** Decision 11: the importer reads exactly one legacy release, compared by name and product sha. */
export function checkRelease(found: { name: string; sha: string }, expected: { name: string; sha: string }): Refusal | undefined {
  if (!expected.name || !expected.sha) return refuse("release_unset", "LEGACY_RELEASE is not set: the core-* candidate names the legacy release it imports");
  if (found.name !== expected.name || found.sha !== expected.sha)
    return refuse("wrong_release", `legacy runs ${found.name || "an unnamed release"} at ${found.sha || "an unknown sha"}; this importer reads ${expected.name} at ${expected.sha}`);
  return undefined;
}

// ---- settings lane (spend, settings, grants, schedules)

/** The days the ledger keeps (retention's window), so older legacy days are not carried (E8-4). */
const SPEND_DAYS = 62;
/** The first day of the carried window, as `YYYY-MM-DD`. */
export const spendCutoff = (now: Date): string => new Date(now.getTime() - SPEND_DAYS * 86_400_000).toISOString().slice(0, 10);
/** Legacy `spend_day.nano` (whole nano-dollars) as dollars; exact to the nano in a Postgres numeric. */
export const nanoToUsd = (nano: number): string => (nano / 1e9).toFixed(9);

/** Legacy `spend_day` rows summed over `kind` per (day, agent); an empty agent (a call with no agent) maps to ''. */
export function dayTotals(rows: { day: string; agent: string; nano: number }[], cutoff: string): { day: string; agent: string; nano: number }[] {
  const sums = new Map<string, { day: string; agent: string; nano: number }>();
  for (const r of rows) {
    if (r.day < cutoff) continue;
    const k = `${r.day}\u0000${r.agent}`;
    const cur = sums.get(k) ?? { day: r.day, agent: r.agent, nano: 0 };
    cur.nano += r.nano;
    sums.set(k, cur);
  }
  return [...sums.values()].sort((a, b) => (a.day + a.agent < b.day + b.agent ? -1 : 1));
}

/** A legacy `spend_task.subject` of a standing task carries `:<day>` (capped per owner-day); only whole-life subjects carry. */
export const wholeLifeSubject = (subject: string): boolean => !subject.includes(":");

// Identity (plan "Legacy store mapping", board auth). Only the owner is imported; the cutover stops when the marked
// owner can't sign in to the new core with the same password and TOTP.

/** A legacy Better Auth account as the owner check needs it. `disabled` is legacy's own ban rule, applied by the shell. */
export type LegacyAccount = { id: string; email: string; owner: boolean; disabled: boolean; password: boolean; totp: boolean };

/** The account with `user.owner = true`, if it is enabled with a password and an enrolled TOTP; `flag` (`--owner`) only confirms it. */
export function pickOwner(accounts: readonly LegacyAccount[], flag?: string): LegacyAccount | Refusal {
  const marked = accounts.filter((a) => a.owner);
  const [owner] = marked;
  if (marked.length !== 1 || !owner) return refuse("owner_count", `legacy has ${marked.length} accounts marked owner; the import needs exactly one`);
  if (flag !== undefined && flag.toLowerCase() !== owner.email.toLowerCase()) return refuse("owner_mismatch", `--owner ${flag} is not the legacy owner account`);
  if (owner.disabled) return refuse("owner_disabled", `the legacy owner ${owner.email} is disabled`);
  if (!owner.password) return refuse("owner_no_password", `the legacy owner ${owner.email} has no password account`);
  if (!owner.totp) return refuse("owner_no_totp", `the legacy owner ${owner.email} has no enrolled TOTP`);
  return owner;
}
