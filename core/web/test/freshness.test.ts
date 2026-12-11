// The shell's one strip: nothing while reads are fresh, a warning with Try again when a mounted read failed to refresh (its last good data stays),
// and it is gone again once a read lands.
import { beforeEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { clearCache, useQuery } from "../src/cache";
import { FreshnessStrip } from "../src/FreshnessStrip";
import { mountNode } from "./render";

const tick = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
beforeEach(() => (localStorage.clear(), clearCache()));
it("warns when a mounted read could not refresh, keeps its data, and clears when the next read lands", async () => {
  let fail = false;
  let reads = 0;
  let reload: () => Promise<void> = async () => {};
  const View = () => {
    const q = useQuery({ key: "page", fetch: async () => (reads++, fail ? Promise.reject(new Error("down")) : { n: 1 }), persist: false });
    reload = q.reload;
    return createElement("p", { id: "data" }, q.data ? "has data" : "none");
  };
  const el = await mountNode(createElement("div", null, createElement(FreshnessStrip), createElement(View)));
  await tick();
  expect(el.querySelector(".fresh")).toBeNull();
  fail = true;
  await act(async () => void (await reload()));
  await tick();
  expect(el.querySelector("#data")?.textContent).toBe("has data");
  expect(el.querySelector(".fresh.warn")?.textContent).toContain("Couldn't refresh");
  expect(el.querySelector(".fresh.warn button")?.textContent).toBe("Try again");
  const before = reads;
  await act(async () => el.querySelector<HTMLButtonElement>(".fresh.warn button")!.click());
  await tick();
  expect(reads).toBeGreaterThan(before);
  fail = false;
  await act(async () => void (await reload()));
  await tick();
  expect(el.querySelector(".fresh")).toBeNull();
});
