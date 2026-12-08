import { expect, test } from "bun:test";
import { permalink } from "../src/map.ts";

test("a permalink uses the workspace's own address, or slack.com when none is known", () => {
  expect(permalink("C1", "1700000000.000100", "acme.enterprise.slack.com")).toBe("https://acme.enterprise.slack.com/archives/C1/p1700000000000100");
  expect(permalink("C1", "1700000000.000100", "acme.chat.example.org")).toBe("https://acme.chat.example.org/archives/C1/p1700000000000100");
  expect(permalink("C1", "1700000000.000100")).toBe("https://slack.com/archives/C1/p1700000000000100");
});
