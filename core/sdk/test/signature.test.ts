import { expect, test } from "bun:test";
import { endsSigned } from "../src/index.ts";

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
