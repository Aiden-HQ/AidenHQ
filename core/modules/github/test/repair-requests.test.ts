import { expect, test } from "bun:test";
import { repairRequests } from "../src/repair.ts";

const sha = (c: string) => c.repeat(40);
const a = { repo: "o/r", number: 1, head: sha("1"), base: sha("2"), base_ref: "main", entries: [], globs: [] } as never;

test("a merge whose tree is the base's own sends no tree request (GitHub refuses an empty one) and still commits and moves the branch", () => {
  const requests = repairRequests(a, "feature", sha("3"), sha("3"), [], [], "m", "o", "r");
  expect(requests.map((q) => `${q.method} ${q.path}`)).toEqual(["POST /repos/o/r/git/commits", "PATCH /repos/o/r/git/refs/heads/feature"]);
  expect(requests[0]?.body).toMatchObject({ tree: sha("3"), parents: [sha("1"), sha("2")] });
  expect(requests[1]?.body).toMatchObject({ sha: { $ref: "0#/sha" }, force: false });
});

test("a merge with changes sends the tree over the base's before the commit", () => {
  const requests = repairRequests(a, "feature", sha("4"), sha("3"), [{ path: "x", mode: "100644", sha: sha("5") }], [], "m", "o", "r");
  expect(requests.map((q) => `${q.method} ${q.path}`)).toEqual(["POST /repos/o/r/git/trees", "POST /repos/o/r/git/commits", "PATCH /repos/o/r/git/refs/heads/feature"]);
  expect(requests[1]?.body).toMatchObject({ tree: sha("4") });
});
