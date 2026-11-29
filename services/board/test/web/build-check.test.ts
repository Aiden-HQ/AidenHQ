// A tab left open across a deploy: its cached chunks never 404, so the preload handler can't see the new build. The build
// check asks the server's open session for its build id and offers the new build when it differs from the booted one.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { bootedBuild, serverBuild, watchBuild } from "../../web/src/build-check";

const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
});

/** A document whose visibility a test can change. */
function fakeDoc() {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
  };
  return {
    doc: doc as unknown as Document,
    hide: () => (doc.visibilityState = "hidden"),
    show: async () => {
      doc.visibilityState = "visible";
      listeners.forEach((fn) => fn());
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe("the board's build check", () => {
  it("offers the new build when the server's id changed from the booted one", async () => {
    const load = vi.fn(async () => response({ build: "new-build" })) as unknown as typeof fetch;
    const offer = vi.fn();
    const { doc, show } = fakeDoc();
    stop = watchBuild({ booted: "old-build", load, offer, doc, every: 60_000 });
    await show();
    expect(load).toHaveBeenCalledWith("/api/session", expect.objectContaining({ cache: "no-store" }));
    expect(offer).toHaveBeenCalledWith("new-build");
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the server's build id matches the booted one", async () => {
    const load = vi.fn(async () => response({ build: "same-build" })) as unknown as typeof fetch;
    const offer = vi.fn();
    const { doc, show } = fakeDoc();
    stop = watchBuild({ booted: "same-build", load, offer, doc, every: 60_000 });
    await show();
    expect(load).toHaveBeenCalledTimes(1);
    expect(offer).not.toHaveBeenCalled();
  });

  it("does nothing while the tab is hidden, and checks once when it comes back", async () => {
    const load = vi.fn(async () => response({ build: "new-build" })) as unknown as typeof fetch;
    const offer = vi.fn();
    const { doc, hide, show } = fakeDoc();
    stop = watchBuild({ booted: "old-build", load, offer, doc, every: 60_000 });
    hide();
    await show();
    expect(load).toHaveBeenCalledTimes(1);
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the read fails or answers no build id", async () => {
    const offer = vi.fn();
    const { doc, show } = fakeDoc();
    const load = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    stop = watchBuild({ booted: "old-build", load, offer, doc, every: 60_000 });
    await show();
    expect(offer).not.toHaveBeenCalled();
  });

  it("takes the booted id from the page's hashed module script, and nothing from a dev server", () => {
    const doc = document.implementation.createHTMLDocument("board");
    const script = (src: string) => {
      const el = doc.createElement("script");
      el.type = "module";
      el.src = src;
      return el;
    };
    doc.head.append(script("/assets/index-BxIncYgv.js"));
    expect(bootedBuild(doc)).toBe("index-BxIncYgv.js");
    doc.head.innerHTML = "";
    doc.head.append(script("/src/main.tsx"));
    expect(bootedBuild(doc)).toBe("");
  });

  it("reads the build id from the session's JSON and leaves a failed read empty", async () => {
    expect(await serverBuild(vi.fn(async () => response({ build: "abc" })) as unknown as typeof fetch)).toBe("abc");
    expect(await serverBuild(vi.fn(async () => response({ error: "sign in" }, 401)) as unknown as typeof fetch)).toBe("");
  });
});
