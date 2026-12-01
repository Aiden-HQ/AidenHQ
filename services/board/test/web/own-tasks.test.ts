// Mine, Delegated and Home's Your day count with the same functions: a task assigned to an agent is never "mine", and the
// delegated groups follow the kernel's lanes.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { cardsOf, delegatedCount, delegatedOf, mineCount, mineOf, progressOf, upcomingGroups, waitingOf } from "../../web/src/own-tasks";
import { answer, board, mountApp, settle, unmountApp } from "./app-fixture";
import type { Card, WorkCard } from "../../web/src/types";

const c = (id: string, assignee: string | null, more: Partial<Card> = {}) => ({ id, assignee, labels: [], title: id, createdAt: new Date().toISOString(), ...more }) as Card;
const w = (id: string, lane: string, more: Partial<WorkCard> = {}) => ({ ...c(id, "agent"), state: { lane }, closedAt: null, ...more }) as unknown as WorkCard;
const fixture = { timezone: "UTC", rollsOn: "2030-01-02" };
afterEach(unmountApp);

describe("tasks lists", () => {
  it("counts only the owner's tasks, and groups Upcoming by day", () => {
    const items = { triage: [c("a", "me"), c("b", "agent")], today: [], tomorrow: [c("t", "me")], later: [c("l1", "me", { scheduled: { date: "2030-01-05", bucket: "later" } }), c("l2", "me")], backlog: [c("k", "me")] };
    const mine = mineOf(items);
    expect(mineCount(mine)).toBe(5);
    expect(upcomingGroups(mine, fixture).map((g) => [g.label.replace(/^.* · /, ""), g.cards.map((x) => x.id)])).toEqual([["Wed, Jan 2", ["t"]], ["Sat, Jan 5", ["l1"]], ["Coming up", ["l2"]]]);
  });

  it("shows a task picked for a date weeks out under its day in Upcoming, not in Later", () => {
    const far = c("far", "me", { scheduled: { date: "2030-03-01", bucket: "today" } });
    const mine = mineOf({ triage: [], today: [], tomorrow: [], later: [], backlog: [far, c("someday", "me")] });
    expect(upcomingGroups(mine, fixture).map((g) => g.cards.map((x) => x.id))).toEqual([["far"]]);
    expect(cardsOf(mine, "upcoming").map((x) => x.id)).toEqual(["far"]);
    expect(cardsOf(mine, "later").map((x) => x.id)).toEqual(["someday"]);
  });

  it("puts what needs the owner under Waiting on you and a blocked task under Blocked, and counts every open group", () => {
    const now = new Date().toISOString();
    const g = delegatedOf([w("1", "working"), w("2", "needs_you"), w("3", "blocked"), w("4", "waiting"), w("5", "done", { closedAt: now }), w("6", "done", { closedAt: "2020-01-01T00:00:00Z" }), { ...w("7", "working"), assignee: "me" }], );
    expect(Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.map((x) => x.id)]))).toEqual({ working: ["1"], waiting: ["2"], blocked: ["3"], queued: ["4"], done: ["5"] });
    // The blocked task is a lane of its own, never waiting on the owner; the count is every open group (working, waiting, blocked, queued).
    expect(g.waiting.map((x) => x.id)).not.toContain("3");
    expect(delegatedCount(g)).toBe(4);
  });

  it("says who waits on the owner from Intake's title", () => {
    expect(waitingOf(c("x", "me", { title: "Reply to Priya: audit timeline", labels: [{ name: "needs-response", color: "" }] }))).toMatch(/^Priya is waiting for you · /);
    expect(waitingOf(c("y", "me"))).toBeUndefined();
  });

  it("names the blocker on a blocked row whose primary reason is a queued job", () => {
    // The kernel keeps the queued job as the representative reason but still puts the task in Blocked: the row names the blocker.
    const queuedBlocker = { ...c("8", "agent"), closedAt: null, state: { lane: "blocked", kind: "waiting", attention: [], reason: "job_queued", blocker: "task:9", since: "2026-11-26T07:00:00Z", refs: { "task:9": "WOR-9" } } } as unknown as WorkCard;
    expect(progressOf(queuedBlocker)).toBe("Blocked by WOR-9");
  });
});

// The Delegated tab in the page: the Blocked section and column the brief adds, both reading DELEGATED.
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const workCard = (id: string, state: object) => ({ id, identifier: `WOR-${id}`, title: `Ship the board change ${id}`, status: "todo", priority: "medium", labels: [], assignee: A, filedBy: null, unread: false, createdAt: "2026-11-25T08:00:00Z", activityAt: "2026-11-26T08:00:00Z", labelIds: [], projectId: null, parent: null, crewIds: [], closedAt: null, state });
const blockedCard = workCard("1", { kind: "waiting", lane: "blocked", attention: [], reason: "blocked", since: "2026-11-26T07:00:00Z", ref: "task:2", refLabel: "WOR-2" });
const ownerCard = workCard("3", { kind: "waiting", lane: "needs_you", attention: [{ who: "owner", why: "owner_wait" }], reason: "owner_wait", question: "Which repo?", since: "2026-11-26T07:00:00Z" });
const delegatedBoard = { ...board, assignees: [{ key: A, kind: "agent", name: "Amara", seed: "amara", role: "Engineer" }], work: [blockedCard, ownerCard] };

describe("Tasks › Delegated: the Blocked section and column", () => {
  const open = async () => {
    const { el } = await mountApp("#/tasks", (path: string) => (path === "/api/board" ? answer(delegatedBoard) : undefined));
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("Delegated"))!.click());
    await settle(3);
    return el;
  };
  const toList = async (el: HTMLElement) => {
    const tab = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "List");
    if (tab) { await act(async () => tab.click()); await settle(3); }
  };
  const sectionOf = (name: string) => [...document.querySelectorAll<HTMLElement>(".tk-grp")].find((s) => s.querySelector(".tk-sh > b")?.textContent?.trim() === name);

  it("boards a blocked task in the Blocked column, tinted as blocked, and the owner's task in Waiting on you", async () => {
    await open();
    const blockedLane = document.querySelector<HTMLElement>(".aw-lane.l-blocked");
    const waitingLane = document.querySelector<HTMLElement>(".aw-lane.l-waiting");
    expect(blockedLane).toBeTruthy();
    expect(blockedLane!.textContent).toContain("WOR-1");
    expect(blockedLane!.textContent).not.toContain("WOR-3");
    expect(waitingLane!.textContent).toContain("WOR-3");
    expect(waitingLane!.textContent).not.toContain("WOR-1");
  });

  it("lists a blocked task under Blocked with its own glyph and what blocks it, never under Waiting on you", async () => {
    const el = await open();
    await toList(el);
    const blockedSection = sectionOf("Blocked")!;
    const waiting = sectionOf("Waiting on you")!;
    expect(blockedSection).toBeTruthy();
    expect(blockedSection.querySelector("svg.tk-glyph")).toBeTruthy();
    expect(blockedSection.textContent).toContain("Blocked by WOR-2");
    expect(blockedSection.textContent).not.toContain("WOR-3");
    expect(waiting.textContent).toContain("WOR-3");
    expect(waiting.textContent).not.toContain("WOR-1");
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("Delegated"))!.textContent).toContain("2");
  });
});
