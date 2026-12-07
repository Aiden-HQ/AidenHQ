// The device cache on TanStack Query (web/src/cache.ts): a 401 reaches the view's onSignIn without a request loop, a clear cancels
// queued disk writes, an account change drops the old account's data, a refresh waits for a first read still running, and a failed
// refresh keeps the last good copy on the device.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { adoptStoredAccount, clearCache, load, peek, prefetch, reloadMounted, setAccount, useCached } from "../src/cache";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const tick = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const mount = async <T,>(key: string, fetcher: () => Promise<T>, opts: Parameters<typeof useCached<T>>[2] = {}) => {
  const seen: { data: T | undefined; error: string; reload: () => Promise<void> }[] = [];
  const View = () => (seen.push(useCached(key, fetcher, opts)), null);
  const el = document.createElement("div");
  root = createRoot(el);
  await act(async () => root!.render(createElement(View)));
  return seen;
};

beforeEach(() => {
  localStorage.clear();
  clearCache();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearCache();
  localStorage.clear();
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

  it("a clear cancels a disk write that was already queued", async () => {
    setAccount("a");
    await load("board", async () => ({ work: [{ id: "t1" }] }));
    clearCache();
    await tick(1200);
    expect(localStorage.getItem("aidenhq.cache.data")).toBeNull();
  });

  it("another account's data is dropped when this tab confirms a different account", async () => {
    adoptStoredAccount();
    setAccount("a");
    await load("board", async () => ({ who: "a" }));
    localStorage.setItem("aidenhq.cache.account", "b");
    setAccount("b");
    expect(peek("board")).toBeUndefined();
    await load("home", async () => ({ who: "b" }));
    await tick(1200);
    expect(localStorage.getItem("aidenhq.cache.data")).not.toContain('"who":"a"');
  });

  it("a refresh during a first read reads again after it", async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen = await mount("roster", async () => {
      const mine = ++n;
      if (mine === 1) await gate;
      return { read: mine };
    });
    const again = seen[0]!.reload();
    release();
    await act(async () => void (await again));
    await tick();
    expect(n).toBe(2);
    expect(seen.at(-1)!.data).toEqual({ read: 2 });
  });

  it("reloadMounted waits for a running first read too", async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen = await mount("agents", async () => {
      const mine = ++n;
      if (mine === 1) await gate;
      return { read: mine };
    });
    reloadMounted();
    release();
    await tick(60);
    expect(n).toBe(2);
    expect(seen.at(-1)!.data).toEqual({ read: 2 });
  });

  it("keeps the last good copy on the device when a refresh fails", async () => {
    setAccount("a");
    let fail = false;
    const seen = await mount("home", async () => {
      if (fail) throw new Error("down");
      return { ok: true };
    });
    await tick(1200);
    expect(localStorage.getItem("aidenhq.cache.data")).toContain('"ok":true');
    fail = true;
    await act(async () => void (await seen.at(-1)!.reload()));
    await tick(1200);
    expect(seen.at(-1)!.error).toBe("down");
    const kept = JSON.parse(localStorage.getItem("aidenhq.cache.data")!);
    expect(kept.clientState.queries[0].state.data).toEqual({ ok: true });
    expect(kept.clientState.queries[0].state.status).toBe("success");
  });

  it("a 401 on a prefetch nobody watches ends the session", async () => {
    setAccount("a");
    await load("board", async () => ({ who: "a" }));
    prefetch("home", () => Promise.reject(new Error("sign in")));
    await tick(50);
    expect(peek("board")).toBeUndefined();
    expect(localStorage.getItem("aidenhq.cache.account")).toBeNull();
  });

  it("a 401 on an imperative read nobody watches ends the session", async () => {
    setAccount("a");
    await load("board", async () => ({ who: "a" }));
    await load("agents", () => Promise.reject(new Error("sign in"))).catch(() => {});
    expect(peek("board")).toBeUndefined();
    expect(localStorage.getItem("aidenhq.cache.account")).toBeNull();
  });

  it("a view reloads after the account changed under it", async () => {
    setAccount("a");
    let n = 0;
    const seen = await mount("board", async () => ({ read: ++n }));
    setAccount("b");
    await act(async () => void (await seen.at(-1)!.reload()));
    await tick();
    expect(seen.at(-1)!.data).toEqual({ read: 2 });
  });

  it("a clear reaches the views that are showing the data", async () => {
    setAccount("a");
    const seen = await mount("board", async () => ({ who: "a" }));
    expect(seen.at(-1)!.data).toEqual({ who: "a" });
    clearCache();
    await tick();
    expect(seen.at(-1)!.data).toBeUndefined();
  });

  it("a 401 on a view with no sign-in handler clears the cache", async () => {
    setAccount("a");
    await load("board", async () => ({ who: "a" }));
    await mount("reach", () => Promise.reject(new Error("sign in")));
    await tick(50);
    expect(peek("board")).toBeUndefined();
  });

  it("another tab's sign-out is not undone by this tab's queued write", async () => {
    setAccount("a");
    await load("board", async () => ({ who: "a" }));
    localStorage.removeItem("aidenhq.cache.account");
    await tick(1200);
    expect(localStorage.getItem("aidenhq.cache.data")).toBeNull();
  });

  it("refreshes that arrive together share one follow-up read", async () => {
    let n = 0;
    const seen = await mount("conv", async () => (await new Promise((r) => setTimeout(r, 20)), { read: ++n }));
    await tick(60);
    const first = seen.at(-1)!.reload();
    const second = seen.at(-1)!.reload();
    const third = seen.at(-1)!.reload();
    await act(async () => void (await Promise.all([first, second, third])));
    expect(n).toBe(3);
  });

  it("a read still running when the account signs out never lands under the next account", async () => {
    setAccount("a");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = load("board", async () => (await gate, { who: "a" })).catch(() => {});
    clearCache();
    setAccount("b");
    release();
    await slow;
    await tick(1200);
    expect(peek("board")).toBeUndefined();
    expect(localStorage.getItem("aidenhq.cache.data") ?? "").not.toContain('"who":"a"');
  });
});
