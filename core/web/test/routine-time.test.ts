// A routine's time on its agent's Settings: the cron line and the time zone save as the fields that changed, each on its revision.
import { afterEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RoutineTime } from "../src/AgentSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});
const set = (el: HTMLInputElement, v: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

it("saves a changed zone alone, on the zone's revision, and refuses a zone that isn't one", async () => {
  const saved: unknown[][] = [];
  const live = { busy: false, save: async (c: unknown[]) => (saved.push(c), true) } as never;
  const s = { id: "s1", cron: "0 8 * * 1-5", tz: "UTC", revs: { paused: 1, cron: 2, tz: 3 } } as never;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(RoutineTime, { s, live, done: () => {} })));
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save time")!;
  expect(save.disabled).toBe(true);
  const zone = el.querySelector<HTMLInputElement>("input[placeholder='Asia/Dubai']")!;
  await act(async () => set(zone, "Not/AZone"));
  expect(save.disabled).toBe(true);
  expect(el.textContent).toContain("Not a time zone");
  await act(async () => set(zone, "Asia/Dubai"));
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  expect(saved).toEqual([[{ subject: { kind: "schedule", schedule: "s1", field: "tz" }, value: "Asia/Dubai", base: 3 }]]);
});
