import type { HostApi } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import type { GitHub } from "../src/client.ts";
import { HttpError } from "../src/client.ts";
import { codehostReads } from "../src/codehost.ts";

// pr_review_runs: what code review's posts left on a pull request, counted only when this install's own identities wrote them.

const run = codehostReads["pr_review_runs"]!.run;
const R = "/repos/acme/api/pulls/7/reviews";
const C = "/repos/acme/api/pulls/7/comments";
const marker = (id: string) => `<!-- aidenhq-review-run: ${id} -->`;
const host = (login: string | null) => ({ host: async () => (login ? { login } : null) }) as unknown as HostApi;
const gh = (lists: Record<string, (page: number) => unknown[]>, user: "fail" | "temporary" | string): GitHub =>
  ({
    get: async (path: string, q?: { page: number }) => {
      if (path === "/user") {
        if (user === "fail") throw new HttpError(403, "Resource not accessible by integration");
        if (user === "temporary") throw new HttpError(502, "GitHub 502 for GET /user: Bad Gateway");
        return { login: user };
      }
      return lists[path]!(q?.page ?? 1);
    },
  }) as unknown as GitHub;
const review = (login: string, body: string, commit = "c1") => ({ user: { login }, body, commit_id: commit });

test("a review or line comment carrying a run marker counts when the App's bot or the sign-in wrote it, not when anyone else did", async () => {
  const lists = {
    [R]: () => [review("aiden[bot]", marker("r-1"), "c1"), review("Octo-Owner", marker("r2"), "c2"), review("someone", marker("r3")), review("aiden[bot]", "no marker")],
    [C]: () => [
      { id: 11, user: { login: "AIDEN[bot]" }, body: `${marker("r-1")}\n<!-- aidenhq-finding: f_1 -->\ntext` },
      { user: { login: "someone" }, body: `${marker("r-1")}\n<!-- aidenhq-finding: f_2 -->` },
      { user: { login: "aiden[bot]" }, body: marker("r-1") },
    ],
  };
  expect(await run({ repo: "acme/api", number: 7 }, { gh: gh(lists, "octo-owner"), ctx: host("aiden[bot]") })).toEqual({
    reviews: [{ run: "r-1", commit: "c1" }, { run: "r2", commit: "c2" }],
    comments: [{ run: "r-1", finding: "f_1", comment: 11 }],
  });
});

test("an App token that cannot read /user still reads with the App's own login", async () => {
  const lists = { [R]: () => [review("aiden[bot]", marker("r1"))], [C]: () => [] };
  expect(await run({ repo: "acme/api", number: 7 }, { gh: gh(lists, "fail"), ctx: host("aiden[bot]") })).toEqual({ reviews: [{ run: "r1", commit: "c1" }], comments: [] });
});

test("a temporary failure to identify the sign-in fails the marker read, never reads as no identity", async () => {
  const lists = { [R]: () => [review("octo-owner", marker("r1"))], [C]: () => [] };
  await expect(run({ repo: "acme/api", number: 7 }, { gh: gh(lists, "temporary"), ctx: host("aiden[bot]") })).rejects.toThrow(/502/);
});

test("every page is read, and more than 30 pages throws instead of answering partly", async () => {
  const filler = Array.from({ length: 100 }, () => review("someone", ""));
  const pages = (last: number) => (p: number) => (p === last ? [review("aiden[bot]", marker("late"))] : filler);
  expect(await run({ repo: "acme/api", number: 7 }, { gh: gh({ [R]: pages(30), [C]: () => [] }, "fail"), ctx: host("aiden[bot]") })).toEqual({ reviews: [{ run: "late", commit: "c1" }], comments: [] });
  await expect(run({ repo: "acme/api", number: 7 }, { gh: gh({ [R]: pages(31), [C]: () => [] }, "fail"), ctx: host("aiden[bot]") })).rejects.toThrow(/more than 30 pages/);
});
