// The Library's install (library.ts): two clicks, or a retry after a timeout, file one change; once its apply lands the
// installed module's routines are resumed exactly once (quiet start and a third-party tier create them paused), and the install
// reads active only when Paperclip has them active.
import { describe, expect, it } from "bun:test";
import { createLibrary } from "../src/library.js";
import { Store } from "../src/store.js";

const DIGEST = "d".repeat(64);
function setup() {
  const store = new Store(":memory:");
  let filings = 0, outcome: "applied" | null = null;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const routines: Record<string, { id: string; status: string; triggers: never[] }> = { "r-1": { id: "r-1", status: "paused", triggers: [] }, "r-other": { id: "r-other", status: "paused", triggers: [] } };
  const patched: string[] = [];
  const lib = createLibrary({
    store,
    records: { list: async () => (outcome ? [{ action: "apply", state: "approved", outcome, tier: 2, outcomeText: null, id: "k-1" }] : [{ action: "apply", state: "pending", outcome: null, tier: 2, outcomeText: null, id: "k-1" }]) as never },
    file: async () => (filings++, await gate, { identifier: "WOR-9", task: "t-9", record: "k-1", tier: 2, state: "pending" }),
    catalog: () => [{ name: "pr-digest", marketplace: "library", enabled: outcome === "applied", routines: ["pr-digest"] }, { name: "other", enabled: true, routines: ["other"] }],
    routineKeys: () => ({ "r-1": "pr-digest", "r-other": "other" }),
    pc: { routine: async (id: string) => routines[id]!, request: (async (_m: string, path: string, body: { status?: string }) => { patched.push(path); const id = path.split("/").pop()!; if (body?.status && routines[id]) routines[id]!.status = body.status; }) as never },
    log: { info: () => {}, warn: () => {} },
  });
  return { lib, store, routines, patched, filings: () => filings, release, applied: () => (outcome = "applied") };
}

describe("library install", () => {
  it("two concurrent installs file one change; a retry returns the same change", async () => {
    const t = setup();
    const a = t.lib.install("pr-digest@library", DIGEST);
    const b = t.lib.install("pr-digest@library", DIGEST);
    t.release();
    const [x, y] = await Promise.all([a, b]);
    expect(t.filings()).toBe(1);
    expect(y.change.record).toBe(x.change.record);
    expect((await t.lib.install("pr-digest@library", DIGEST)).change.identifier).toBe("WOR-9");
    expect(t.filings()).toBe(1);
    expect((await t.lib.states())["pr-digest@library"]).toEqual({ state: "review", identifier: "WOR-9" });
  });

  it("once applied, exactly its routines are resumed (paused at create), once; then it reads active", async () => {
    const t = setup();
    t.release();
    await t.lib.install("pr-digest@library", DIGEST);
    await t.lib.reconcile();
    expect(t.routines["r-1"]!.status).toBe("paused"); // not applied yet
    t.applied();
    expect((await t.lib.states())["pr-digest@library"]!.state).toBe("applying");
    await t.lib.reconcile();
    expect([t.routines["r-1"]!.status, t.routines["r-other"]!.status]).toEqual(["active", "paused"]);
    expect((await t.lib.states())["pr-digest@library"]!.state).toBe("active");
    // The owner pauses it later: the install never resumes it again.
    t.routines["r-1"]!.status = "paused";
    await t.lib.reconcile();
    expect(t.routines["r-1"]!.status).toBe("paused");
  });
});
