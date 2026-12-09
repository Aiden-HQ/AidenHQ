// The Tasks filter chips (src/task-filters.ts): chips AND, the values in one chip OR; an agent matches what it holds or filed.
import { describe, expect, it } from "bun:test";
import type { Assignee, Card } from "../src/kernel-tasks";
import { chipCount, labelName, matches, withChip } from "../src/task-filters";
import { groupTries } from "../src/Decisions";
import { suggestFor } from "../src/AssignPicker";
import type { DecisionRow } from "../src/kernel-ops";

const people: Assignee[] = [{ key: "me", kind: "me", name: "Alex" }, { key: "a1", kind: "agent", name: "Aiden" }, { key: "a2", kind: "agent", name: "Rae", role: "Reviews pull requests and writes release notes" }];
const card = (o: Partial<Card> = {}): Card => ({ id: "t", identifier: "T-1", title: "Task", status: "open", priority: "medium", labels: [], assignee: "me", assigneeName: "Alex", filedBy: null, unread: false, createdAt: "2026-12-01T00:00:00Z", activityAt: new Date().toISOString(), projectId: null, parent: null, ...o });

describe("task filters", () => {
  it("ANDs chips and ORs the values inside one", () => {
    const c = card({ labels: [{ name: "email", color: "gray" }], priority: "high", assignee: "a1" });
    expect(matches(c, { agent: ["a1", "a2"], priority: ["high"] }, people)).toBe(true);
    expect(matches(c, { agent: ["a2"] }, people)).toBe(false);
    expect(matches(c, { agent: ["a1"], priority: ["low"] }, people)).toBe(false);
    expect(matches(c, { label: ["slack", "email"] }, people)).toBe(true);
  });
  it("an agent matches what it filed too, and none matches the unassigned", () => {
    expect(matches(card({ filedBy: "Rae" }), { agent: ["a2"] }, people)).toBe(true);
    expect(matches(card({ assignee: null }), { agent: ["none"] }, people)).toBe(true);
    expect(matches(card({ projectId: null }), { project: ["none"] }, people)).toBe(true);
  });
  it("Updated keeps what moved inside the window", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(matches(card({ activityAt: "2026-12-05T00:00:00Z" }), { updated: "7d" }, people, now)).toBe(true);
    expect(matches(card({ activityAt: "2026-11-20T00:00:00Z" }), { updated: "7d" }, people, now)).toBe(false);
  });
  it("Today is the board's calendar day, not the browser's", () => {
    const now = Date.parse("2026-12-10T01:00:00Z"); // 8 p.m. on Dec 9 in New York
    expect(matches(card({ activityAt: "2026-12-09T15:00:00Z" }), { updated: "today" }, people, now, "America/New_York")).toBe(true);
    expect(matches(card({ activityAt: "2026-12-09T15:00:00Z" }), { updated: "today" }, people, now, "UTC")).toBe(false);
  });
  it("a label named like an object property is just a label", () => {
    expect(labelName("constructor")).toBe("constructor");
    expect(labelName("email")).toBe("Email");
  });
  it("a state means something only on a card that has one", () => {
    expect(matches(card(), { state: ["working"] }, people)).toBe(false);
    expect(matches({ ...card(), lane: "working" } as Card, { state: ["working"] }, people)).toBe(true);
  });
  it("an emptied chip is removed, never kept as an empty list", () => {
    const f = withChip(withChip({}, "agent", ["a1"]), "priority", ["high"]);
    expect(chipCount(f)).toBe(2);
    expect(withChip(f, "agent", [])).toEqual({ priority: ["high"] });
    expect(chipCount(withChip({ updated: "today" }, "updated", []))).toBe(0);
  });
});

describe("assign suggestion", () => {
  it("names the agent whose routing description shares the most words with the title, or none", () => {
    const agents = people.filter((p) => p.kind === "agent");
    expect(suggestFor("Review the pull request for the release", agents)?.key).toBe("a2");
    expect(suggestFor("Buy milk", agents)).toBeUndefined();
  });
});

describe("Decisions tries", () => {
  const row = (id: string, digest: string | null): DecisionRow => ({ id, decision: digest ? { id: `d${id}`, state: "approved", digest, expiresAt: "2026-12-10T00:00:00Z", stale: false } : null, task: null, agent: null, connection: "slack", tool: "post", state: "delivered", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-09T00:00:00Z" });
  it("groups retries of the same request under the newest and leaves undecided writes alone", () => {
    const g = groupTries([row("3", "x"), row("2", "y"), row("1", "x"), row("0", null), row("9", null)]);
    expect(g.map((r) => r.map((x) => x.id))).toEqual([["3", "1"], ["2"], ["0"], ["9"]]);
  });
});

describe("schedule field", () => {
  it("lets a valid cron line through the English parser's 15-minute floor, and still refuses a bad one", async () => {
    const { readSchedule } = await import("../src/ScheduleField");
    expect(readSchedule("*/5 * * * *")).toMatchObject({ ok: true, cron: "*/5 * * * *" });
    expect(readSchedule("every 5 minutes").ok).toBe(false);
    expect(readSchedule("99 * * * *").ok).toBe(false);
  });
});
