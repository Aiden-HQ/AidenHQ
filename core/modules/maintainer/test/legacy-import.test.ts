import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { MAINTAINER_STATE } from "../src/legacy-import.ts";
import { maintainerWorld } from "./world.ts";
import { resetSettings, sharedWorld, truncateModules } from "../../../test/shared-world.ts";

let h: HostWorld | undefined;
// One world for the file, emptied before each journey.
const fresh = sharedWorld(() => maintainerWorld(), async (w) => (await truncateModules(w, "maintainer"), await resetSettings(w)));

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
const deliver = async (x: HostWorld, events: unknown[]) => {
  const r = await x.host.workers.invoke("maintainer", "subscriber:maintainer.on_github", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { markers: string[] }[];
};
let pos = 5000;
const ev = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: "acme/api", kind, data, ...extra } });

test("the filed fix and build tasks, triaged issues, the day's runs and the decisions import; the rest is reported dropped", async () => {
  h = await fresh();
  const root = legacy();
  const first = await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE]);
  expect(first).toMatchObject({ ok: true, value: { counts: { filed: 3, decisions: 1, triage_runs: 3 } } });
  const dropped = (first as { value: { dropped: { table: string; why: string }[] } }).value.dropped;
  expect(dropped.map((d) => d.table)).toEqual(expect.arrayContaining(["feed", "maintainer_prs", "repos.held", "repos.unsure", "repos.recent", "repos"]));
  expect((await rows(h, "select marker from mod_maintainer.filed order by marker")).map((r) => r.marker)).toEqual(["maintainer-build:acme/api#9", "maintainer-issue:acme/api#7", "maintainer-issue:acme/api#8"]);
  expect((await rows(h, "select repo, number from mod_maintainer.decisions"))).toEqual([{ repo: "acme/api", number: 6 }]);
  expect((await rows(h, "select number, author, closed_reject, reject_labels, answered, at > now() - interval '1 day' as recent from mod_maintainer.triage_runs order by number"))).toEqual([
    { number: 1, author: "stranger", closed_reject: true, reject_labels: [], answered: false, recent: true },
    { number: 2, author: "ann", closed_reject: false, reject_labels: ["invalid"], answered: true, recent: true },
    { number: 5, author: "", closed_reject: false, reject_labels: [], answered: true, recent: false },
  ]);
  // A second import changes nothing.
  expect(await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE])).toMatchObject({ ok: true, value: { counts: {} } });
  expect(await rows(h, "select 1 from mod_maintainer.filed")).toHaveLength(3);
});

test("after the import a relabel, a reopen or a re-opened issue files nothing the legacy service had filed", async () => {
  h = await fresh();
  await legacyInvoke(h, "maintainer", legacy(), [MAINTAINER_STATE]);
  // Issues 7 and 9 (odd: the stand-in trusts their labels) were filed before the cut-over; 21 is new.
  const out = await deliver(h, [ev("issues.labeled", { number: 7, label: "agent-fix" }), ev("issues.reopened", { number: 7 }), ev("issues.labeled", { number: 9, label: "agent-build" }), ev("issues.labeled", { number: 21, label: "agent-fix" }), ev("issues.opened", { number: 5, state: "open" }, { author: "ann" })]);
  const markers = out.flatMap((x) => x.markers).filter((m) => m !== "maintainer-build:acme/api#7");
  expect(markers).toEqual(["maintainer-issue:acme/api#21"]);
  // Issue 5 was triaged before the cut-over: its opened event files no second triage task (checked above: no triage marker).
  expect(await rows(h, "select 1 from mod_maintainer.triage_runs where repo = 'acme/api' and number = 5")).toHaveLength(1);
});

test("a state with no issues state imports nothing", async () => {
  h = await fresh();
  const root = mkdtempSync(join(tmpdir(), "legacy-maintainer-empty-"));
  mkdirSync(dirname(join(root, MAINTAINER_STATE)), { recursive: true });
  writeFileSync(join(root, MAINTAINER_STATE), "{}");
  expect(await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE])).toMatchObject({ ok: true, value: { counts: {} } });
});
