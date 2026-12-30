// The AI review of an update (plan p7, Trust): before the kernel asks the updater for any update it files the change from the
// running kernel to the candidate and the manifest with the installed reviewer. A benign official update is approved with no
// card and no notice; only a malice verdict refuses it, as one incident for the fleet. [R:core.destructive-only-review]
import type { Tx } from "../store/index.ts";

export type UpdateTarget = {
  release: string;
  /** sha256 of the published manifest asset: the updater's `/update` binds its run to this value. */
  manifestSha256: string;
  compareUrl: string;
  running: { release: string; kernel: string };
  kernel: string;
  /** The verified manifest: an image digest, an updater binary or a foreign service can change with no kernel diff. */
  manifest?: Record<string, unknown>;
  /** The owner asked for this update (Retry or Update now): the reviewer reads it as their own request and refuses only for malice. */
  ownerRequested?: boolean;
};
export type UpdateReviewer = (input: UpdateTarget) => Promise<{ decision: "approve" | "escalate" | "reject"; reason: string; /** The reviewer could not judge (a failed call, an unreadable answer): it approves, but never clears a refusal. */ failOpen?: boolean }>;
/**
 * `subject`: what the notice is about (`connection:<name>`), so another page about it is not sent again. `under` makes the
 * check and the record one transaction on `lock`: `want` runs under that lock, and the notice is recorded only when it says yes.
 */
export type OwnerNotice = {
  once(id: string, text: string, kind?: "alert" | "info", subject?: string, under?: { lock: string; want?: (tx: Tx) => Promise<boolean> }): Promise<void>;
};
/** A refused update as the owner's Retry reads it back: the target the review judged, never "whatever is newest". */
export type RefusedUpdate = Pick<UpdateTarget, "release" | "manifestSha256" | "kernel" | "manifest"> & { reason: string; at: Date };
/** Refusals kept by manifest digest, durably: a rejected release is never installed by a restart or a later approval, until the owner retries it. */
export type Refusals = {
  has(manifestSha256: string): Promise<boolean>;
  /** Keeps the refusal and raises it for the fleet, in one transaction. */
  add(t: Pick<UpdateTarget, "release" | "manifestSha256" | "kernel" | "manifest" | "compareUrl">, reason: string): Promise<void>;
  /** The newest refusal, for the owner's Retry: the exact release and manifest the reviewer refused. */
  latest(): Promise<RefusedUpdate | undefined>;
  /** The refusal is settled: its retry was approved and started, so Settings no longer offers Retry for it. */
  clear?(manifestSha256: string): Promise<void>;
  /** `running` is healthy: the refused release's incident closes once the install runs it or a newer one. */
  passed?(running: string): Promise<void>;
};

export async function reviewUpdate(review: UpdateReviewer, target: UpdateTarget, refusals: Refusals): Promise<"approved" | { refused: string }> {
  const v = await review(target);
  // The reviewer's `reject` is a malice verdict (malicious, secret exfiltration, prompt injection); an escalation is not
  // about intent and a failed reviewer fails open, so neither stops an update. A retry of a refusal is the one exception:
  // a reviewer that could not read it again clears nothing, so the refusal stands until a real verdict approves it.
  if (v.decision === "reject") {
    await refusals.add(target, v.reason);
    return { refused: v.reason };
  }
  if (v.failOpen && target.ownerRequested) return { refused: `the reviewer could not read it again (${v.reason}); the refusal stands` };
  return "approved";
}
