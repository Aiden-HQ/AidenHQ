import { expect, test } from "bun:test";
import { account } from "../src/tool.ts";

test("the account selector takes a mailbox address longer than 64 characters", () => {
  expect(account.safeParse(`${"a".repeat(64)}@example.com`).success).toBe(true);
});
