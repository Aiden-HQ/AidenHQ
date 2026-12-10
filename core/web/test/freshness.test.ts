// The shell's one strip: nothing while reads are fresh, a warning with Try again when a mounted read failed to refresh (its last good data stays),
// and it is gone again once a read lands.
import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache, useCached } from "../src/cache";
import { FreshnessStrip } from "../src/FreshnessStrip";
import { useEvents } from "../src/events";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
const tick = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
beforeEach(() => (localStorage.clear(), clearCache()));
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearCache();
});

it("warns when a mounted read could not refresh, keeps its data, and clears when the next read lands", async () => {
  let fail = false;
  let own = 0;
  let reload: () => Promise<void> = async () => {};
  const View = () => {
    const q = useCached("page", async () => (fail ? Promise.reject(new Error("down")) : { n: 1 }));
    reload = q.reload;
    // A reader outside the query cache (Settings' Updates row is one): the strip's retry reaches it too.
    useEvents([], () => void own++);
    return createElement("p", { id: "data" }, q.data ? "has data" : "none");
  };
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement("div", null, createElement(FreshnessStrip), createElement(View))));
  await tick();
  expect(el.querySelector(".fresh")).toBeNull();
  fail = true;
  await act(async () => void (await reload()));
  await tick();
  expect(el.querySelector("#data")?.textContent).toBe("has data");
  expect(el.querySelector(".fresh.warn")?.textContent).toContain("Couldn't refresh");
  expect(el.querySelector(".fresh.warn button")?.textContent).toBe("Try again");
  const before = own;
  await act(async () => el.querySelector<HTMLButtonElement>(".fresh.warn button")!.click());
  expect(own).toBeGreaterThan(before);
  fail = false;
  await act(async () => void (await reload()));
  await tick();
  expect(el.querySelector(".fresh")).toBeNull();
});
