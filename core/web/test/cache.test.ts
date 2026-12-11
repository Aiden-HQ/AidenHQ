// The device cache on TanStack Query (web/src/cache.ts): a 401 reaches the view's onSignIn without a request loop, a clear cancels
// queued disk writes, an account change drops the old account's data, a refresh waits for a first read still running, and a failed
// refresh keeps the last good copy on the device.
import { beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { clearCache, clearSession, setAccount, useCached } from "../src/cache";
import { mountNode } from "./render";

const tick = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const mount = async <T,>(key: string, fetcher: () => Promise<T>, opts: Parameters<typeof useCached<T>>[2] = {}) => {
  const seen: { data: T | undefined; error: string; reload: () => Promise<void> }[] = [];
  const View = () => (seen.push(useCached(key, fetcher, opts)), null);
  await mountNode(createElement(View));
  return seen;
};

beforeEach(() => {
  localStorage.clear();
  clearCache();
});
describe("device cache", () => {
  it("hands a 401 to the view's onSignIn and stops asking", async () => {
    let calls = 0;
    let signIns = 0;
    await mount(
      "home",
      async () => {
        calls++;
        throw new Error("sign in");
      },
      { onSignIn: () => void signIns++ },
    );
    await tick(100);
    expect(signIns).toBe(1);
    expect(calls).toBe(1);
  });

  it("keeps chat drafts when a session expires, drops them on sign-out or another account", () => {
    setAccount("acme");
    localStorage.setItem("draft:t1", "half a message");
    clearCache();
    expect(localStorage.getItem("draft:t1")).toBe("half a message");
    setAccount("acme");
    expect(localStorage.getItem("draft:t1")).toBe("half a message");
    setAccount("other");
    expect(localStorage.getItem("draft:t1")).toBeNull();
    localStorage.setItem("draft:t2", "next");
    clearSession();
    expect(localStorage.getItem("draft:t2")).toBeNull();
  });
});
