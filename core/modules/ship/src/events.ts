import { z } from "@aidenhq/core-sdk";

// A change-feed event as Ship's subscriber is handed it: `{ resource: owner/name, author?, text?, data? }` under the
// kernel's envelope (position, kind). `author_kind` is the feed's own word for the writer: `owner` is a member of the
// repo, `fleet` the agents' own account, `bot` an automation.
const Data = z
  .object({
    number: z.number().int().optional(),
    head: z.string().optional(),
    draft: z.boolean().optional(),
    fork: z.boolean().optional(),
    author_kind: z.string().optional(),
    label: z.string().optional(),
    actor: z.string().optional(),
    pr: z.boolean().optional(),
    prs: z.array(z.number().int()).optional(),
    merged: z.boolean().optional(),
  })
  .loose();
const Body = z.object({ resource: z.string(), author: z.string().optional(), text: z.string().optional(), data: Data.optional() }).loose();
const Delivered = z.object({ position: z.string(), kind: z.string(), body: Body });

export type Pr = { repo: string; number: number };
export type Ev = { position: string; kind: string; repo: string; author: string; text: string; data: z.infer<typeof Data> };

export function parseEvent(v: unknown): Ev | undefined {
  const d = Delivered.safeParse(v);
  if (!d.success) return undefined;
  const { position, kind, body } = d.data;
  return { position, kind, repo: body.resource, author: body.author ?? "", text: body.text ?? "", data: body.data ?? {} };
}

/** The PRs an event is about: its own number, or the PRs at a head (checks and statuses). Pushes and resyncs name none. */
export function prsOf(e: Ev): number[] {
  if (e.kind === "check_run.completed" || e.kind === "status") return e.data.prs ?? [];
  if (e.kind === "push" || e.kind === "github.resync") return [];
  if (e.kind === "issue_comment.created" && e.data.pr !== true) return [];
  return e.data.number === undefined ? [] : [e.data.number];
}
