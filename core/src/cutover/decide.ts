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
