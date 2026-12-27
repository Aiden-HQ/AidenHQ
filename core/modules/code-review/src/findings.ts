// A finding's outcome: an answer (fixed, disputed, by design, won't fix, with a reason) closes it at once, with no
// recheck of the claim; the owner's dismissal does too.
import { Refused, type HostApi } from "@aidenhq/core-sdk";

export const WORDS = ["fixed", "disputed", "by design", "won't fix"] as const;
export type Word = (typeof WORDS)[number];
type Tx = { query: HostApi["db"]["query"] };

// An answer word counts only with its delimiter: a colon, a dash with a space after it (`fixed: …`, `fixed — …`), or the commit
// form Ship replies with (`fixed in <sha>: …`, the commit kept in the reason). Prose that merely opens with the word ("Fixed-width
// fields are still truncated.", "Fixed, but …") is no answer.
const WORD = String.raw`(?:fixed|disputed|by design|won['’]?t fix)`;
const DELIM = String.raw`(?:\s*(?::|[-–—](?=\s))|(?=\s+in\s+[0-9a-f]{7,40}\s*:))`;
const ANSWER = new RegExp(String.raw`^\s*(${WORD})${DELIM}([\s\S]*)$`, "i");
const LEADING_WORD = new RegExp(String.raw`^(?:\s*${WORD}${DELIM}\s*)+`, "i");
/** The start of each answer in a comment that may hold several: a line opening with an answer word and its delimiter. */
export const ANSWER_START = new RegExp(String.raw`^ {0,3}(?=${WORD}${DELIM})`, "gim");
const REASON = /\p{L}{2,}/u;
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
  // The commit form's reason is what follows the commit: `fixed in abc1234:` alone says nothing.
  return word && REASON.test(reason.replace(/^in\s+[0-9a-f]{7,40}\s*:/i, "")) ? { word, reason } : undefined;
}

const stripAnswerPrefixes = (reason: string): string => reason.trim().replace(LEADING_WORD, "");
const normalizeReason = (reason: string): string => stripAnswerPrefixes(reason).replace(/^in\s+(?=[0-9a-f]{7,40}\s*:)/i, "");
const COMMIT_REASON = /^[0-9a-f]{7,40}\s*:/i;

/** The normalized outcome and stored reason an answer writes. A `reply` caps a long reason after prefix normalization instead of refusing it. */
function answerClaim(w: { word: string; reason: string; reply?: boolean }): { word: Word; outcome: "fixed" | "dismissed"; claim: string } {
  const word = wordOf(w.word);
  if (!word) throw new Refused("word is one of fixed, disputed, by design or won't fix");
  // A reason repeating the word ("fixed: …") is read without it, so a thread never shows `fixed: fixed: …`.
  const reason = normalizeReason(w.reason);
  if (!w.reply && reason.length > 1500) throw new Refused("reason says what changed or why (letters, at most 1500 characters)");
  // A reply is capped after its repeated prefixes are normalized, so it trims to the same answer as a tool resolve of the same text.
  const capped = w.reply ? reason.slice(0, 1500) : reason;
  if (!REASON.test(capped)) throw new Refused("reason says what changed or why (letters, at most 1500 characters)");
  // Keep the full normalized reason (up to 1500 plus the answer word) so two long reasons never compare equal.
  return { word, outcome: word === "fixed" ? "fixed" : "dismissed", claim: `${word}: ${capped}` };
}

/** The one way an answer closes an open finding: fixed, else dismissed. A repeat answer, or a finding already closed, changes nothing. */
export async function answer(tx: Tx, at: { repo: string; number: number; id: string }, w: { word: string; reason: string; reply?: boolean }, by: string): Promise<boolean> {
  const { outcome, claim } = answerClaim(w);
  const r = await tx.query(
    "update findings set outcome = $4, outcome_at = now(), outcome_reason = $5, outcome_by = $6 where repo = $1 and number = $2 and id = $3 and outcome is null",
    [at.repo, at.number, at.id, outcome, claim, by.slice(0, 100)],
  );
  if (r.rowCount) await threadDue(tx, at);
  return r.rowCount > 0;
}

/** The stored outcome_reason values that mean this answer: full claims, and reply-only caps or pre-normalization forms. */
function storedClaims(w: { word: string; reason: string }): { outcome: "fixed" | "dismissed"; claims: string[]; replyClaims: string[] } {
  const { word, outcome, claim } = answerClaim(w);
  const normalized = normalizeReason(w.reason);
  const oldNormalized = stripAnswerPrefixes(w.reason);
  // A stored reply holds its raw reason capped at 1400 before repeated answer words are stripped.
  const replyClaim = (raw: string, keepCommitPrefix = false) => {
    const reason = (keepCommitPrefix ? stripAnswerPrefixes : normalizeReason)(raw.trim().slice(0, 1400));
    return `${word}: ${reason}`.slice(0, 1500);
  };
  const claims = [claim, claim.slice(0, 1500)];
  const replyClaims = [w.reason, normalized].map((raw) => replyClaim(raw));
  // Before commit forms were normalized, an answer kept the original `in <sha>: …` reason after the word.
  const oldReasons = new Set<string>();
  if (oldNormalized !== normalized) oldReasons.add(oldNormalized);
  if (COMMIT_REASON.test(normalized)) oldReasons.add(`in ${normalized}`);
  for (const reason of oldReasons) {
    if (reason.length <= 1500) claims.push(`${word}: ${reason}`);
    else replyClaims.push(`${word}: ${reason.slice(0, 1500)}`);
    replyClaims.push(replyClaim(reason, true));
  }
  replyClaims.push(replyClaim(w.reason, true));
  const claimed = new Set(claims);
  return {
    outcome,
    claims: [...claimed],
    replyClaims: [...new Set(replyClaims)].filter((candidate) => !claimed.has(candidate)),
  };
}

/** Whether a finding is already closed with exactly this normalized answer (a repeated resolve is a no-op). */
export async function answeredWith(tx: Tx, at: { repo: string; number: number; id: string }, w: { word: string; reason: string }): Promise<boolean> {
  const { outcome, claims, replyClaims } = storedClaims(w);
  return Boolean((await tx.query(
    "select 1 from findings where repo = $1 and number = $2 and id = $3 and outcome = $4 and (outcome_reason = any($5::text[]) or (outcome_by like 'reply:%' and outcome_reason = any($6::text[])))",
    [at.repo, at.number, at.id, outcome, claims, replyClaims],
  )).rowCount);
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
