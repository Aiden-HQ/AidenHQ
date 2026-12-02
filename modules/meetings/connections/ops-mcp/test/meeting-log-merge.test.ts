import { describe, expect, it } from "bun:test";
import { removeDuplicateEntries } from "../src/meetings/service.js";

const marker = "<!-- paperclip-meeting:evt_a -->";
const notePath = "Meetings/2026/12/2026-12-01 1400 - Product Weekly.md";

describe("Meeting Log merge", () => {
  it("drops a duplicate entry for the same document without taking the next section", () => {
    const content = [
      "# Project",
      "",
      "## Meeting Log",
      "",
      "### 2026-12-01 — Product Weekly",
      marker,
      "",
      "**Summary:** first",
      "",
      `[[${notePath.replace(/\.md$/, "")}]]`,
      "",
      "### 2026-12-01 — Product Weekly",
      marker,
      "",
      "**Summary:** duplicate",
      "",
      `[[${notePath.replace(/\.md$/, "")}]]`,
      "",
      "## Links",
      "",
      "- keep me",
      "",
    ].join("\n");
    const out = removeDuplicateEntries(content, marker, notePath);
    expect(out.split(marker).length - 1).toBe(1);
    expect(out).toContain("**Summary:** first");
    expect(out).not.toContain("duplicate");
    expect(out).toContain("## Links");
    expect(out).toContain("- keep me");
  });

  it("keeps two entries when they belong to different documents", () => {
    const content = ["## Meeting Log", "", "### A", marker, "", "[[One]]", "", "### B", marker, "", "[[Two]]", ""].join("\n");
    expect(removeDuplicateEntries(content, marker, notePath)).toBe(content);
  });
});
