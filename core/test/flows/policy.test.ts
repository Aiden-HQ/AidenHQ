import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, UserId, type Actor, type Authority } from "../../src/kinds/index.ts";
import { admit, authorityOf, isOwnerPrincipal, lowest } from "../../src/policy/index.ts";

const ownerId = UserId.parse(randomUUID());
const attempts = new Map<string, Authority>([["delegated-owner", "owner"], ["delegated-external", "external"]]);
const ctx = {
  userRole: (u: UserId) => (u === ownerId ? ("owner" as const) : ("member" as const)),
  attests: (c: string) => c === "attesting",
  attemptAuthority: (a: AttemptId) => attempts.get(a) ?? "external",
  scheduleAuthority: "owner" as const,
};
const connector = (connection: string): Actor => ({ kind: "connector", connection, externalId: "U1", attestedOwner: true });
const agent = (attempt: string): Actor => ({ kind: "agent", agent: AgentId.parse(randomUUID()), attempt: AttemptId.parse(attempt) });

test("external reply carries no owner authority", () => {
  expect(authorityOf(connector("slack"), ctx)).toBe("external");
  expect(isOwnerPrincipal(connector("slack"), ctx)).toBe(false);
  expect(authorityOf(connector("attesting"), ctx)).toBe("owner");
  expect(authorityOf({ kind: "user", user: UserId.parse(randomUUID()) }, ctx)).toBe("external");
  expect(authorityOf({ kind: "user", user: ownerId }, ctx)).toBe("owner");
  expect(isOwnerPrincipal(agent("delegated-owner"), ctx)).toBe(false);
});

test("mixed batch runs with the lowest authority", () => {
  expect(lowest(["owner", "external"])).toBe("external");
  expect(lowest(["owner", "owner"])).toBe("owner");
  expect(lowest([])).toBe("external");
});

test("delegation carries the delegator's authority", () => {
  expect(authorityOf(agent("delegated-owner"), ctx)).toBe("owner");
  expect(authorityOf(agent("delegated-external"), ctx)).toBe("external");
  const a = AgentId.parse(randomUUID());
  expect(admit({ assignee: a, agent: a, taskStatus: "open", enabled: true })).toEqual({ kind: "admit" });
  for (const bad of [{ assignee: AgentId.parse(randomUUID()) }, { taskStatus: "done" }, { enabled: false }])
    expect(admit({ assignee: a, agent: a, taskStatus: "open", enabled: true, ...bad })).toMatchObject({ code: "stale_authority" });
});
