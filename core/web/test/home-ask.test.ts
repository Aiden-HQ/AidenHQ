// Home's Ask box starts empty with the suggested question as its placeholder, one tap on the suggestion sends it, and the
// owner's unsent words survive a trip to another page.
import { expect, it } from "bun:test";
import { act, createElement } from "react";
import { HomeAsk } from "../src/GettingStarted";
import { mountNode, unmount } from "./render";

const STARTER = "What can you help me with before I connect anything?";

const mount = async () => {
  const el = await mountNode(createElement(HomeAsk, { secondary: true }));
  return el.querySelector<HTMLTextAreaElement>("textarea")!;
};

const asked: string[] = [];
const onAsk = (e: Event) => asked.push((e as CustomEvent<{ text?: string }>).detail.text ?? "");
const capture = () => {
  asked.length = 0;
  window.addEventListener("aidenhq:ask", onAsk);
  return () => window.removeEventListener("aidenhq:ask", onAsk);
};
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

it("starts empty with the question as a placeholder, and the suggestion sends it without filling the box", async () => {
  const box = await mount();
  expect(box.value).toBe("");
  expect(box.placeholder).toBe(STARTER);
  const stop = capture();
  await act(async () => button(`Try: ${STARTER}`).click());
  stop();
  expect(asked).toEqual([STARTER]);
  expect(box.value).toBe("");
  expect(button(`Try: ${STARTER}`)).toBeDefined();
});

it("keeps the owner's own words through a remount, and clears them on a send", async () => {
  const first = await mount();
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => (set.call(first, "My own question"), first.dispatchEvent(new Event("input", { bubbles: true }))));
  unmount();
  const second = await mount();
  expect(second.value).toBe("My own question");
  const stop = capture();
  await act(async () => button("Ask Aiden").click());
  stop();
  expect(asked).toEqual(["My own question"]);
  expect(second.value).toBe("");
});
