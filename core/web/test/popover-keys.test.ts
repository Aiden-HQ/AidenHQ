// The popover menus (web/src/components.tsx Popover): a keyboard user can reach every item. Opening puts focus on the
// first item, the arrows and Home/End walk the items, Tab moves between them and past either end returns to the button,
// and Escape closes the menu back to the button.
import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { LaterMenu } from "../src/LaterMenu";
import { mountNode } from "./render";

const key = async (target: Element, k: string, shiftKey = false) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true }));
  });

const mount = async (onPick: (d: string) => void) => {
  return mountNode(createElement(LaterMenu, { timezone: "UTC", onPick }));
};

const items = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];

describe("a popover's keyboard navigation", () => {
  it("focuses the first item on open and walks them with the arrows and Home/End", async () => {
    const box = await mount(() => {});
    const button = box.querySelector("button")!;
    await act(async () => button.click());
    const all = items();
    expect(all.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(all[0]!);

    await key(all[0]!, "ArrowDown");
    expect(document.activeElement).toBe(all[1]!);
    await key(all[1]!, "End");
    expect(document.activeElement).toBe(all[all.length - 1]!);
    await key(all[all.length - 1]!, "ArrowDown");
    expect(document.activeElement).toBe(all[0]!);
    await key(all[0]!, "ArrowUp");
    expect(document.activeElement).toBe(all[all.length - 1]!);
    await key(all[all.length - 1]!, "Home");
    expect(document.activeElement).toBe(all[0]!);
  });

});
