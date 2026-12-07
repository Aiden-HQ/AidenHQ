// Home's Ask box keeps the owner's unsent words across a trip to another page, and suggests a question only while there is no draft.
import { afterEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HomeAsk } from "../src/GettingStarted";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
});
const mount = async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(HomeAsk, { secondary: true })));
  return el.querySelector<HTMLTextAreaElement>("textarea")!;
};

it("suggests a question once, then keeps the owner's own words through a remount", async () => {
  const first = await mount();
  expect(first.value).toContain("What can you help me with");
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => (set.call(first, "My own question"), first.dispatchEvent(new Event("input", { bubbles: true }))));
  act(() => root?.unmount());
  expect((await mount()).value).toBe("My own question");
});
