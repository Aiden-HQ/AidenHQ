// A routine's time on its agent's Settings: the cron line and the time zone save as the fields that changed, each on its revision.
import { expect, it } from "bun:test";
import { act, createElement } from "react";
import { RoutineModel, RoutineTime } from "../src/AgentSettings";
import { mountNode, typeInto, unmount } from "./render";

it("saves a changed zone alone, on the zone's revision, and refuses a zone that isn't one", async () => {
  const saved: unknown[][] = [];
  const live = { busy: false, save: async (c: unknown[]) => (saved.push(c), true) } as never;
  const s = { id: "s1", cron: "0 8 * * 1-5", tz: "UTC", revs: { paused: 1, cron: 2, tz: 3 } } as never;
  const el = await mountNode(createElement(RoutineTime, { s, live, done: () => {} }));
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save time")!;
  expect(save.disabled).toBe(true);
  const zone = el.querySelector<HTMLInputElement>("input[placeholder='Asia/Dubai']")!;
  await typeInto(zone, "Not/AZone");
  expect(save.disabled).toBe(true);
  expect(el.textContent).toContain("Not a time zone");
  await typeInto(zone, "Asia/Dubai");
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  expect(saved).toEqual([[{ subject: { kind: "schedule", schedule: "s1", field: "tz" }, value: "Asia/Dubai", base: 3 }]]);
});

it("offers Reset only for a pick that differs from the module's, and a reset saves null on the model's revision", async () => {
  const saved: unknown[][] = [];
  const live = { busy: false, save: async (c: unknown[]) => (saved.push(c), true) } as never;
  const mount = async (s: unknown) => {
    const el = await mountNode(createElement(RoutineModel, { s: s as never, live, done: () => {} }));
    return el;
  };
  const plain = await mount({ id: "s1", title: "Brief", model: "role:checker", modelDefault: "role:checker", revs: { model: 4 } });
  expect([...plain.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Reset"))).toBe(false);
  unmount();
  const picked = await mount({ id: "s1", title: "Brief", model: "openai/gpt-5", modelDefault: "role:checker", revs: { model: 4 } });
  const reset = [...picked.querySelectorAll("button")].find((b) => b.textContent === "Reset to role:checker")!;
  await act(async () => reset.click());
  expect(saved).toEqual([[{ subject: { kind: "schedule", schedule: "s1", field: "model" }, value: null, base: 4 }]]);
});
