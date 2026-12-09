import { describe, expect, it } from "bun:test";
import { replier } from "../src/reply.js";
import type { Owner, Owners } from "../src/owners.js";

const memory = (initial: [string, Owner][] = []): Owners => {
  const m = new Map<string, Owner>(initial);
  return { get: (id) => m.get(id), set: (id, o) => void m.set(id, o), documentsOf: (o) => [...m].filter(([, v]) => v.agent === o.agent && v.task === o.task).map(([id]) => id) };
};
const requester = { agent: "a1", key: "engineer", name: "Ada", roles: [], kind: "run" };
const answer = (tool: string) =>
  tool === "primer_get_document"
    ? { text: '{"documentId":"01a1-doc0","title":"Finance Plan"}' }
    : { text: '{"comments":[{"thread_id":"th-1","comment_id":"c-1","body":"Please cut section 2"}]}' };

describe("primer.reply tiering", () => {
  it("finds a thread among a version's comments or a live document's own, and only on the agent's own document", async () => {
    const owners: Owners = { get: () => ({ agent: "a1", task: "T-1" }) as Owner, set: () => {}, documentsOf: () => [] };
    const plan = (a: unknown, thread: string, task = "T-1") =>
      replier(async () => ({ text: JSON.stringify(a) }), owners).plan({ kind: "primer.reply", args: { document_id: "d1", thread_id: thread, body: "ok" }, requester, task });
    const a = { comments: [{ thread_id: "t-version" }], live: { threadCount: 1, comments: [{ thread_id: "t-live" }] } };
    expect((await plan(a, "t-version")).raise).toBeUndefined();
    expect((await plan(a, "t-live")).raise).toBeUndefined();
    expect((await plan(a, "t-other")).raise).toMatchObject({ tier: 2, rule: "primer-reply-not-own" });
    expect((await plan(a, "t-live", "T-2")).raise?.tier).toBe(2);
  });
});

describe("primer.reply executor", () => {
  it("names the thread by its document's title and its first comment, never by ids", async () => {
    const ex = replier(async (name) => answer(name), memory());
    const plan = await ex.plan({ kind: "primer.reply", args: { document_id: "01a1-doc0", thread_id: "th-1" }, requester, task: "T-1" });
    expect(plan.card?.what).toBe('resolving a thread in "Finance Plan"');
    expect(plan.card?.changes).toBe("Marks the comment thread “Please cut section 2” resolved.");
    expect(JSON.stringify(plan.card)).not.toMatch(/th-1|01a1-doc0/);
    expect(plan.raise).toMatchObject({ tier: 2, rule: "primer-reply-not-own" });
  });

  it("keeps a Tier 1 reply on the agent's own document, and quotes the reply text", async () => {
    const ex = replier(async (name) => answer(name), memory([["01a1-doc0", { agent: "a1", task: "T-1" }]]));
    const plan = await ex.plan({ kind: "primer.reply", args: { document_id: "01a1-doc0", thread_id: "th-1", body: "Cutting section 2 now." }, requester, task: "T-1" });
    expect(plan.raise).toBeUndefined();
    expect(plan.card?.what).toBe('a reply on a thread in "Finance Plan"');
    expect(plan.card?.changes).toContain("“Cutting section 2 now.”");
    expect(plan.card?.changes).toContain("“Please cut section 2”");
  });

  it("never cards a named document's title for a thread that document doesn't show", async () => {
    const ex = replier(async () => ({ text: '{"title":"Finance Plan","comments":[{"thread_id":"other","body":"x"}]}' }), memory([["01a1-doc0", { agent: "a1", task: "T-1" }]]));
    const plan = await ex.plan({ kind: "primer.reply", args: { document_id: "01a1-doc0", thread_id: "th-1", body: "Done." }, requester, task: "T-1" });
    expect(plan.card?.what).toBe('a reply on a thread "Finance Plan" does not show');
    expect(plan.card?.changes).toContain("the thread is on another document this request doesn't name");
    // It reads as a change to Finance Plan, which it isn't; and it is the owner's to approve.
    expect(plan.raise?.tier).toBe(2);
  });

  it("stays the owner's when the thread isn't in the document, however the title reads", async () => {
    const ex = replier(async () => ({ text: '{"title":"Finance Plan","comments":[{"thread_id":"other"}]}' }), memory([["01a1-doc0", { agent: "a1", task: "T-1" }]]));
    expect((await ex.plan({ kind: "primer.reply", args: { document_id: "01a1-doc0", thread_id: "th-1" }, requester, task: "T-1" })).raise?.tier).toBe(2);
  });

  it("reuses the filing plan's name on the kernel's revalidation plan, and reads nothing there", async () => {
    let calls = 0;
    const ex = replier(async (name) => (calls++, answer(name)), memory([["01a1-doc1", { agent: "a1", task: "T-1" }]]));
    const args = { document_id: "01a1-doc1", thread_id: "th-1" };
    const filed = await ex.plan({ kind: "primer.reply", args, requester, task: "T-1" });
    expect(calls).toBe(2);
    expect(filed.raise).toBeUndefined();
    const again = await ex.plan({ kind: "primer.reply", args: filed.args, requester, task: "T-1", revalidate: true });
    expect(calls).toBe(2);
    expect(again.card).toEqual(filed.card);
    // The tier was decided at filing: revalidation keeps it rather than raising on a read it didn't make.
    expect(again.raise).toBeUndefined();
    expect(again.targets).toEqual(filed.targets);
    expect(again.args).toEqual(filed.args);
    // A record filed before Primer-Agent existed replans exactly as filed; adding an attribute would read as a
    // changed approval and the kernel would mark it stale.
    const legacyArgs = { document_id: "01a1-doc1", thread_id: "th-1" };
    const legacy = await ex.plan({ kind: "primer.reply", args: legacyArgs, requester, task: "T-1", revalidate: true });
    expect(legacy.args).toEqual(legacyArgs);
  });

  it("carries the requester as the acting agent on its lookup reads and its write", async () => {
    const seen: [string, unknown][] = [];
    const ex = replier(async (name, _args, _document, agent) => {
      seen.push([name, agent]);
      return answer(name);
    }, memory([["01a1-doc0", { agent: "a1", task: "T-1" }]]));
    const plan = await ex.plan({ kind: "primer.reply", args: { document_id: "01a1-doc0", thread_id: "th-1" }, requester, task: "T-1" });
    expect((plan.args as { agent?: unknown }).agent).toEqual({ key: "engineer", name: "Ada" });
    expect(seen.every(([, agent]) => (agent as { key?: string; name?: string }).key === "engineer" && (agent as { name?: string }).name === "Ada")).toBe(true);
    await ex.execute({ id: "k-0000000000000007", kind: "primer.reply", args: plan.args, digest: "d", idempotency_key: "k-0000000000000007" });
    expect(seen.at(-1)).toEqual(["primer_resolve_thread", { key: "engineer", name: "Ada" }]);
  });
});
