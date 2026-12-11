import { expect, test } from "bun:test";
import { cutTitle, TITLE_MAX, taskTitle } from "../../src/text/index.ts";

test("a title is one short line, and what was cut leads the body", () => {
  expect(taskTitle("Reply to Dana", "Details")).toEqual({ title: "Reply to Dana", body: "Details" });
  expect(taskTitle("  Reply to Dana  ", undefined)).toEqual({ title: "Reply to Dana", body: undefined });
  const whole = "**Asking** which vendor?\n\n1. Northwind\n2. Globex";
  expect(taskTitle(whole, "Context")).toEqual({ title: "**Asking** which vendor?", body: `${whole}\n\nContext` });
  const long = `${"word ".repeat(60)}end`;
  const cut = taskTitle(long, undefined);
  expect(cut.title.length).toBeLessThanOrEqual(TITLE_MAX);
  expect(cut.title.endsWith("...")).toBe(true);
  expect(cut.body).toBe(long.trim());
  // Never inside a character, and any line break ends the line.
  const emoji = taskTitle(`${"a".repeat(TITLE_MAX - 4)}😀 tail`, undefined).title;
  expect(emoji).toBe(`${"a".repeat(TITLE_MAX - 4)}😀...`);
  expect(taskTitle("first\rsecond", undefined)).toEqual({ title: "first", body: "first\rsecond" });
});

test("a title cut at an emoji leaves no lone surrogate", () => {
  const cut = cutTitle(`${"a".repeat(TITLE_MAX - 4)}😀😀😀 tail`);
  expect(cut).toBe(`${"a".repeat(TITLE_MAX - 4)}😀...`);
  expect(() => encodeURIComponent(cut)).not.toThrow();
  expect(cutTitle("short")).toBe("short");
});
