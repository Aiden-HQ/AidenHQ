// Task identifiers in text become links to the board's task, but an identifier that is part of a URL (a Slack thread, a
// ticket id in a query string) stays as written: the URL itself is the link.
import { describe, expect, it } from "bun:test";
import { linkTasks } from "../src/markdown";

describe("linkTasks", () => {
  it("links a task identifier in text", () => {
    expect(linkTasks("see WOR-12 here", "WOR")).toBe("see [WOR-12](#/t/WOR-12) here");
    expect(linkTasks("WOR-8.", "WOR")).toBe("[WOR-8](#/t/WOR-8).");
  });

  it("leaves an identifier that is part of a URL or a link's destination", () => {
    expect(linkTasks("https://example.com/ticket?id=WOR-123", "WOR")).toBe("https://example.com/ticket?id=WOR-123");
    expect(linkTasks("https://example.com/WOR-1/x", "WOR")).toBe("https://example.com/WOR-1/x");
    expect(linkTasks("https://x.slack.com/archives/C1/p2?thread_ts=WOR-9 and WOR-10", "WOR")).toBe("https://x.slack.com/archives/C1/p2?thread_ts=WOR-9 and [WOR-10](#/t/WOR-10)");
    expect(linkTasks("[the ticket](https://example.com/WOR-5)", "WOR")).toBe("[the ticket](https://example.com/WOR-5)");
  });

  it("leaves an identifier inside inline code or a fenced block", () => {
    expect(linkTasks("run `WOR-12` then WOR-13", "WOR")).toBe("run `WOR-12` then [WOR-13](#/t/WOR-13)");
    expect(linkTasks("```\nWOR-12\n```\nWOR-14", "WOR")).toBe("```\nWOR-12\n```\n[WOR-14](#/t/WOR-14)");
    expect(linkTasks("Use ~~~ as a marker, then see WOR-13", "WOR")).toBe("Use ~~~ as a marker, then see [WOR-13](#/t/WOR-13)");
    expect(linkTasks("~~~~\n~~~\nWOR-12\n~~~~", "WOR")).toBe("~~~~\n~~~\nWOR-12\n~~~~");
  });
});
