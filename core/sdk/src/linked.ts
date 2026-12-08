import { z } from "zod";

// What a module says of the items a task links to (`linked:state`, asked of every module that declares `provides: [linked_state]`).
// The kernel sends each task's links as it found them in the task's own words; the module answers for the ones it recognises,
// as facts about the item. Judging what the facts mean for the task stays with the kernel (and the agent).
/** The longest address a module is asked about: a longer one (a signed document link) is not sent. */
export const LINK_MAX = 500;
export const LinkedTask = z.strictObject({ task: z.number().int().positive(), links: z.array(z.string().min(1).max(LINK_MAX)).min(1).max(12) });
export type LinkedTask = z.infer<typeof LinkedTask>;
export const LinkedInput = z.strictObject({ tasks: z.array(LinkedTask).min(1).max(20) });
export type LinkedInput = z.infer<typeof LinkedInput>;

/** A review the connected account itself submitted on the item: `state` as the vendor names it, lowercase (approved, changes_requested, commented, dismissed). */
const LinkedReview = z.strictObject({ state: z.string().min(1).max(40), at: z.iso.datetime({ offset: true }) });
/**
 * One item: `state` open, merged or closed (closed without merging); `merged_at` and `closed_at` when they happened; `reviews`
 * the account's own submitted reviews, the latest of each state, newest first.
 */
export const LinkedFact = z.strictObject({
  url: z.string().min(1).max(500),
  state: z.enum(["open", "merged", "closed"]),
  merged_at: z.iso.datetime({ offset: true }).optional(),
  closed_at: z.iso.datetime({ offset: true }).optional(),
  reviews: z.array(LinkedReview).max(8).optional(),
});
export type LinkedFact = z.infer<typeof LinkedFact>;
/**
 * `unread`: links the module recognised but could not read (gone, no access); `skipped`: links it did not get to before its deadline.
 * A skipped link is not a finding: the kernel asks again on the task's next check.
 */
export const LinkedAnswer = z.strictObject({
  tasks: z.array(z.strictObject({ task: z.number().int().positive(), items: z.array(LinkedFact).max(12), unread: z.array(z.string().max(500)).max(12).optional(), skipped: z.array(z.string().max(500)).max(12).optional() })).max(20),
});
export type LinkedAnswer = z.infer<typeof LinkedAnswer>;
