// Ship's effects with its own token: the report comment (code host `comment` op, grant `codehost.comment`), code review's fork review and gating review (POST /reviews) and its verdict (GET /v1/verdict).
import type { KernelClient } from "@aidenhq/sdk/kernel-client";
import { marker } from "./report.ts";
import type { Verdict } from "./safe.ts";

export function shipEffects(kernel: Pick<KernelClient, "call">, o: { codeReview: string; key: () => string; fetchFn?: typeof fetch }) {
  const fetchFn = o.fetchFn ?? fetch;
  return {
    async comment(repo: string, number: number, body: string, seq: number): Promise<number> {
      // A new comment per status: no id is sent and `once` makes a marker hit an answer, never an edit. The sequence marker lets the code host find the comment a lost answer already made, so a retry never makes a second.
      const r = await kernel.call("POST", "/v1/codehost/comment", { repo, number, body, marker: marker(seq), once: true });
      return Number(r.id);
    },
    async verdict(repo: string, number: number, head: string, live: { base?: string; association?: string } = {}): Promise<Verdict> {
      // The caller's live base branch and author association go along: a risk tier computed from other ones answers pending.
      const q = new URLSearchParams({ repo: repo.toLowerCase(), pr: String(number), head, ...(live.base ? { base: live.base } : {}), ...(live.association ? { association: live.association } : {}) });
      const r = await fetchFn(`${o.codeReview.replace(/\/+$/, "")}/v1/verdict?${q}`, { headers: { authorization: `Bearer ${o.key()}` }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`code review answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return r.json() as Promise<Verdict>;
    },
    /** A gating review of the PR's head (a writer's `aiden review`): a model fix the last review doesn't carry to. */
    async askFresh(url: string, head: string): Promise<void> {
      const r = await fetchFn(`${o.codeReview.replace(/\/+$/, "")}/reviews`, { method: "POST", headers: { authorization: `Bearer ${o.key()}`, "content-type": "application/json" }, body: JSON.stringify({ pr_url: url, fresh: true, head }), signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`code review answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    },
    async askReview(url: string, task: string): Promise<void> {
      const r = await fetchFn(`${o.codeReview.replace(/\/+$/, "")}/reviews`, { method: "POST", headers: { authorization: `Bearer ${o.key()}`, "content-type": "application/json" }, body: JSON.stringify({ pr_url: url, task }), signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`code review answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    },
  };
}
