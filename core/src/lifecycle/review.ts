// The AI review of an update (plan p7, Trust): before the kernel asks the updater for any update it files the change from the
// running kernel to the candidate and the manifest with the installed reviewer. A benign official update is approved with no
// card and no notice; only a malice verdict refuses it, and the owner is told once. [R:core.destructive-only-review]
export type UpdateTarget = {
  release: string;
  /** sha256 of the published manifest asset: the updater's `/update` binds its run to this value. */
  manifestSha256: string;
  compareUrl: string;
  running: { release: string; kernel: string };
  kernel: string;
  /** The verified manifest: an image digest, an updater binary or a foreign service can change with no kernel diff. */
  manifest?: Record<string, unknown>;
};
export type UpdateReviewer = (input: UpdateTarget) => Promise<{ decision: "approve" | "escalate" | "reject"; reason: string }>;
export type OwnerNotice = { once(id: string, text: string): Promise<void> };
/** Refusals kept by manifest digest, durably: a rejected release is never installed by a restart or a later approval. */
export type Refusals = { has(manifestSha256: string): Promise<boolean>; add(t: Pick<UpdateTarget, "release" | "manifestSha256">, reason: string): Promise<void> };
/** The id of the owner notice for a refused update: one per release and manifest. */
const refusalId = (t: Pick<UpdateTarget, "release" | "manifestSha256">) => `update-review:${t.release}:${t.manifestSha256}`;

export async function reviewUpdate(review: UpdateReviewer, owner: OwnerNotice, target: UpdateTarget, refusals?: Refusals): Promise<"approved" | { refused: string }> {
  const v = await review(target);
  // The reviewer's `reject` is a malice verdict (malicious, secret exfiltration, prompt injection); an escalation is not
  // about intent and a failed reviewer fails open, so neither stops an update.
  if (v.decision !== "reject") return "approved";
  const text = `${target.release} was refused: the reviewer found it malicious (${v.reason}). It was not installed.`;
  await refusals?.add(target, v.reason);
  await owner.once(refusalId(target), text);
  return { refused: v.reason };
}
