import { describe, expect, it } from "bun:test";
import { fleetSummary, scorecard, type Facts } from "../src/fleet-stats.js";
import type { Approval } from "../src/records.js";
import type { Issue } from "../src/paperclip.js";

const now = Date.parse("2026-11-24T12:00:00Z");
const at = new Date(now - 3_600_000).toISOString();
const issue = (n: number, status = "done"): Issue => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, identifier: `WOR-${n}`, title: `Task ${n}`, description: "",
  status, priority: "medium", assigneeUserId: null, assigneeAgentId: "agent-1", assigneeAdapterOverrides: null, createdAt: at, updatedAt: at, completedAt: status === "done" ? at : null,
});
const card = (n: number, identifier: string, outcome: Approval["outcome"], action = "apply"): Approval => ({
  id: `card-${n}`, issueId: `issue-${n}`, identifier, action, target: "acme/aidenhq-instance main", digest: "d", args: {}, sentence: "Apply", reads: "", changes: "", cost: "", details: "",
  requestedBy: "Kernel", requesterId: null, tier: 1, reason: "", reasonCode: null, review: null, reviewCode: null, state: outcome === "applied" ? "used" : "rejected",
  decidedBy: "reviewer:m", decidedAt: at, usedAt: at, outcome, outcomeText: outcome === "failed" ? "the card was rejected" : null, wait: null, createdAt: at, updatedAt: at,
  ownerReason: null, replaced: false, panel: false, reviewFirst: null, wakes: false, live: false,
});
const facts = (approvals: Approval[]): Facts => ({ closed: [issue(1), issue(2), issue(3)], approvals, cost: [], runs: [] });
const shipped = (f: Facts) => fleetSummary(f, { window: "24h", blocked: [], names: new Map(), now }).shipped.tasks.map((t) => t.identifier);

describe("fleet summary: shipped tasks come from the card data, not the closing comment", () => {
  it("leaves out a done task whose every apply card ended rejected or failed", () => {
    const got = shipped(facts([card(1, "WOR-1", "failed"), card(1, "WOR-1", "failed")]));
    expect(got).not.toContain("WOR-1");
    expect(got).toEqual(["WOR-2", "WOR-3"]);
  });
  it("counts a task whose later apply did land, and one with no apply card", () => {
    const got = shipped(facts([card(1, "WOR-1", "failed"), card(1, "WOR-1", "applied")]));
    expect(got).toContain("WOR-1");
  });
  it("leaves other actions and other tasks alone", () => {
    const got = shipped(facts([card(1, "WOR-1", "applied", "push"), card(2, "WOR-2", "failed", "push")]));
    expect(got).toEqual(["WOR-1", "WOR-2", "WOR-3"]);
  });
});

describe("fleet summary: spend is the ledger's own week", () => {
  const DAY = 864e5;
  const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
  // A ledger cell as gatherFacts makes it from the kernel's daily report: one agent (or none: a check job) on one UTC day.
  const cell = (agentId: string | null, day: string, costUsd: number) => ({ agentId, day, costUsd, rows: 1, priced: 1 });
  const week = Array.from({ length: 7 }, (_, k) => dayOf(Date.parse(dayOf(now)) - (k + 1) * DAY));

  it("avg7dUsd is seven days of the ledger divided by 7, check calls with no agent included", () => {
    // A day each of check-kind spend (agentId null) and agent spend, and one call outside the week that must not count.
    const cost = week.flatMap((d, k) => [cell(null, d, 10 + k), cell("agent-1", d, 5)]);
    const got = fleetSummary({ ...facts([]), cost: [...cost, cell("agent-1", dayOf(Date.parse(dayOf(now)) - 20 * DAY), 999)] }, { window: "7d", blocked: [], names: new Map([["agent-1", "Alice"]]), now });
    const ledgerWeek = cost.reduce((n, c) => n + c.costUsd, 0);
    expect(ledgerWeek).toBe(126);
    expect(got.spend.avg7dUsd).toBe(ledgerWeek / 7);
    // `top` is the same week's per-agent split: the checks have no agent, so only Alice appears.
    expect(got.spend.top).toEqual([{ agent: "Alice", usd: 35 }]);
  });

  it("yesterdayUsd is that day's ledger total, not the gateway's day counter", () => {
    const y = dayOf(Date.parse(dayOf(now)) - DAY);
    const got = fleetSummary({ ...facts([]), cost: [cell(null, y, 4), cell("agent-1", y, 2.5)] }, { window: "7d", blocked: [], names: new Map(), now });
    expect(got.spend.yesterdayUsd).toBe(6.5);
  });
});

describe("failure counts leave out a run the box killed before its first step", () => {
  const run = (id: string, status: string, startedAt: string, killedBeforeStart = false) => ({ id, status, agentId: "agent-1", issueId: "WOR-1", startedAt, finishedAt: startedAt, error: null, killedBeforeStart });
  it("the board's scorecard does not count a zero-step exit 137 kill, and still counts a 137 failure with steps", () => {
    const runs = [run("k-zero", "failed", at, true), run("k-steps", "failed", at), run("k-term", "failed", at), run("k-lost", "lost", at)];
    const got = scorecard({ ...facts([]), runs }, "agent-1", now);
    expect(got.runsFailed).toBe(3);
  });
  it("the board summary's failed.runs leaves the kill out, over its window too", () => {
    const runs = [run("k-zero", "failed", at, true), run("k-steps", "failed", at), run("k-lost", "lost", at)];
    expect(fleetSummary({ ...facts([]), runs }, { window: "24h", blocked: [], names: new Map(), now }).failed.runs).toBe(2);
  });
});

describe("fleet summary: a blocked task is its own list, never waiting on the owner", () => {
  it("lists an open blocked issue under summary.blocked and leaves summary.waiting.cards to owner cards", () => {
    // WOYW: an owner card whose exact text would previously have sat beside the blocked task.
    const ownerCard = card(9, "WOR-1", "applied", "merge");
    ownerCard.state = "pending"; ownerCard.tier = 2; ownerCard.outcome = null; ownerCard.decidedBy = null; ownerCard.decidedAt = null;
    const blocked = issue(42, "blocked");
    const got = fleetSummary({ ...facts([ownerCard]), closed: [] }, { window: "24h", blocked: [blocked], names: new Map(), now });
    expect(got.blocked).toEqual([{ identifier: "WOR-42", title: "Task 42", link: "#/t/WOR-42" }]);
    expect(got.waiting.cards.map((c) => c.task)).toEqual(["WOR-1"]);
    expect("blocked" in got.waiting).toBe(false);
  });
});

describe("the Agents page scorecard: a machinery kill is not a failed run", () => {
  // The kernel marks a sandbox SIGKILL or an OOM on the ended row (`why.machinery`); it keeps the failed state and exit but is no verdict.
  const run = (id: string, status: string, machinery: string | null = null) => ({ id, status, agentId: "agent-1", issueId: null, startedAt: new Date(now - 3_600_000).toISOString(), finishedAt: at, error: null, machinery, killedBeforeStart: false });
  it("counts three kills as no failed run, and a real failure beside them still counts", () => {
    const runs = ["r1", "r2", "r3"].map((id) => run(id, "failed", "sandbox-kill")).concat([run("r4", "failed"), run("r5", "timeout"), run("r6", "done")]);
    expect(scorecard({ closed: [], approvals: [], cost: [], runs }, "agent-1", now).runsFailed).toBe(2);
    expect(scorecard({ closed: [], approvals: [], cost: [], runs: runs.slice(0, 3) }, "agent-1", now).runsFailed).toBe(0);
  });
});
