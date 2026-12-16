import { expect, test } from "bun:test";
import { parseMeetDocTitle } from "../src/parse.ts";

test("a title time with no offset reads on the calendar's wall clock across daylight-saving changes", () => {
  const at = (when: string, tz: string) => new Date(parseMeetDocTitle(`Atlas (${when}) - Transcript`, tz).startMs!).toISOString();
  expect(at("2026-07-01 09:00", "Europe/Berlin")).toBe("2026-07-01T07:00:00.000Z");
  expect(at("2026-12-01 09:00", "Europe/Berlin")).toBe("2026-12-01T08:00:00.000Z");
  // The repeated hour on the way back reads with the offset after the change; the skipped hour on the way forward with the offset before it.
  expect(at("2026-10-25 02:30", "Europe/Berlin")).toBe("2026-10-25T01:30:00.000Z");
  expect(at("2026-03-29 02:30", "Europe/Berlin")).toBe("2026-03-29T01:30:00.000Z");
});

test("an ambiguous timezone abbreviation resolves to its default zone unless the calendar's zone uses it", () => {
  const at = (title: string, tz: string) => new Date(parseMeetDocTitle(title, tz).startMs!).toISOString();
  const ist = "Atlas (2026-06-16 22:29 IST) - Notes by Gemini";
  expect(at(ist, "America/New_York")).toBe("2026-06-16T16:59:00.000Z");
  expect(at(ist, "Asia/Kolkata")).toBe("2026-06-16T16:59:00.000Z");
  const cst = "Atlas (2026-01-15 22:29 CST) - Notes by Gemini";
  expect(at(cst, "America/Chicago")).toBe("2026-01-16T04:29:00.000Z");
  expect(at(cst, "Europe/Berlin")).toBe("2026-01-15T14:29:00.000Z");
  expect(at(cst, "US/Central")).toBe("2026-01-16T04:29:00.000Z");
});

test("title words keep a Japanese voiced mark in its word, and attendee names match only in scripts the word boundary understands", async () => {
  const { normalizeTokens, latinWords } = await import("../src/text.ts");
  expect(normalizeTokens("ガナ販売", new Set())).not.toEqual(normalizeTokens("ダナ販売", new Set()));
  expect(latinWords("José 李小明 Nguyễn")).toEqual(["josé", "nguyễn"]);
});
