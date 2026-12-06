import { expect, test } from "bun:test";
import { commentsEvent } from "../src/events.js";
import { commentSignal, jsonOf, parseHits, parseSelf, ShapeError } from "../src/map.js";

const text = (v: unknown) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

test("an answer that is not the documented shape fails loudly", () => {
  expect(() => parseHits("notion-search", { found: [] })).toThrow(ShapeError);
  expect(() => parseHits("notion-search", { results: [{ title: "x" }] })).toThrow(ShapeError);
  expect(() => parseSelf({ user: { id: "u" } })).toThrow(ShapeError);
  expect(() => jsonOf("notion-search", text("not json"))).toThrow(ShapeError);
  expect(() => jsonOf("notion-search", { content: [], isError: true })).toThrow();
  expect(parseHits("notion-search", { results: [{ id: "p1", title: "Plan", url: "https://n.so/p1", type: "page" }], notices: ["no date sort"] })).toEqual({ hits: [{ id: "p1", type: "page", title: "Plan", url: "https://n.so/p1", edited_at: null }], notices: ["no date sort"] });
});

test("a comment that mentions the owner, or sits in their discussion, is news; a new comment changes the hash", () => {
  const a = commentSignal('<comment by-you="false">hi <mention-user url="user://ABCD-1234"/></comment>', "abcd1234");
  expect([a.mentionsMe, a.ownerIn]).toEqual([true, false]);
  expect(commentSignal('<comment by-you="true">mine</comment>', "abcd1234").ownerIn).toBe(true);
  expect(commentSignal("plain", "abcd1234")).toMatchObject({ mentionsMe: false, ownerIn: false });
  expect(commentSignal("one", "x").hash).not.toBe(commentSignal("one two", "x").hash);
  const e = commentsEvent({ workspaceId: "w1", workspaceName: "Acme", userId: "u", email: "me@example.com" }, { id: "p1", title: "Plan", url: "https://n.so/p1" }, a);
  expect(e).toMatchObject({ connection: "notion", resource: "w1", kind: "comments", labels: ["mentions_me"], object: "page:p1" });
  expect(e.id).toBe(`comments:p1:${a.hash}`);
});
