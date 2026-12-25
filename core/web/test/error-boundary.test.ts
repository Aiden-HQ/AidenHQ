// A page that throws while rendering (web/src/ErrorBoundary.tsx) is replaced by its message in place: the rest of the
// board, the nav included, stays mounted, and a new route renders again.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { ErrorBoundary } from "../src/ErrorBoundary";
import { mountNode, rerender } from "./render";

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

function Boom(): never {
  throw new Error("pin.sha is undefined");
}

/** The board's frame around the boundary: the nav is outside it, as TopNav/SubNav are in App.tsx. */
const mount = async (page: ReactNode, resetKey?: string) => {
  const tree = (next: ReactNode, key?: string) =>
    createElement("div", null, createElement("nav", null, createElement("a", { href: "#/costs" }, "Costs")), createElement(ErrorBoundary, { resetKey: key, children: next }));
  const el = await mountNode(tree(page, resetKey));
  const show = (next: ReactNode, key?: string) => rerender(tree(next, key));
  return { el, show };
};

describe("the page error boundary", () => {
  it("shows the fallback in the page's place while the nav stays up", async () => {
    const { el } = await mount(createElement(Boom));
    expect(el.textContent).toContain("This page failed to load");
    expect(el.textContent).toContain("pin.sha is undefined");
    // The page was replaced, not the app: the nav around the boundary is still there.
    expect(el.querySelector("nav a")?.textContent).toBe("Costs");
    expect(el.querySelector(".error-boundary")).not.toBeNull();
  });

  it("retries the same page on Retry", async () => {
    let fail = true;
    const Maybe = () => (fail ? (() => { throw new Error("once"); })() : createElement("p", null, "Loaded now"));
    const { el } = await mount(createElement(Maybe));
    expect(el.textContent).toContain("This page failed to load");
    fail = false;
    const retry = [...el.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    expect(el.querySelector(".error-boundary")).toBeNull();
    expect(el.textContent).toBe("CostsLoaded now");
  });
});
