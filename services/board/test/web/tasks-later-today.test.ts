// The Tasks board's Later menu: Today comes first and moves the task to the today bucket, and its date step takes today.
// Home's Snooze date picker keeps its tomorrow minimum (both share DateForm).
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { answer, board, mountApp, settle, unmountApp } from "./app-fixture";
import { addDays, todayIn } from "../../web/src/util";
import { SnoozeMenu } from "../../web/src/components";

afterEach(unmountApp);

const today = () => todayIn("UTC");
const card = (id: string) => ({ id, identifier: `WOR-${id}`, title: `Plan the offsite ${id}`, status: "todo", priority: "medium", labels: [], assignee: "me", filedBy: null, unread: false, createdAt: "2026-11-25T08:00:00Z", activityAt: "2026-11-26T08:00:00Z", labelIds: [], projectId: null });
const withLater = { ...board, timezone: "UTC", rollsOn: addDays(today(), 1), buckets: { ...board.buckets, later: [card("1")] } };
const routes = (path: string, method: string) => (path === "/api/board" ? answer(withLater) : method === "POST" ? answer({ ok: true }) : undefined);

const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];

describe("the Tasks Later menu", () => {
  it("offers Today first, and picking it moves the task to the today bucket", async () => {
    const { el, sent } = await mountApp("#/tasks", routes);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Later"))!.click());
    await settle(3);
    expect(items()[0]?.textContent).toContain("Today");
    await act(async () => items()[0]!.click());
    await settle();
    expect(sent.find((s) => s.method === "POST" && s.path === "/api/issues/1/move")?.body).toEqual({ bucket: "today", position: "top" });
  });

  it("has a date step that takes today, and a today pick moves the task to today", async () => {
    const { el, sent } = await mountApp("#/tasks", routes);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Later"))!.click());
    await settle(3);
    await act(async () => items().at(-1)!.click());
    const date = document.querySelector<HTMLInputElement>('input[type="date"]')!;
    expect(date.min).toBe(today());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(date, today());
      date.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>("form.menu-date button")!.click());
    await settle();
    expect(sent.find((s) => s.method === "POST" && s.path === "/api/issues/1/move")?.body).toEqual({ bucket: "today", position: "top" });
  });

  it("keeps Home's Snooze date picker at a tomorrow minimum", async () => {
    const box = document.createElement("div");
    document.body.append(box);
    const { createRoot } = await import("react-dom/client");
    const { createElement } = await import("react");
    const root = createRoot(box);
    await act(async () => root.render(createElement(SnoozeMenu, { timezone: "UTC", onPick: () => {} })));
    await act(async () => box.querySelector("button")!.click());
    await act(async () => items().at(-1)!.click());
    expect(document.querySelector<HTMLInputElement>('input[type="date"]')!.min).toBe(addDays(today(), 1));
    await act(async () => root.unmount());
  });
});
