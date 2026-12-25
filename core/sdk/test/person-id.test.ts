import { expect, test } from "bun:test";
import { subOf, testSubOf } from "../src/person-id.ts";

test("a person's id never changes: apps and Primer keep it", () => {
  expect(subOf(" Owner@Example.com ")).toBe("u_6wZ9oiVAxsxMPHDjFQoOK_");
  expect(subOf("owner@example.com")).toBe("u_6wZ9oiVAxsxMPHDjFQoOK_");
  expect(testSubOf("owner@example.com")).toBe("u_2mZ1Vq70EnnUXvYQjpJGUx");
});
