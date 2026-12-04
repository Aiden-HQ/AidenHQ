import { afterEach, describe, expect, it } from "bun:test";
import { mountApp, unmountApp } from "./app-fixture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => unmountApp());

describe("the board's new-build line", () => {
  it("App shows it when the server's id changed, and nothing when the tab is current", async () => {
    const changed = await mountApp("#/", undefined, { updateIn: "index-NewEntry1.js" });
    expect(changed.el.textContent).toContain("A new version of the board is ready.");
    expect([...changed.el.querySelectorAll<HTMLButtonElement>("button")].map((b) => b.textContent)).toContain("Reload");
    unmountApp();
    const current = await mountApp("#/", undefined, { updateIn: null });
    expect(current.el.textContent).not.toContain("A new version of the board is ready.");
  });
});
