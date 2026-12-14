// The device cache on TanStack Query (web/src/cache.ts): a 401 asks once (App signs out), a clear cancels
// queued disk writes, an account change drops the old account's data, a refresh waits for a first read still running, and a failed
// refresh keeps the last good copy on the device.
import { beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { clearCache, clearSession, setAccount, useQuery, type Persist } from "../src/cache";
import { carryDraftFiles, dropDraftFiles, savedDraftFiles, saveDraftFiles } from "../src/drafts";
import { fakeEvents, mountNode } from "./render";

const tick = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const mount = async <T,>(key: string, fetch: () => Promise<T>, persist: Persist<T> = true) => {
  const seen: { data: T | undefined; error: string; reload: () => Promise<void> }[] = [];
  const View = () => (seen.push(useQuery({ key, fetch, persist })), null);
  await mountNode(createElement(View));
  return seen;
};

beforeEach(() => {
  localStorage.clear();
  dropDraftFiles();
  clearCache();
});
describe("device cache", () => {
  it("asks once on a 401: App signs out", async () => {
    let calls = 0;
    await mount("home", async () => {
      calls++;
      throw new Error("sign in");
    });
    await tick(100);
    expect(calls).toBe(1);
  });

  it("keeps chat drafts when a session expires, drops them on sign-out or another account", () => {
    setAccount("acme");
    localStorage.setItem("draft:t1", "half a message");
    saveDraftFiles("draft:t1", [new File(["log"], "build.log", { type: "text/plain" })]);
    clearCache();
    expect(localStorage.getItem("draft:t1")).toBe("half a message");
    expect(savedDraftFiles("draft:t1").map((f) => f.name)).toEqual(["build.log"]);
    setAccount("acme");
    expect(localStorage.getItem("draft:t1")).toBe("half a message");
    expect(savedDraftFiles("draft:t1").map((f) => f.name)).toEqual(["build.log"]);
    setAccount("other");
    expect(localStorage.getItem("draft:t1")).toBeNull();
    expect(savedDraftFiles("draft:t1")).toEqual([]);
    localStorage.setItem("draft:t2", "next");
    saveDraftFiles("draft:t2", [new File(["log"], "build.log", { type: "text/plain" })]);
    clearSession();
    expect(localStorage.getItem("draft:t2")).toBeNull();
    expect(savedDraftFiles("draft:t2")).toEqual([]);
  });

  it("carries attachments into a draft without overwriting its files or using an empty key", () => {
    saveDraftFiles("", [new File(["x"], "empty.log")]);
    expect(savedDraftFiles("")).toEqual([]);
    saveDraftFiles("draft:a", [new File(["a"], "a.log")]);
    saveDraftFiles("draft:b", [new File(["b"], "b.log")]);
    carryDraftFiles("draft:a", "draft:b");
    expect(savedDraftFiles("draft:b").map((f) => f.name)).toEqual(["b.log", "a.log"]);
    carryDraftFiles("draft:empty", "draft:c");
    expect(savedDraftFiles("draft:c")).toEqual([]);
  });
});

describe("live updates", () => {
  const watch = async (fetch: () => Promise<unknown>, scoped?: (d: unknown) => string[]) => {
    const events = fakeEvents();
    const View = () => (useQuery({ key: "live", fetch, persist: false, on: ["tasks"], ...(scoped ? { scoped } : {}) }), null);
    await mountNode(createElement(View));
    await tick(50);
    return events;
  };

  it("reads once after a burst of events settles", async () => {
    let reads = 0;
    const events = await watch(async () => ({ n: ++reads }));
    for (let i = 0; i < 5; i++) await events.emit("tasks");
    await tick(400);
    expect(reads).toBe(2);
  });

  it("an event during a slow read waits for it, then reads once more, never cutting it short", async () => {
    let reads = 0;
    let done = 0;
    const events = await watch(() => (reads++, new Promise((r) => setTimeout(() => r({ n: ++done }), 400))));
    await tick(400);
    expect(done).toBe(1);
    // A read that the next event finds still running.
    await events.emit("tasks");
    await tick(300);
    await events.emit("tasks");
    await tick(1_000);
    expect(reads).toBe(3);
    expect(done).toBe(3);
  });

  it("leaves a scoped read alone for another task's event", async () => {
    let reads = 0;
    const events = await watch(async () => ({ id: "t1", n: ++reads }), (d) => [(d as { id: string }).id]);
    await events.emit("tasks", { task: "t2" });
    await tick(400);
    expect(reads).toBe(1);
    await events.emit("tasks", { task: "t1" });
    await tick(400);
    expect(reads).toBe(2);
  });
});
