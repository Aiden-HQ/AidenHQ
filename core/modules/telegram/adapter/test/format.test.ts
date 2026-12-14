import { expect, test } from "bun:test";
import { renderTelegram } from "../src/format.js";

const types = (r: ReturnType<typeof renderTelegram>) => r.entities.map((e) => [r.text.slice(e.offset, e.offset + e.length), (e.type as any)._.replace("textEntityType", ""), (e.type as any).url]);

test("bold labels, italic, code and links become entities", () => {
  const r = renderTelegram("**Time:** 3pm, _maybe_ `ok` [site](https://a.b/x_(y))");
  expect(r.text).toBe("Time: 3pm, maybe ok site");
  expect(types(r)).toEqual([["Time:", "Bold", undefined], ["maybe", "Italic", undefined], ["ok", "Code", undefined], ["site", "TextUrl", "https://a.b/x_(y)"]]);
});

test("the kernel's signature footer is a link", () => {
  const r = renderTelegram("Shipped.\n\nSent by Dara from [AidenHQ](https://aidenhq.ai)");
  expect(r.text).toBe("Shipped.\n\nSent by Dara from AidenHQ");
  expect(types(r)).toEqual([["AidenHQ", "TextUrl", "https://aidenhq.ai"]]);
});

test("an empty table cell keeps its position under its heading", () => {
  expect(renderTelegram("| Region | Planned | Actual |\n|---|---|---|\n| East | | 8 |").text).toBe("Region · Planned · Actual\nEast · — · 8");
});
