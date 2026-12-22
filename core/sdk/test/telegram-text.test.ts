import { expect, test } from "bun:test";
import { renderTelegram } from "../src/telegram-text.ts";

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

test("an address Telegram can't open stays in view as text, so the message still sends", () => {
  const r = renderTelegram("See [**T-12**](http://localhost:8300/#/t/T-12) and [the board](https://agents.example.ts.net/#/t/T-12)");
  expect(r.text).toBe("See T-12 (http://localhost:8300/#/t/T-12) and the board");
  expect(types(r)).toEqual([["T-12", "Bold", undefined], ["the board", "TextUrl", "https://agents.example.ts.net/#/t/T-12"]]);
});

test("a link whose label is code stays a link", () => {
  expect(types(renderTelegram("[`README.md`](https://a.b/r)"))).toEqual([["README.md", "TextUrl", "https://a.b/r"]]);
});

test("code fenced on one line keeps its words, and a fenced block still opens on its own line", () => {
  const r = renderTelegram("Run this:\n```echo hello```\n```sh\nls\n```\nThen report back.");
  expect(r.text).toBe("Run this:\necho hello\nls\nThen report back.");
  expect(types(r)).toEqual([["echo hello", "Code", undefined], ["ls", "Pre", undefined]]);
  expect(renderTelegram("Use ``ls`` or `pwd`").text).toBe("Use ls or pwd");
  expect(types(renderTelegram("````\n**ls**\n````"))).toEqual([["**ls**", "Pre", undefined]]);
  expect(types(renderTelegram("[x](https://a.b/?q=```y```)"))).toEqual([["x", "TextUrl", "https://a.b/?q=```y```"]]);
});
