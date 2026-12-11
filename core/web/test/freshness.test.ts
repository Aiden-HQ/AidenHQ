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

it("shows one quiet Reconnecting line while a read waits out a restart", async () => {
  const { kernel, reconnect, reconnecting } = await import("../src/kernel");
  const saved = { ...reconnect };
  Object.assign(reconnect, { everyMs: 20, forMs: 5_000 });
  let up = false;
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => (up ? new Response('{"n":1}') : new Response("Bad Gateway", { status: 502 }))) as unknown as typeof fetch;
  try {
    const el = await mountNode(createElement(FreshnessStrip));
    const read = kernel.get("/api/x");
    for (let i = 0; i < 100 && !reconnecting.get(); i++) await tick(10);
    expect(el.querySelector(".fresh")?.textContent).toBe("Reconnecting…");
    up = true;
    await act(async () => void (await read));
    await tick();
    expect(el.querySelector(".fresh")).toBeNull();
  } finally {
    globalThis.fetch = orig;
    Object.assign(reconnect, saved);
  }
});

it("the boot frame says Reconnecting while the session check waits out a restart, then signs in", async () => {
  const { reconnect } = await import("../src/kernel");
  const { answer: reply, mountApp, settle } = await import("./app-fixture");
  const saved = { ...reconnect };
  Object.assign(reconnect, { everyMs: 20, forMs: 5_000 });
  let up = false;
  try {
    await mountApp("#/", (path) => (path === "/api/session" && !up ? reply({ code: "unavailable", why: "AidenHQ is reconnecting" }, 502) : undefined));
    for (let i = 0; i < 20 && !document.querySelector(".splash"); i++) await settle(1);
    expect(document.querySelector(".splash")?.textContent).toBe("Reconnecting…");
    up = true;
    for (let i = 0; i < 40 && document.querySelector(".splash"); i++) await settle(1);
    expect(document.querySelector(".splash")).toBeNull();
  } finally {
    Object.assign(reconnect, saved);
  }
});

it("a kernel's own 422 unavailable refusal is an answer, not an outage", async () => {
  const { kernel } = await import("../src/kernel");
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"code":"unavailable","why":"the adapter is down"}', { status: 422 })) as unknown as typeof fetch;
  try {
    await expect(kernel.get("/api/x")).rejects.toMatchObject({ status: 422 });
  } finally {
    globalThis.fetch = orig;
  }
});
