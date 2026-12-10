// A finding's outcome: an answer (fixed, disputed, by design, won't fix, with a reason) closes it at once, with no
// recheck of the claim; the owner's dismissal does too. Ported from the legacy engine's answer(), resolve() and dismiss().
import { Refused, type HostApi } from "@aidenhq/core-sdk";

export const WORDS = ["fixed", "disputed", "by design", "won't fix"] as const;
export type Word = (typeof WORDS)[number];
type Tx = { query: HostApi["db"]["query"] };

const ANSWER = /^\s*(fixed|disputed|by design|won['’]?t fix)\b[\s:,.;\-–—]*([\s\S]*)$/i;
const LEADING_WORD = /^(?:\s*(?:fixed|disputed|by design|won['’]?t fix)(?:\s*:|\s+[-–—])\s*)+/i;
const REASON = /\p{L}{2,}/u;
export const SLUG = /^[\w.-]+\/[\w.-]+$/;
export const FINDING_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** An answer's word as it is stored and shown: lower case, no apostrophe, `won't fix`. */
export const wordOf = (w: string): Word | undefined => {
  const x = w.trim().toLowerCase().replace(/['’]/g, "").replace("wont", "won't");
  return WORDS.find((k) => k === x);
};

/** The answer in a reply: its word and its reason, which must say something (letters, not only punctuation or a signature). */
export function answerOf(body: string): { word: Word; reason: string } | undefined {
  if (body.includes("<!-- aidenhq-")) return undefined;
  const m = ANSWER.exec(body);
  const word = m?.[1] ? wordOf(m[1]) : undefined;
  const reason = m?.[2]?.trim() ?? "";
  return word && REASON.test(reason) ? { word, reason } : undefined;
}

/** The one way an answer closes an open finding: fixed, else dismissed. A repeat answer, or a finding already closed, changes nothing. */
export async function answer(tx: Tx, at: { repo: string; number: number; id: string }, w: { word: string; reason: string }, by: string): Promise<boolean> {
  const word = wordOf(w.word);
  if (!word) throw new Refused("word is one of fixed, disputed, by design or won't fix");
  // A reason repeating the word ("fixed: …") is read without it, so a thread never shows `fixed: fixed: …`.
  const reason = w.reason.trim().replace(LEADING_WORD, "");
  if (!REASON.test(reason) || reason.length > 1500) throw new Refused("reason says what changed or why (letters, at most 1500 characters)");
  const claim = `${word}: ${reason}`.slice(0, 1500);
  const r = await tx.query(
    "update findings set outcome = $4, outcome_at = now(), outcome_reason = $5, outcome_by = $6 where repo = $1 and number = $2 and id = $3 and outcome is null",
    [at.repo, at.number, at.id, word === "fixed" ? "fixed" : "dismissed", claim, by.slice(0, 100)],
  );
  if (r.rowCount) await threadDue(tx, at);
  return r.rowCount > 0;
}

/** An answered or dismissed finding's review thread, queued for the work pass to resolve (`resolveThreads`), however it was answered. */
async function threadDue(tx: Tx, at: { repo: string; number: number; id: string }): Promise<void> {
  await tx.query("insert into thread_due (repo, number, finding) values ($1, $2, $3) on conflict (repo, number, finding) do update set ready_at = now(), queued_at = now()", [at.repo, at.number, at.id]);
}

/** The owner's dismissal: closes the finding like an answer, with the owner's reason. */
export async function dismiss(tx: Tx, at: { repo: string; number: number; id: string }, reason: string, by: string): Promise<boolean> {
  if (!reason.trim() || reason.length > 1000) throw new Refused("say why in reason (at most 1000 characters)");
  const r = await tx.query(
    "update findings set outcome = 'dismissed', outcome_at = now(), outcome_reason = $4, outcome_by = $5 where repo = $1 and number = $2 and id = $3 and outcome is null",
    [at.repo, at.number, at.id, reason, by.slice(0, 100)],
  );
  if (r.rowCount) await threadDue(tx, at);
  return r.rowCount > 0;
}
