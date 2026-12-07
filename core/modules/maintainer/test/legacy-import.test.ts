import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { MAINTAINER_STATE } from "../src/legacy-import.ts";
import { maintainerWorld } from "./world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("legacy decisions and triage runs import and re-import idempotently", async () => {
  h = await maintainerWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-maintainer-"));
  mkdirSync(dirname(join(root, MAINTAINER_STATE)), { recursive: true });
  const at = Date.parse("2026-12-06T10:00:00Z");
  const issues = {
    repos: {
      "acme/api": {
        fired: [4], decisions: [7, 9], held: [{ number: 8, author: "z", created_at: "2026-12-06T00:00:00Z" }],
        recent: [{ at, author: "eve", issue: 11, reject_labels: ["invalid"], closed_reject: true }, { at, author: "eve", issue: 12, answered: true }, { at, author: "old" }],
        answers: [{ number: 9, comment: 555, at }],
      },
    },
    feed: { after: 40, digest: {} },
  };
  writeFileSync(join(root, MAINTAINER_STATE), JSON.stringify({ maintainer_issues: JSON.stringify(issues), maintainer_prs: JSON.stringify({ repos: { "acme/api": { nudged: { 3: { at: "2026-12-01T00:00:00Z", author_activity_at: "2026-11-20T00:00:00Z" } } } } }) }));
  for (let i = 0; i < 2; i++) {
    const r = await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE]);
    expect(r).toMatchObject({ ok: true, value: { counts: { decisions: 2, triage_runs: 2 }, obligations: [{ legacyRef: "acme/api#9", key: "answer:acme/api#9:555", state: "answer", file: MAINTAINER_STATE }] } });
    expect((r as { value: { dropped: { table: string }[] } }).value.dropped.map((d) => d.table)).toEqual(["maintainer_issues.sets", "maintainer_issues.feed", "maintainer_prs"]);
    expect((await h.db.owner.pool.query("select repo, number from mod_maintainer.decisions order by number")).rows).toEqual([{ repo: "acme/api", number: 7 }, { repo: "acme/api", number: 9 }]);
    const runs = (await h.db.owner.pool.query("select number, author, at, reject_labels, closed_reject, answered from mod_maintainer.triage_runs order by number")).rows;
    expect(runs).toEqual([
      { number: 11, author: "eve", at: new Date(at), reject_labels: ["invalid"], closed_reject: true, answered: false },
      { number: 12, author: "eve", at: new Date(at), reject_labels: [], closed_reject: false, answered: true },
    ]);
  }
});

test("an install that never ran the Maintainer imports nothing", async () => {
  h = await maintainerWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-maintainer-"));
  mkdirSync(dirname(join(root, MAINTAINER_STATE)), { recursive: true });
  writeFileSync(join(root, MAINTAINER_STATE), JSON.stringify({}));
  expect(await legacyInvoke(h, "maintainer", root, [MAINTAINER_STATE])).toMatchObject({ ok: true, value: { counts: { decisions: 0, triage_runs: 0 } } });
});
