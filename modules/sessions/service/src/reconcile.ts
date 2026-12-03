// What a watch learns from the live state instead of the event: on arm, at service start and when the log reports a gap
// (events older than its 3-day retention, or from before a repo's first feed pass). A watch whose PR already closed fires at once,
// whichever way it closed: the notice says what happened, and a merged:true watch on a PR closed unmerged still ends rather than
// sitting armed until its task ends.
import { KernelError, type KernelClient } from "@aidenhq/sdk/kernel-client";
import type { Watch, Watches } from "./watches.ts";

export type Kernel = Pick<KernelClient, "call" | "read">;

// One id per watch, so the event, the live check, a resent event and a restart all post one notice.
export const noticeId = (w: Watch) => `watch-${w.id}`;

export const noticeText = (w: Watch, o: { url?: string; merged: boolean; sha?: string | null }) =>
  `${w.note}\n\n${o.url ? `${o.url}: ` : ""}${w.resource}#${w.match.number} ${o.merged ? `merged${o.sha ? ` at ${o.sha}` : ""}` : "closed without merging"}`;

const sending = new Map<string, Promise<void>>();
// Once at a time per watch (arm and the retry pass share one delivery). A task the kernel reports closed or gone has nobody to wake: its watches are cancelled.
export function send(kernel: Kernel, watches: Watches, w: Watch): Promise<void> {
  const running = sending.get(w.id);
  if (running) return running;
  const p = deliver(kernel, watches, w).finally(() => sending.delete(w.id));
  sending.set(w.id, p);
  return p;
}
async function deliver(kernel: Kernel, watches: Watches, w: Watch): Promise<void> {
  const r = await kernel.call("POST", "/v1/wakes", { task: w.task, text: w.notice, id: noticeId(w) }).catch((e) => { if (e instanceof KernelError && e.status === 404) return { closed: true }; throw e; });
  if (r?.closed) watches.cancelTask(w.task);
  watches.sent(w.id);
}

// The watch is taken first (one path wins; a cancelled watch is never fired). A notice that could not be filed stays `unsent` and is filed again; the kernel dedupes by the watch's id.
export async function fire(kernel: Kernel, watches: Watches, w: Watch, by: string, text: string): Promise<void> {
  if (!watches.claim(w.id, by, text)) return;
  await send(kernel, watches, watches.get(w.id)!);
}

// Undefined when the PR is gone.
export async function readPr(kernel: Kernel, repo: string, number: number) {
  const answer = await kernel.call("POST", "/v1/codehost/read", { repo, kind: "pr", number });
  // The code host says whether the change feed reads the repo (ops.ts feedWatched): no event would ever arrive for one it doesn't.
  if (answer?.repository?.feedWatched !== true) throw new KernelError(403, `${repo} isn't on the GitHub feed`);
  const pr = answer.repository.pullRequest;
  if (!pr) return undefined;
  return { closed: pr.state !== "OPEN", merged: Boolean(pr.mergedAt), url: typeof pr.url === "string" ? pr.url : undefined, sha: typeof pr.mergeCommit?.oid === "string" ? pr.mergeCommit.oid : null };
}

export async function reconcile(kernel: Kernel, watches: Watches, w: Watch): Promise<"fired" | "armed"> {
  const pr = await readPr(kernel, w.resource, w.match.number);
  if (!pr) throw new Error(`${w.resource}#${w.match.number} isn't a pull request the code host can read`);
  if (!pr.closed) return "armed";
  // A `merged: false` watch follows only a close without merging: the PR merging is not the event it asked for.
  if (w.match.merged === false && pr.merged) return "armed";
  await fire(kernel, watches, w, "live", noticeText(w, pr));
  return watches.get(w.id)?.state === "fired" ? "fired" : "armed";
}
