// The Delegated and Feature cost strips on the task page (src/Lineage.tsx): a chip per sub-task with its cost, the table of every
// level opening by itself when something waits on the owner, and a task that delegated nothing shows neither.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TaskLineage } from "../src/Lineage";
import type { IssueView, Lineage } from "../src/kernel-tasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => void act(() => root?.unmount()));

const row = (id: string, o: Partial<Lineage["rows"][number]> = {}): Lineage["rows"][number] => ({ task: { id, identifier: `T-${id}`, title: `Task ${id}`, }, depth: 1, parent: "root", agent: "Helper", model: "vendor/model-x", state: "done", latest: null, tokens: 1500, usd: 0.5, startedAt: "2026-12-09T08:00:00Z", endedAt: "2026-12-09T09:30:00Z", ...o });
const mount = async (lineage: Lineage | undefined) => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(TaskLineage, { issue: { lineage } as IssueView })));
  return el;
};
const total = (o: Partial<Lineage["total"]> = {}): Lineage["total"] => ({ tasks: 3, usd: 1.25, tokens: 4000, runs: 4, firstAt: "2026-12-09T08:00:00Z", lastAt: "2026-12-09T10:00:00Z", running: false, ...o });

describe("lineage strips", () => {
  it("shows the feature's cost and span, and a chip per sub-task with what is under it", async () => {
    const el = await mount({ rows: [row("a"), row("b", { agent: "Scout", usd: 0.25 }), row("c", { depth: 2, parent: "a", usd: 0.5 })], total: total() });
    expect(el.querySelector(".fc-strip")?.textContent).toContain("$1.25");
    expect(el.querySelector(".fc-strip")?.textContent).toContain("2h 0m");
    expect(el.querySelector(".fc-strip")?.textContent).toContain("3 tasks");
    const chips = [...el.querySelectorAll(".lin-chip")].map((c) => c.textContent);
    expect(chips).toEqual(["HeHelper+1 · $1.00", "ScScout$0.25"]);
    expect(el.querySelector(".lin-table")).toBeNull();
    await act(async () => (el.querySelector(".lin-tog") as HTMLElement).click());
    expect(el.querySelectorAll(".lin-table tbody tr")).toHaveLength(3);
    // The grand-child shows once its parent unfolds.
    await act(async () => (el.querySelector(".lin-fold") as HTMLElement).click());
    expect(el.querySelectorAll(".lin-table tbody tr")).toHaveLength(4);
  });
  it("opens the table by itself when a sub-task needs you, with that one first", async () => {
    const el = await mount({ rows: [row("a"), row("b", { state: "needs_you" })], total: total({ tasks: 3 }) });
    expect(el.querySelector(".lin-table")).not.toBeNull();
    expect(el.querySelector(".lin-table .lin-task a")?.getAttribute("href")).toBe("#/t/T-b");
  });
  it("a task that delegated nothing shows no strip", async () => {
    expect((await mount(undefined)).innerHTML).toBe("");
  });
});
