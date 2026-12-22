// Read aloud says a reply's words (web/src/speakable.ts), in pieces the speech route takes.
import { expect, it } from "bun:test";
import { pieces, speakable } from "../src/speakable";

it("reads the words, not markdown, code, links' addresses or tables", () => {
  const reply = "## Done\n\nI **merged** [the fix](https://example.com/pr/1) into `main` & checked it. See https://example.com/x\n\n```ts\nconst secret = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- first_item stays\n- _second_";
  expect(speakable(reply)).toBe("Done\nI merged the fix into main & checked it. See\nfirst_item stays\nsecond");
});

it("cuts a long reply at sentence ends, and a run without one at a space", () => {
  expect(pieces("One two. Three four. Five.", 12)).toEqual(["One two.", "Three four.", "Five."]);
  expect(pieces("alpha beta gamma delta", 11)).toEqual(["alpha beta", "gamma delta"]);
  expect(pieces("x".repeat(25), 10).map((p) => p.length)).toEqual([10, 10, 5]);
});
