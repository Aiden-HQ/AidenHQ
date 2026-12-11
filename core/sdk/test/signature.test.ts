import { describe, expect, test } from "bun:test";
import { endsSigned, signedFieldsIn, withField } from "../src/index.ts";

const SIG = "Sent by Aria from AidenHQ";

test("a message is signed only when the signature is its own closing paragraph, unquoted", () => {
  expect(endsSigned(SIG, `Hello\n\n${SIG}`)).toBe(true);
  expect(endsSigned(SIG, `${SIG}\n`)).toBe(true);
  expect(endsSigned(SIG, `Hello ${SIG}`)).toBe(false);
  expect(endsSigned(SIG, `Hello\n\n> ${SIG}`)).toBe(false);
  expect(endsSigned(SIG, `<blockquote>Hello\n\n${SIG}`)).toBe(false);
  expect(endsSigned(SIG, "Hello")).toBe(false);
  expect(endsSigned("", "Hello")).toBe(false);
});

describe("signed fields over lists", () => {
  const args = { body: "b", comments: [{ path: "a", body: "x" }, { path: "c", body: "y" }] };
  test("a `[]` path names each list item; a missing list names none", () => {
    expect(signedFieldsIn(args, "body,comments[].body")).toEqual(["body", "comments.0.body", "comments.1.body"]);
    expect(signedFieldsIn({ body: "b" }, "body,comments[].body")).toEqual(["body"]);
  });
  test("withField sets one item and copies only what is on the path", () => {
    const out = withField(args, "comments.1.body", "Y");
    expect(out.comments).toEqual([{ path: "a", body: "x" }, { path: "c", body: "Y" }]);
    expect(args.comments[1]?.body).toBe("y");
    expect(out.comments).not.toBe(args.comments);
  });
});
