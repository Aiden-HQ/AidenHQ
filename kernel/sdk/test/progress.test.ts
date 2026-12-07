import { test, expect } from "bun:test";
import { withArg } from "../src/progress.ts";

test("withArg digests an MCP call's arguments none of the naming keys names", () => {
  const label = "apps · person_identity_decide";
  const a = withArg(label, { source: "hubspot", source_user_id: "u1", decision: "link", reason: "same email" });
  const b = withArg(label, { source: "hubspot", source_user_id: "u2", decision: "link", reason: "same email" });
  const again = withArg(label, { reason: "same email", decision: "link", source_user_id: "u1", source: "hubspot" });
  expect(a).toMatch(/^apps · person_identity_decide: [0-9a-f]{8}$/);
  expect(b).not.toBe(a);
  expect(again).toBe(a);
});
