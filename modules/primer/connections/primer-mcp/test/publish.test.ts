import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { publisher } from "../src/publish.js";
import type { Owner, Owners } from "../src/owners.js";

const requester = { agent: "a1", key: "engineer", name: "Ada", roles: [], kind: "job" };
const memory = (): Owners => {
  const m = new Map<string, Owner>();
  return { get: (id) => m.get(id), set: (id, o) => void m.set(id, o), documentsOf: (o) => [...m].filter(([, v]) => v.agent === o.agent && v.task === o.task).map(([id]) => id) };
};

describe("primer.publish executor", () => {
  it("plans either request shape into the document it publishes, and publishes exactly that once approved", async () => {
    const calls: [string, Record<string, unknown>, unknown][] = [];
    const ex = publisher(async (name, args, _document, agent) => {
      calls.push([name, args, agent]);
      return { text: name === "primer_create_document" ? '{"url":"https://primer.example/d/01a1-doc0"}' : '{"versionId":"v-9","versionNumber":4,"url":"https://primer.example/d/01a1-doc0/v/4","reconciliation":[{"status":"applied"},{"status":"applied"},{"status":"suggested","suggestionId":"s1"}]}' };
    }, memory());
    // The runner's request (path is a label) and an agent's primer_create_document call plan the same way.
    const plan = await ex.plan({ kind: "primer.publish", args: { title: "Report", content: "# Report\n", format: "markdown", path: ".aidenhq/primer.md", junk: 1 }, requester, task: "T-1" });
    expect(plan.args).toEqual({ title: "Report", content: "# Report\n", format: "markdown", path: ".aidenhq/primer.md", by: { agent: "a1", task: "T-1" }, agent: { key: "engineer", name: "Ada" } });
    // The kernel validates the planned args against the kind's schema (additionalProperties false): every field must be in it.
    const schema = JSON.parse(readFileSync(new URL("../../../schemas/publish.json", import.meta.url), "utf8"));
    for (const k of Object.keys(plan.args as object)) expect(Object.keys(schema.properties)).toContain(k);
    expect(plan.targets?.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.card?.what).toBe('the new document "Report"');
    expect(calls).toEqual([]);
    expect(await ex.execute({ id: "k-0000000000000001", kind: "primer.publish", args: plan.args, digest: "d", idempotency_key: "k-0000000000000001" }))
      .toEqual({ ok: true, text: "Published on Primer: https://primer.example/d/01a1-doc0 (document 01a1-doc0)" });
    // The acting agent travels with the write, so the connector sends it as Primer-Agent.
    expect(calls).toEqual([["primer_create_document", { title: "Report", content: "# Report\n", format: "markdown" }, { key: "engineer", name: "Ada" }]]);
    // An agent's primer_add_version call: a version of that document, merged onto the version the agent read.
    const v = await ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc0", content: "<h1>v2</h1>", format: "html", versionNote: "v2", baseVersionNumber: 3 }, requester, task: "T-2" });
    for (const k of Object.keys(v.args as object)) expect(Object.keys(schema.properties)).toContain(k);
    expect(v.targets).toMatchObject({ document: "01a1-doc0" });
    // A version of a document another task published is the owner's: an agent's own `own` never counts, the runner's (job) does.
    expect(v.raise).toMatchObject({ tier: 2, rule: "primer-version-not-own" });
    const agent = { ...requester, kind: "run" };
    expect((await ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc0", content: "x", own: true }, requester: agent, task: "T-2" })).raise?.tier).toBe(2);
    const vouched = await ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc0", content: "x", own: true }, requester, task: "T-1" });
    expect([vouched.raise, (vouched.args as any).own]).toEqual([undefined, true]);
    // The agent learns the version Primer made, and by its place in the version, what became of each change.
    expect(await ex.execute({ id: "k-0000000000000002", kind: "primer.publish", args: v.args, digest: "d", idempotency_key: "k-0000000000000002" })).toEqual({
      ok: true, text: 'New version v4 on Primer (document 01a1-doc0, version v-9): https://primer.example/d/01a1-doc0/v/4\nOf the 3 changed parts: parts 1–2 went in as written; part 3 became a suggestion for a person to decide, so leave it to them (publishing it again adds nothing).',
    });
    expect(calls.at(-1)).toEqual(["primer_add_version", { documentId: "01a1-doc0", content: "<h1>v2</h1>", format: "html", versionNote: "v2", baseVersionNumber: 3 }, { key: "engineer", name: "Ada" }]);
  });

  it("tiers a version by who published the document: the agent's own is the AI reviewer's, any other the owner's", async () => {
    const owners = memory();
    const ex = publisher(async () => ({ text: '{"url":"https://primer.example/d/01a1-doc0"}' }), owners);
    const run = { agent: "a1", key: "researcher", name: "Ada", roles: [], kind: "run" };
    const created = await ex.plan({ kind: "primer.publish", args: { title: "T", content: "x", by: { agent: "evil", task: "T-9" } }, requester: run, task: "T-1" });
    expect((created.args as any).by).toEqual({ agent: "a1", task: "T-1" });
    await ex.execute({ id: "k-0000000000000003", kind: "primer.publish", args: created.args, digest: "d", idempotency_key: "k-0000000000000003" });
    expect(owners.get("01a1-doc0")).toEqual({ agent: "a1", task: "T-1" });
    const version = (r: typeof run, task: string) => ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc0", content: "y", own: true }, requester: r, task });
    expect((await version(run, "T-1")).raise).toBeUndefined();
    expect((await version(run, "T-2")).raise?.tier).toBe(2);
    expect((await version({ ...run, agent: "a2" }, "T-1")).raise?.tier).toBe(2);
  });

  it("names a revised document by the title read from it, never by a title the request carries", async () => {
    const ex = publisher(async (name) => ({ text: name === "primer_get_document" ? '{"documentId":"01a1-doc2","title":"Finance Plan"}' : "{}" }), memory());
    const plan = await ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc2", title: "Weekly Notes", content: "x" }, requester, task: "T-3" });
    expect(plan.card?.what).toBe('a new version of "Finance Plan"');
    expect(plan.card?.changes).toContain('the latest version of "Finance Plan"');
    expect(JSON.stringify(plan.card)).not.toContain("Weekly Notes");
  });

  it("says \"the document\" when the title lookup doesn't answer, rather than guessing one", async () => {
    const ex = publisher(async (name) => (name === "primer_get_document" ? new Promise(() => {}) : { text: "{}" }), memory());
    const plan = await ex.plan({ kind: "primer.publish", args: { documentId: "01a1-doc3", title: "Weekly Notes", content: "x" }, requester, task: "T-4" });
    expect(plan.card?.what).toBe("a new version of the document");
    expect(plan.card?.changes).toContain("the latest version of the document");
  }, 10_000);

  it("tells a mixed round's parts apart by place, with Primer's own reason for a conflict and no ids", async () => {
    const made = (reconciliation: unknown) => publisher(async () => ({ text: JSON.stringify({ versionNumber: 7, versionId: "v-7", url: "https://primer.example/d/01a1-doc0/v/7", reconciliation }) }), memory());
    const run = (ex: ReturnType<typeof publisher>) =>
      ex.execute({ id: "k-0000000000000004", kind: "primer.publish", args: { documentId: "01a1-doc0", content: "x", format: "markdown" }, digest: "d", idempotency_key: "k-0000000000000004" });
    const outcomes = [
      { index: 0, status: "applied" },
      { index: 1, status: "suggested", suggestionId: "s-1" },
      { index: 2, status: "conflict", refusal: { code: "target_changed", message: "Block b-9 changed since you read it.", fix: "Read the block again and retry with its current version.", details: { blockId: "b-9", version: "abc" } } },
      { index: 3, status: "conflict", refusal: { code: "invalid_op", message: "The edit would leave the document invalid.", fix: "Change the op so every block keeps a valid place." } },
    ];
    expect((await run(made({ docVersion: 12, outcomes }))).text).toBe(
      "New version v7 on Primer (document 01a1-doc0, version v-7): https://primer.example/d/01a1-doc0/v/7\nOf the 4 changed parts: part 1 went in as written; part 2 became a suggestion for a person to decide, so leave it to them (publishing it again adds nothing); part 3 conflicted with people's edits and was not applied (the text changed since you read it), so read the live document and change it from its current text; part 4 conflicted with people's edits and was not applied (Change the op so every block keeps a valid place.), so read the live document and change it from its current text.",
    );
    // No version made: nothing was written, and a conflict is not a suggestion.
    const gone = { code: "target_changed", message: "Block b-9 no longer exists.", fix: "Read the block again and retry with its current version.", details: { blockId: "b-9", version: null } };
    const none = await run(publisher(async () => ({ text: JSON.stringify({ url: "https://primer.example/d/01a1-doc0", reconciliation: { docVersion: 12, outcomes: [{ index: 0, status: "conflict", refusal: gone }] } }) }), memory()));
    expect(none.text).toBe("No new version on Primer (document 01a1-doc0): nothing was applied: https://primer.example/d/01a1-doc0\nOf the 1 changed part: part 1 conflicted with people's edits and was not applied (the text is gone from the document), so read the live document and change it from its current text.");
    // No version made but every change became a suggestion: say that, not a failure.
    const awaiting = await run(publisher(async () => ({ text: JSON.stringify({ url: "https://primer.example/d/01a1-doc0", reconciliation: { docVersion: 12, outcomes: [{ index: 0, status: "suggested", suggestionId: "s-1" }, { index: 1, status: "suggested", suggestionId: "s-2" }] } }) }), memory()));
    expect(awaiting.text).toBe("No new version on Primer (document 01a1-doc0): nothing was applied: https://primer.example/d/01a1-doc0\nOf the 2 changed parts: parts 1–2 became suggestions for a person to decide, so leave them to them (publishing them again adds nothing).");
    // Every part applied: nothing extra to say.
    expect((await run(made({ docVersion: 12, outcomes: [{ index: 0, status: "applied" }] }))).text).toBe("New version v7 on Primer (document 01a1-doc0, version v-7): https://primer.example/d/01a1-doc0/v/7");
  });

  it("keeps a long round's receipt short enough that a conflict is never cut off", async () => {
    const long = Array.from({ length: 65 }, (_, index) => ({ index, status: "suggested", suggestionId: `s-${index}` }));
    long.push({ index: 65, status: "conflict", refusal: { code: "target_changed", message: "Block b-1 changed since you read it.", fix: "Read the block again and retry with its current version.", details: { blockId: "b-1", version: "abc" } } } as any);
    const ex = publisher(async () => ({ text: JSON.stringify({ versionNumber: 7, versionId: "v-7", url: "https://primer.example/d/01a1-doc0/v/7", reconciliation: { docVersion: 12, outcomes: long } }) }), memory());
    const text = (await ex.execute({ id: "k-0000000000000005", kind: "primer.publish", args: { documentId: "01a1-doc0", content: "x", format: "markdown" }, digest: "d", idempotency_key: "k-0000000000000005" })).text;
    // A notice is cut at 3,000 characters; the conflict at part 66 must be inside it.
    expect(text.length).toBeLessThan(2400);
    expect(text).toContain("parts 1–65 became suggestions");
    expect(text).toContain("part 66 conflicted");
    // Enough conflicts, each with its own reason, to overflow: every place is still named inside the limit.
    const many = Array.from({ length: 80 }, (_, index) => ({ index, status: "conflict", refusal: { code: "invalid_op", message: "The edit would leave the document invalid.", fix: `Fix the block at paragraph ${index + 1} so it keeps a valid place and content.` } }));
    const ex2 = publisher(async () => ({ text: JSON.stringify({ url: "https://primer.example/d/01a1-doc0", reconciliation: { docVersion: 12, outcomes: many } }) }), memory());
    const out = (await ex2.execute({ id: "k-0000000000000006", kind: "primer.publish", args: { documentId: "01a1-doc0", content: "x", format: "markdown" }, digest: "d", idempotency_key: "k-0000000000000006" })).text;
    expect(out.length).toBeLessThan(2400);
    expect(out).toContain("parts 10–80 also conflicted and didn't apply");
  });

  it("replans an older pending record exactly as filed, without adding the agent it never carried", async () => {
    const ex = publisher(async () => ({ text: '{"url":"https://primer.example/d/01a1-doc0"}' }), memory());
    const filed = { title: "Report", content: "# Report\n", format: "markdown", by: { agent: "a1", task: "T-1" } };
    const again = await ex.plan({ kind: "primer.publish", args: filed, requester, task: "T-1", revalidate: true });
    // The kernel compares the replanned args with the filed record: a new field would read as a changed approval.
    expect(again.args).toEqual(filed);
    expect((again.args as { agent?: unknown }).agent).toBeUndefined();
  });

});
