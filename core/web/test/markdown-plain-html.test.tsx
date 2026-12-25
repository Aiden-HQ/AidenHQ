import { expect, it } from "bun:test";
import { createElement } from "react";
import { Markdown } from "../src/markdown";
import { mountNode, rerender } from "./render";

it("plainHtml shows a tag in a question as the text it was written as, and still renders Markdown", async () => {
  const el = await mountNode(createElement(Markdown, { text: "**Use** <owner>/<repo>?\n\n1. A\n2. B", prefix: "WOR", plainHtml: true }));
  expect(el.textContent).toContain("Use <owner>/<repo>?");
  expect(el.querySelector("strong")?.textContent).toBe("Use");
  expect(el.querySelectorAll("li")).toHaveLength(2);
  await rerender(createElement(Markdown, { text: "Pick ![Option A](https://example.com/a.png) or ![Option B](https://example.com/b.png)", prefix: "WOR", plainHtml: true }));
  expect(el.querySelector("img")).toBeNull();
  expect([...el.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Option A", "Option B"]);
  await rerender(createElement(Markdown, { text: "Use <owner>/<repo>?", prefix: "WOR" }));
  expect(el.textContent).not.toContain("<owner>");
});
