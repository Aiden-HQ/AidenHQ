// A deploy that lands while a tab is open: one quiet line with the reload instead of reloading under the owner (an unsaved
// settings edit lives only in React state). The watcher and its id comparison are tested in build-check.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NewBuildBanner } from "../../web/src/components";
import { mountApp, unmountApp } from "./app-fixture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unmountApp();
});

describe("the board's new-build line", () => {
  it("says a new version is ready, with a Reload to take it", () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    act(() => root!.render(createElement(NewBuildBanner)));
    expect(el.textContent).toContain("A new version of the board is ready.");
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].map((b) => b.textContent)).toContain("Reload");
  });

  it("App shows it when the server's id changed, and nothing when the tab is current", async () => {
    const changed = await mountApp("#/", undefined, { updateIn: "index-NewEntry1.js" });
    expect(changed.el.textContent).toContain("A new version of the board is ready.");
    unmountApp();
    const current = await mountApp("#/", undefined, { updateIn: null });
    expect(current.el.textContent).not.toContain("A new version of the board is ready.");
  });
});
