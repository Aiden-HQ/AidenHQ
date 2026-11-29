// Assigning from Tasks (web/src/AssignPicker.tsx): a task of yours handed to an agent asks first (a note), the pick is the one issue
// update with the note, and the toast offers Undo that hands it back through the same call. A task an agent is working on warns
// that its run stops. The A key opens the picker on the row the keys are on.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { answer, board, key, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(unmountApp);

const R = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const assignees = [
  { key: "me", kind: "me", name: "Me", seed: "me" },
  { key: R, kind: "assistant", name: "Researcher", seed: "researcher", role: "Research and drafts" },
  { key: P, kind: "agent", name: "Planner", seed: "planner", role: "Plans events and offsites" },
];
const task = (id: string, assignee: string, more: object = {}) => ({ id, identifier: `WOR-${id}`, title: `Plan the offsite ${id}`, status: "todo", priority: "medium", labels: [], assignee, filedBy: null, unread: false, createdAt: "2026-11-25T08:00:00Z", activityAt: "2026-11-26T08:00:00Z", labelIds: [], projectId: null, ...more });
const live = { id: "w1", identifier: "WOR-w1", title: "Draft the agenda", status: "in_progress", priority: "medium", labels: [], assignee: R, filedBy: null, unread: false, createdAt: "2026-11-25T08:00:00Z", activityAt: "2026-11-26T08:00:00Z", labelIds: [], projectId: null, parent: null, crewIds: [], closedAt: null, state: { lane: "working", attention: [], since: "2026-11-26T07:00:00Z" } };
const withBoard = { ...board, assignees, buckets: { ...board.buckets, today: [task("1", "me")] }, work: [live] };
const routes = (path: string, method: string) => (path === "/api/board" ? answer(withBoard) : method === "PATCH" ? answer({}) : undefined);
const pick = async (name: string) => {
  const row = [...document.querySelectorAll<HTMLButtonElement>(".ap [role=menuitem]")].find((b) => b.textContent?.includes(name))!;
  await act(async () => row.click());
  await settle(3);
};

describe("assigning a task", () => {
  it("hands one of yours to an agent with a note, and Undo hands it back", async () => {
    const { el, sent } = await mountApp("#/tasks", routes);
    await act(async () => el.querySelector<HTMLButtonElement>(".ap-act")!.click());
    await settle(3);
    expect(document.querySelector(".ap .ap-head")?.textContent).toContain("Assign");
    expect(document.querySelector(".ap .ap-sec")?.textContent).toBe("Suggested");
    await pick("Planner");
    const note = document.querySelector<HTMLTextAreaElement>(".ap textarea")!;
    expect(note).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Start with the venues");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".ap .btn")].find((b) => b.textContent === "Assign")!.click());
    await settle();
    expect(sent.find((s) => s.method === "PATCH")).toMatchObject({ path: "/api/issues/1", body: { assignee: P, note: "Start with the venues" } });
    const undo = [...document.querySelectorAll<HTMLButtonElement>(".toast button")].find((b) => b.textContent === "Undo")!;
    await act(async () => undo.click());
    await settle();
    expect(sent.filter((s) => s.method === "PATCH").map((s) => s.body)).toEqual([{ assignee: P, note: "Start with the venues" }, { assignee: "me" }]);
  });

  it("warns that a working task's run stops, and stops it on confirm", async () => {
    const { el, sent } = await mountApp("#/tasks", routes);
    // Delegated: the assignee chip on its card is the trigger.
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("[role=tab], button")].find((b) => b.textContent?.startsWith("Delegated"))!.click());
    await settle(3);
    await act(async () => el.querySelector<HTMLButtonElement>(".ap-trigger")!.click());
    await settle(3);
    expect(document.querySelector(".ap .ap-head")?.textContent).toContain("Reassign");
    await pick("Planner");
    expect(document.querySelector(".ap .ap-warn")?.textContent).toContain("Reassigning stops that run");
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".ap .btn")].find((b) => b.textContent === "Stop and reassign")!.click());
    await settle();
    expect(sent.find((s) => s.method === "PATCH")).toMatchObject({ path: "/api/issues/w1", body: { assignee: P } });
  });

  it("opens on the A key, on the row the keys are on", async () => {
    await mountApp("#/tasks", routes);
    await key("j");
    await key("a");
    expect(document.querySelector(".ap")).toBeTruthy();
  });

  it("on a phone's one-column board, J moves to the column it picks, so A acts on a card in view", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "board");
    const width = (window as unknown as { innerWidth: number }).innerWidth;
    (window as unknown as { innerWidth: number }).innerWidth = 768;
    try {
      await mountApp("#/tasks", routes);
      const shown = () => document.querySelector(".aw-lane.on")?.getAttribute("aria-label");
      expect(shown()).toBe("New");
      await key("j");
      expect(shown()).toBe("Today");
      await key("a");
      expect(document.querySelector(".ap-sheet .ap-head")?.textContent).toContain("Assign");
      expect(document.querySelector(".ap-sheet .ap-id")?.textContent).toBe("WOR-1");
    } finally {
      (window as unknown as { innerWidth: number }).innerWidth = width;
      localStorage.clear();
    }
  });
});
