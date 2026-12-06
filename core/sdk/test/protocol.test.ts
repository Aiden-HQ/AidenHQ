import { expect, test } from "bun:test";
import { encode, lineReader, MAX_LINE, Response } from "../src/index.ts";

const reader = () => {
  const lines: string[] = [];
  let tooLong = 0;
  return { lines, tooLong: () => tooLong, feed: lineReader((l) => lines.push(l), () => tooLong++) };
};

test("lines split across chunks arrive whole, multibyte text included", () => {
  const r = reader();
  const bytes = Buffer.from('{"a":"héllo"}\n{"b":1}\n');
  r.feed(bytes.subarray(0, 8));
  r.feed(bytes.subarray(8));
  expect(r.lines).toEqual(['{"a":"héllo"}', '{"b":1}']);
});

test("an over-limit line is refused before dispatch, counted in bytes", () => {
  const r = reader();
  r.feed(`${"é".repeat(MAX_LINE / 2)}x\n`);
  expect([r.lines.length, r.tooLong()]).toEqual([0, 1]);
  r.feed('{"after":1}\n');
  expect(r.lines.length).toBe(0);
});

test("a line fed one byte at a time arrives whole", () => {
  const r = reader();
  for (const b of Buffer.from('{"many":"chunks ü"}\n')) r.feed(Uint8Array.of(b));
  expect(r.lines).toEqual(['{"many":"chunks ü"}']);
});

test("a success with no value still carries a result", () => {
  const line = encode({ jsonrpc: "2.0", id: 1, result: undefined });
  expect(Response.safeParse(JSON.parse(line)).success).toBe(true);
});
