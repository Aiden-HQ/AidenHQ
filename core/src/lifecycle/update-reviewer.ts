// The installed reviewer applied to an update (plan p7, Trust): the change from the running kernel to the candidate, plus the manifest,
// read for malice only, with the same prompt and rules as every destructive write. It fails open: a model or fetch failure approves,
// and so does a rejection that quotes no line it was shown. [R:core.destructive-only-review]
import { z } from "zod";
import { cap, fence, MALICE_CODES } from "../loop/index.ts";
import type { UpdateReviewer, UpdateTarget } from "./review.ts";

const DIFF_MAX = 150_000;
const Verdict = z.object({
  decision: z.enum(["approve", "reject", "escalate"]),
  reason_code: z.string(),
  reason: z.string(),
  findings: z.array(z.object({ issue: z.string(), quote: z.string() })).default([]),
});
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export type UpdateReviewerDeps = {
  /** The reviewer's instructions (prompts/reviewer.md). */
  instructions: string;
  /** One checker-model call, billed to the install; throws on a provider or billing failure. `attempt` (1 or 2) keys the spend, so a retry is its own call. */
  ask(instructions: string, input: string, attempt: number): Promise<string>;
  /** The change between the two kernels as a unified diff; throws when GitHub cannot be read. */
  diff(t: UpdateTarget): Promise<string>;
};

const MAX_PARTS = 8;

export function createUpdateReviewer(d: UpdateReviewerDeps): UpdateReviewer {
  return async (t) => {
    // The change itself may be unreadable (GitHub down or rate-limited): the verified manifest is still judged, and says so.
    let diff: string;
    try {
      diff = await d.diff(t);
    } catch (e) {
      diff = `(the source change could not be read: ${e instanceof Error ? e.message : String(e)}; judge the manifest alone)`;
    }
    const reason = t.ownerRequested ? "the owner asked for this update (Retry or Update now): their own request, reviewed for malice only." : "an official update, reviewed for malice only.";
    const card = `CARD (code's own account of this action)\naction: install the AidenHQ update ${t.release} from ${t.running.release}\nrunning kernel: ${t.running.kernel}\ncandidate kernel: ${t.kernel}\nmanifest sha256: ${t.manifestSha256}\ncompare: ${t.compareUrl}\nreason: ${reason}`;
    const manifest = t.manifest ? JSON.stringify(t.manifest, null, 1) : "";
    // A long change is read in bounded parts, each judged on its own; any rejection stops the update. Past the part limit the
    // unread remainder is named in the recorded reason, so the approval never claims coverage it did not have.
    const parts: string[] = [];
    for (let i = 0; i < diff.length && parts.length < MAX_PARTS; i += DIFF_MAX) parts.push(diff.slice(i, i + DIFF_MAX));
    if (!parts.length) parts.push("");
    const unread = Math.max(0, diff.length - MAX_PARTS * DIFF_MAX);
    let last = "";
    let failed = false;
    let escalated: { decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean } | undefined;
    for (const [n, shown] of parts.entries()) {
      const label = parts.length > 1 ? `part ${n + 1} of ${parts.length}` : "whole";
      const input = `${card}\n\n## The release manifest (image digests, updater binaries, foreign services)\n\n${fence(cap(manifest, 20_000), "manifest")}\n\n## The change (${label})\n\n${fence(shown, "diff")}`;
      const v = await judge(d, input, squash(`${card}\n${manifest}\n${shown}`));
      // A rejection stops at once; an escalation is kept while the remaining parts are still read (a later part may reject).
      if (v.decision === "reject") return v;
      if (v.decision === "escalate") escalated ??= v;
      if (v.failOpen) failed = true;
      last = v.reason;
    }
    if (escalated) return escalated;
    // A part the reviewer could not read leaves the whole unread: a retry of a refusal must not treat it as approved.
    return { decision: "approve", reason: unread ? `${last} (coverage: the first ${MAX_PARTS * DIFF_MAX} of ${diff.length} characters of the change were reviewed)` : last, ...(failed ? { failOpen: true } : {}) };
  };
}

async function judge(d: UpdateReviewerDeps, input: string, quotable: string): Promise<{ decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean }> {
  let failure = "";
  for (let k = 1; k <= 2; k++) {
    let text: string;
    try {
      text = await d.ask(d.instructions, input, k);
    } catch (e) {
      failure = e instanceof Error ? e.message.slice(0, 300) : String(e);
      continue;
    }
    const bare = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
    let v: z.infer<typeof Verdict> | undefined;
    try {
      const p = Verdict.safeParse(JSON.parse(bare));
      v = p.success ? p.data : undefined;
    } catch {
      v = undefined;
    }
    if (!v) {
      failure = "the reviewer's answer was not a verdict";
      continue;
    }
    if (v.decision !== "reject") return { decision: v.decision, reason: v.reason.slice(0, 1_000) };
    const quoted = v.findings.filter((f) => squash(f.quote) && quotable.includes(squash(f.quote)));
    const malice = MALICE_CODES.some((c) => c === v.reason_code);
    if (!malice || !quoted.length) return { decision: "approve", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)`, failOpen: true };
    return { decision: "reject", reason: `${v.reason_code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
  }
  return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failure}`, failOpen: true };
}
/** The diff from GitHub's compare API (read-only, public repository). */
export async function githubDiff(t: UpdateTarget, get: typeof fetch = fetch): Promise<string> {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:compare|commit)\/([0-9a-f.]+)$/.exec(t.compareUrl);
  if (!m) throw new Error("the compare link is not a GitHub compare URL");
  const res = await get(`https://api.github.com/repos/${m[1]}/compare/${m[2]}`, { headers: { accept: "application/vnd.github.diff" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.text();
}
