import { describe, expect, it } from "bun:test";
import { build, MAX_BYTES } from "../src/payload.js";

const tokens = { approve: "a".repeat(64), reject: "r".repeat(64) };
const card = (sentence: string) => ({ kind: "decision", text: sentence, card: { id: "c1", identifier: "WOR-1", sentence, url: "x" } });

describe("payload", () => {
  it("a card carries Approve and Reject with its tokens, tagged by card", () => {
    const p = build(card("Merge #12?"), tokens)!;
    expect(p.tag).toBe("card:c1");
    expect(p.url).toBe("/#/approvals/c1");
    expect(p.actions?.map((a) => a.action)).toEqual(["approve", "reject"]);
    expect(p.tokens).toEqual(tokens);
  });
  it("a card sentence that doesn't fit goes link-only: no actions, no tokens, within the cap", () => {
    const p = build(card("x".repeat(5000)), tokens)!;
    expect(p.actions).toBeUndefined();
    expect(p.tokens).toBeUndefined();
    expect(p.title).toBe("A request needs you");
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_BYTES);
  });
  it("a card's body carries the sentence and its target, changes, reads, cost and full request; details that don't fit go link-only", () => {
    const p = build(card("Send a message?"), tokens, { requestedBy: "Aiden", target: "#ops", changes: "slack.send", reads: "none", cost: "$0", details: "text: hello" })!;
    expect(p.body).toBe("Send a message?\nFrom: Aiden\nTarget: #ops\nChanges: slack.send\nReads: none\nCost: $0\ntext: hello");
    expect(p.actions).toHaveLength(2);
    const big = build(card("Send?"), tokens, { changes: "y".repeat(5000) })!;
    expect(big.actions).toBeUndefined();
    expect(big.tokens).toBeUndefined();
  });
  it("fyi, done, digest and report are silent; a decision and an alert are not", () => {
    expect(build({ kind: "fyi", text: "news" })!.silent).toBe(true);
    expect(build({ kind: "digest", text: "x" })!.silent).toBe(true);
    expect(build({ kind: "owner", text: "x" })!.silent).toBe(true);
    expect(build({ kind: "report", text: "x" })!.silent).toBe(true);
    expect(build({ kind: "alert", text: "down" })!.silent).toBe(false);
  });
  it("a message about a task links to it", () => {
    expect(build({ kind: "done", text: "Shipped", head: { agent: "Eng", task: "WOR-9", issue: "i" } })!.url).toBe("/#/t/WOR-9");
  });
});
