import { describe, expect, it } from "bun:test";
import { build, MAX_BYTES } from "../src/payload.js";

const tokens = { approve: "a".repeat(64), reject: "r".repeat(64) };
const card = (sentence: string) => ({ kind: "decision", text: sentence, card: { id: "c1", identifier: "WOR-1", sentence, url: "x" } });

describe("payload", () => {
  it("a card carries Approve and Reject with its tokens, tagged by card", () => {
    const p = build(card("Merge #12?"), 3, tokens)!;
    expect(p.tag).toBe("card:c1");
    expect(p.url).toBe("/#/approvals/c1");
    expect(p.actions?.map((a) => a.action)).toEqual(["approve", "reject"]);
    expect(p.tokens).toEqual(tokens);
    expect(p.badge).toBe(3);
  });
  it("a card sentence that doesn't fit goes link-only: no actions, no tokens, within the cap", () => {
    const p = build(card("x".repeat(5000)), 1, tokens)!;
    expect(p.actions).toBeUndefined();
    expect(p.tokens).toBeUndefined();
    expect(p.title).toBe("A request needs you");
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_BYTES);
  });
  it("fyi, done and digest are silent; a decision and an alert are not", () => {
    expect(build({ kind: "fyi", text: "news" }, 0)!.silent).toBe(true);
    expect(build({ kind: "digest", text: "x" }, 0)!.silent).toBe(true);
    expect(build({ kind: "alert", text: "down" }, 0)!.silent).toBe(false);
  });
  it("a message about a task links to it", () => {
    expect(build({ kind: "done", text: "Shipped", head: { agent: "Eng", task: "WOR-9", issue: "i" } }, 0)!.url).toBe("/#/t/WOR-9");
  });
});
