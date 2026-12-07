import { z } from "@aidenhq/core-sdk";

// A change-feed event as Ship's subscriber is handed it: `{ resource: owner/name, author?, text?, bot?, data? }` under the
// kernel's envelope (position, kind). `bot` is GitHub's own mark (a `[bot]` login). The feed's `author_kind` (agent, owner,
// outside) rests partly on a footer anyone can type, so Ship never trusts it: a fleet PR is known by the code host's task
// record (pr_state `task`) and a member by the collaborators read.
const Data = z
  .object({
    number: z.number().int().optional(),
    head: z.string().optional(),
    draft: z.boolean().optional(),
    fork: z.boolean().optional(),
    label: z.string().optional(),
    actor: z.string().optional(),
    pr: z.boolean().optional(),
    prs: z.array(z.number().int()).optional(),
    merged: z.boolean().optional(),
    // The code host's own `codehost.pr_changed`: merged, closed, retargeted, or opened (a PR the kernel opened for the owner's app code).
    change: z.string().optional(),
    // A resync's baseline: the PRs open when the feed first read the repo (none of them announced as opened).
    open: z.array(z.object({ number: z.number().int(), author: z.string(), draft: z.boolean() }).loose()).optional(),
  })
  .loose();
const Body = z.object({ resource: z.string(), author: z.string().optional(), text: z.string().optional(), bot: z.boolean().optional(), data: Data.optional() }).loose();
const Delivered = z.object({ position: z.string(), kind: z.string(), body: Body });

export type Pr = { repo: string; number: number };
export type Ev = { position: string; kind: string; repo: string; author: string; text: string; bot: boolean; data: z.infer<typeof Data> };

export function parseEvent(v: unknown): Ev | undefined {
  const d = Delivered.safeParse(v);
  if (!d.success) return undefined;
  const { position, kind, body } = d.data;
  const author = body.author ?? "";
  return { position, kind, repo: body.resource, author, text: body.text ?? "", bot: body.bot === true || /\[bot\]$/i.test(author), data: body.data ?? {} };
}

/** The PRs an event is about: its own number (the code host's own PR change too), or the PRs at a head (checks and statuses). Pushes and resyncs name none. */
export function prsOf(e: Ev): number[] {
  if (e.kind === "check_run.completed" || e.kind === "status") return e.data.prs ?? [];
  if (e.kind === "push" || e.kind === "github.resync") return [];
  if (e.kind === "issue_comment.created" && e.data.pr !== true) return [];
  return e.data.number === undefined ? [] : [e.data.number];
}
