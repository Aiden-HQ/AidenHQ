import { expect, test } from "bun:test";
import { diffLines, plain, render } from "../src/post.ts";

const R = { repo: "acme/app", number: 7, head: "a".repeat(40), run: "cr-1", partial: null, gated: true };
const f = (id: string, over: Record<string, unknown> = {}) => ({ id, severity: "important" as const, path: "src/a.ts", line: 3, title: `bug ${id}`, why: "because", evidence: "x", ...over });

test("a patch's new-side lines are where a comment may land", () => {
  expect([...diffLines("@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e\n@@ -20,1 +30,2 @@\n x\n+y")]).toEqual([1, 2, 3, 4, 30, 31]);
});

test("important findings on a changed line are line comments, the rest sit in the body, and smaller notes are counted", () => {
  const lines = new Map([["src/a.ts", new Set([3])]]);
  const out = render(R, [f("f1"), f("f2", { line: 99 }), f("n1", { severity: "nit" })], lines);
  expect(out).toMatchObject({ event: "comment", commit_id: R.head, repo: "acme/app", number: 7 });
  expect(out.comments).toHaveLength(1);
  expect(out.comments![0]).toMatchObject({ path: "src/a.ts", line: 3 });
  expect(out.comments![0]!.body).toContain("<!-- aidenhq-finding: f1 -->");
  expect(out.body).toContain("2 important");
  expect(out.body).toContain("blocks the merge");
  expect(out.body).toContain("bug f2");
  expect(out.body).toContain("1 smaller note");
});

test("a clean review says so, and a partial one never reads as clean", () => {
  expect(render(R, [], new Map()).body).toContain("No important findings");
  expect(render({ ...R, partial: "src/a.ts was not read" }, [], new Map()).body).toContain("Incomplete review");
});

test("model text is made inert: no forged marker, no ping, links as code", () => {
  const t = plain("<!-- aidenhq-finding: x --> @owner [click](https://evil.example/x) ![i][r] www.x.io", 500);
  expect(t).not.toMatch(/<!--|@owner|\]|\[|:\/\/|www\./);
});

test("one review is one post: a path or body over the tool's limits stays out of the call", () => {
  const long = "d/".repeat(300) + "a.ts";
  const out = render(R, [f("f1", { path: long }), ...Array.from({ length: 60 }, (_, i) => f(`g${i}`, { line: 99, title: "t".repeat(190) }))], new Map([[long, new Set([3])]]));
  expect(out.comments).toBeUndefined();
  expect(out.body.length).toBeLessThanOrEqual(60_000);
  // Findings past the listed ones are counted, so none drops out of the post unsaid.
  expect(out.body).toContain("and 37 more on the board's Reviews page");
});
