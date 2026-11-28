// The Scheduled page's last results and Aiden's recipe suggestions (src/library.ts): a failed run names the connection to repair
// from the recipe's needs; a quiet run reads as "nothing needed your attention"; a recipe is offered once, ever.
import { describe, expect, it } from "bun:test";
import { fitting, lastOf, suggest, type LibraryNeed, type LibraryRow } from "../src/library.js";
import { Store } from "../src/store.js";
import type { AgentJob } from "../src/timeline.js";

const job = (o: Partial<AgentJob>): AgentJob => ({ id: "j1", task: "t1", state: "done", started_at: "2026-11-28T08:30:05Z", ended_at: "2026-11-28T08:31:00Z", steps: 3, routine: "inbox-zero", ...o });
const need = (module: string, connected: boolean, optional = false): LibraryNeed => ({ module, optional, connected });

describe("Scheduled: last result", () => {
  it("a run that failed with Google no longer connected offers Reconnect Google, whatever the error says", () => {
    const last = lastOf({ triggeredAt: "2026-11-28T08:30:00Z", jobs: [job({ state: "failed", error: "invalid_grant: token has been expired or revoked" })], needs: [{ ...need("google", false), title: "Google" }, need("slack", true, true)] });
    expect(last).toMatchObject({ ok: false, summary: "invalid_grant: token has been expired or revoked", fix: { label: "Reconnect Google", href: "#/setup/google?return=scheduled" } });
  });
  it("a failure with every need connected offers no repair, only what happened", () => {
    const last = lastOf({ triggeredAt: "2026-11-28T08:30:00Z", jobs: [job({ state: "timeout", error: null })], needs: [need("github", true)] });
    expect(last).toMatchObject({ ok: false, summary: "The run failed." });
    expect(last?.fix).toBeUndefined();
  });
  it("a trigger with no job listed has no result yet; only a run marked quiet is the all clear", () => {
    const last = lastOf({ triggeredAt: "2026-11-29T08:30:00Z", jobs: [job({})], needs: [need("github", true)] });
    expect(last).toEqual({ at: "2026-11-29T08:30:00Z", ok: null, summary: "No result yet" });
    // A run the kernel marks quiet (it closed its task and sent nothing), known to have ended: the all clear.
    expect(lastOf({ triggeredAt: "2026-11-28T08:30:00Z", jobs: [job({ quiet: true })], needs: [] })).toMatchObject({ ok: true, summary: "Nothing needed your attention" });
  });
  it("a finished run that sent its message is a success, a live one is running, and a routine never triggered has no result", () => {
    expect(lastOf({ triggeredAt: "2026-11-28T08:30:00Z", jobs: [job({})], needs: [] })).toMatchObject({ ok: true, summary: "Sent you its message" });
    expect(lastOf({ triggeredAt: "2026-11-28T08:30:00Z", jobs: [job({ state: "running", ended_at: null })], needs: [] })).toMatchObject({ ok: null, summary: "Running now" });
    expect(lastOf({ triggeredAt: null, jobs: [], needs: [] })).toBeNull();
  });
});

const recipe = (name: string, needs: LibraryNeed[], o: Partial<LibraryRow> = {}): LibraryRow => ({ name, id: name, kind: "recipe", description: `${name} description`, tier: "official", installed: false, needs, sample: `${name} sample`, ...o });
const rows = (): LibraryRow[] => [
  recipe("pr-digest", [{ ...need("github", true), title: "GitHub" }]),
  recipe("stale-pr-nudge", [need("github", true)]),
  recipe("standup-draft", [need("github", true), need("google", false, true)]),
  recipe("inbox-zero", [need("google", false)]),
  recipe("overdue-tasks", []),
  recipe("competitor-watch", [need("github", true)], { tier: "community" }),
  recipe("weekly-review", [need("github", true)], { installed: true }),
];

function harness() {
  const store = new Store(":memory:");
  const sent: string[] = [];
  const deps = { rows: async () => rows(), claim: (k: string) => store.claimMeta(k, new Date().toISOString()), send: (t: string) => void sent.push(t), link: (id: string) => `https://board.example/#/fleet/library?entry=${id}` };
  return { sent, deps };
}

describe("Aiden's recipe suggestions", () => {
  it("only checked, not-yet-installed recipes whose needs are connected fit", () => {
    expect(fitting(rows(), "github").map((r) => r.name)).toEqual(["pr-digest", "stale-pr-nudge", "standup-draft"]);
    expect(fitting(rows(), "google")).toEqual([]);
  });
  it("connecting GitHub with three fitting recipes posts one message with three install links", async () => {
    const { sent, deps } = harness();
    expect(await suggest(deps, "github")).toEqual(["pr-digest", "stale-pr-nudge", "standup-draft"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.match(/\[Install\]\(https:\/\/board\.example\/#\/fleet\/library\?entry=[a-z-]+\)/g)).toHaveLength(3);
    expect(sent[0]).toContain("GitHub is connected.");
    // The sample is labelled an example and carries no bold; the link names the entry by its id.
    expect(sent[0]).toContain('pr-digest description. Example: "pr-digest sample" [Install]');
    expect(sent[0]).not.toContain("**pr-digest sample");
  });
  it("reconnecting posts nothing, and a restart's catch-up posts nothing for what was already offered", async () => {
    const { sent, deps } = harness();
    await suggest(deps, "github");
    await suggest(deps, "github");
    await suggest(deps);
    expect(sent).toHaveLength(1);
  });
  it("a restart finds a completion the board missed while it was down, and says it once", async () => {
    const { sent, deps } = harness();
    expect(await suggest(deps)).toHaveLength(3);
    expect(await suggest(deps)).toEqual([]);
    expect(sent).toHaveLength(1);
  });
  it("more than three fitting lists three and never offers the rest later", async () => {
    const { sent, deps } = harness();
    const many = [...rows(), recipe("fifth", [need("github", true)])];
    expect(await suggest({ ...deps, rows: async () => many }, "github")).toHaveLength(3);
    expect(await suggest({ ...deps, rows: async () => many }, "github")).toEqual([]);
    expect(sent).toHaveLength(1);
  });
  it("posts nothing when nothing fits", async () => {
    const { sent, deps } = harness();
    expect(await suggest(deps, "google")).toEqual([]);
    expect(await suggest({ ...deps, rows: async () => [] }, "github")).toEqual([]);
    expect(sent).toEqual([]);
  });
});
