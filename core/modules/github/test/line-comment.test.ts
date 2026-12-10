import { expect, test } from "bun:test";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";

// github_pr_line_comment through the module's real worker and the executor's plan check: a line comment and a comment on the
// whole file each pass their signed contract, and the request GitHub gets is the shape it documents. Synthetic data only.

let g: GithubWorld | undefined;
const pool = sharedGithub();
const HEAD = "a".repeat(40);
const sent = (w: GithubWorld) => w.vendor.seen.filter((r: Seen) => r.method !== "GET").map((r) => ({ path: r.path.split("?")[0], body: JSON.parse(r.body.toString("utf8") || "null") }));

test("a line comment sits on the head's line; one with no line sits on the whole file; a range needs its line", async () => {
  g = await pool("wlinecm");
  expect(await g.call("github_pr_line_comment", { repo: "acme/api", number: 7, commit_id: HEAD, path: "src/a.ts", line: 3, body: "on a line" })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_pr_line_comment", { repo: "acme/api", number: 7, commit_id: HEAD, path: "src/a.ts", body: "on the file" })).toMatchObject({ kind: "ok" });
  expect(await g.call("github_pr_line_comment", { repo: "acme/api", number: 7, commit_id: HEAD, path: "src/a.ts", end_line: 4, body: "a range" })).toMatchObject({ kind: "refused", why: expect.stringContaining("end_line needs line") });
  expect(sent(g)).toEqual([
    { path: "/repos/acme/api/pulls/7/comments", body: { commit_id: HEAD, path: "src/a.ts", subject_type: "line", line: 3, side: "RIGHT", body: expect.stringContaining("on a line") } },
    { path: "/repos/acme/api/pulls/7/comments", body: { commit_id: HEAD, path: "src/a.ts", subject_type: "file", body: expect.stringContaining("on the file") } },
  ]);
});
