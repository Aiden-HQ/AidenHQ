import { afterEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Markdown } from "../src/markdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => act(() => root?.unmount()));

it("plainHtml shows a tag in a question as the text it was written as, and still renders Markdown", () => {
  const el = document.createElement("div");
  root = createRoot(el);
  act(() => root?.render(createElement(Markdown, { text: "**Use** <owner>/<repo>?\n\n1. A\n2. B", prefix: "WOR", plainHtml: true })));
  expect(el.textContent).toContain("Use <owner>/<repo>?");
  expect(el.querySelector("strong")?.textContent).toBe("Use");
  expect(el.querySelectorAll("li")).toHaveLength(2);
  act(() => root?.render(createElement(Markdown, { text: "Use <owner>/<repo>?", prefix: "WOR" })));
  expect(el.textContent).not.toContain("<owner>");
});
