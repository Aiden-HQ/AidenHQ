import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { MAINTAINER_STATE } from "../src/legacy-import.ts";
import { maintainerWorld } from "./world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";

let h: HostWorld | undefined;
// One world for the file, emptied before each journey.
const fresh = sharedWorld(() => maintainerWorld());

const NOW = Date.now();
// A synthetic state.json (neutral names): both values are JSON strings, as the legacy key-value store kept them.
function legacy(): string {
  const root = mkdtempSync(join(tmpdir(), "legacy-maintainer-"));
  mkdirSync(dirname(join(root, MAINTAINER_STATE)), { recursive: true });
  const issues = {
    repos: {
      "acme/api": {
        cursor: 41,
        triage_cursor: 40,
        fired: [7, 8],
        built: [9],
        noted: [3],
        triaged: [1, 2, 5],
        featured: [4],
        decisions: [6],
        held: [{ number: 12, author: "stranger", created_at: "2026-12-01T00:00:00Z" }],
        unsure: [13],
        recent: [
          { at: NOW - 3_600_000, author: "Stranger", issue: 1, closed_reject: true },
          { at: NOW - 1_000, author: "Ann", issue: 2, reject_labels: ["Invalid"], answered: true },
          { at: NOW - 1_000, author: "ghost" },
        ],
      },
      "acme/web": "not a repo entry",
    },
    feed: { seq: 99 },
  };
  writeFileSync(join(root, MAINTAINER_STATE), JSON.stringify({ maintainer_issues: JSON.stringify(issues), maintainer_prs: JSON.stringify({ at: NOW, repos: { "acme/api": { nudged: { 20: { at: "2026-11-30T00:00:00Z", author_activity_at: "2026-11-01T00:00:00Z" } } } } }) }));
  return root;
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
test("the triaged issues, the day's runs and the decisions import; filed tasks are counted, and the rest is reported dropped", async () => {
  h = await fresh();
  const root = legacy();
  const first = await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE]);
  expect(first).toMatchObject({ ok: true, value: { counts: { filed: { read: 3, carried: 0 }, decisions: { read: 1, carried: 1 } } } });
  const dropped = (first as { value: { dropped: { table: string; why: string }[] } }).value.dropped;
  expect(dropped.map((d) => d.table)).toEqual(expect.arrayContaining(["feed", "maintainer_prs", "repos.held", "repos.unsure", "repos.recent", "repos"]));
  expect((await rows(h, "select repo, number from mod_maintainer.decisions"))).toEqual([{ repo: "acme/api", number: 6 }]);
  expect((await rows(h, "select number, author, closed_reject, reject_labels, answered, at > now() - interval '1 day' as recent from mod_maintainer.triage_runs order by number"))).toEqual([
    { number: 1, author: "stranger", closed_reject: true, reject_labels: [], answered: false, recent: true },
    { number: 2, author: "ann", closed_reject: false, reject_labels: ["invalid"], answered: true, recent: true },
  ]);
  // A triaged issue with no run of the last day is looked at as of the import: the sweep files it again only once it changes.
  expect((await rows(h, "select number, updated_at like '____-__-__T__:__:__Z' as github_form from mod_maintainer.seen"))).toEqual([{ number: 5, github_form: true }]);
  // A second import changes nothing.
  expect(await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE])).toMatchObject({ ok: true, value: { counts: {} } });
});

test("a state with no issues state imports nothing", async () => {
  h = await fresh();
  const root = mkdtempSync(join(tmpdir(), "legacy-maintainer-empty-"));
  mkdirSync(dirname(join(root, MAINTAINER_STATE)), { recursive: true });
  writeFileSync(join(root, MAINTAINER_STATE), "{}");
  expect(await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE])).toMatchObject({ ok: true, value: { counts: {} } });
});
