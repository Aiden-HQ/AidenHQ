import { expect, test } from "bun:test";
import { jira as expected } from "../../../test/fixtures/expected-jira.ts";
import { sourceSuite, withWorld, type SourceSuite } from "../../../test/fixtures/source-suite.ts";
import { until } from "../../../test/until.ts";

import { jira } from "../src/source.ts";
import { jiraVendor, T0 } from "./vendor.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const suite: SourceSuite<ReturnType<typeof jiraVendor>> = {
  module: "jira",
  connection: "jira",
  impl: (now) => jira({ now, paceMs: 0 }),
  vendor: (now) => jiraVendor(now),
  at: T0,
  settings: { jira_url: "https://acme.atlassian.net", history_projects: "QUIET" },
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.changed();
    await w.advance(60 * MIN);
    await w.advance(5 * MIN);
    v.later();
    await w.advance(8 * DAY);
  },
  expected,
};

sourceSuite(suite);

test("a listed project's history is read once, over 365 days, and never runs again", () =>
  withWorld(suite, async (w) => {
    await w.connect();
    await w.settle();
    const keys = async () => (await w.rows("issue")).map((r) => String(r.key));
    expect(await keys()).toContain("QUIET-1");
    expect(await keys()).not.toContain("QUIET-2");
    const scope = (await w.scopes()).find((s) => s.scope === "history:QUIET");
    expect(scope).toMatchObject({ state: "live", next_at: null });
    const before = w.requests.length;
    await w.advance(2 * 60 * MIN);
    expect(w.requests.slice(before).some((r) => String(r.args.jql ?? "").includes('project = "QUIET"'))).toBe(false);
  }, { bulk: true }), 120_000);

const DELETED = "select entity_id from src_jira.change where entity = 'issue' and field = 'deleted' order by entity_id";

test("the weekly reconcile marks what Jira no longer returns as deleted, with change rows", () =>
  withWorld(suite, async (w, v) => {
    v.fill(40);
    await w.connect();
    await w.settle();
    expect((await w.rows("issue")).length).toBe(40);
    v.drop(2);
    await w.advance(8 * DAY);
    expect((await w.rows("issue")).filter((r) => r.deleted === true).map((r) => r.key)).toEqual(["BULK-1", "BULK-2"]);
    expect((await w.w.q(DELETED)).map((r) => r.entity_id)).toEqual(["BULK-1", "BULK-2"]);
  }), 120_000);

test("the reconcile refuses a mass delete: nothing is written and the scope records the error", () =>
  withWorld(suite, async (w, v) => {
    v.fill(40);
    await w.connect();
    await w.settle();
    v.drop(20);
    await w.advance(8 * DAY, { failures: true });
    expect((await w.rows("issue")).filter((r) => r.deleted === true)).toEqual([]);
    expect((await w.scopes()).find((s) => s.scope === "reconcile")?.last_error).toContain("delete check refused: 20 of 40");
  }), 120_000);

test("the changelog queue reads an issue whose updated moved, once", () =>
  withWorld(suite, async (w, v) => {
    v.fill(4);
    await w.connect();
    await w.settle();
    // The queue runs beside the issues scope, so a pass later it holds what the issues scope wrote.
    await w.advance(20 * MIN);
    const reads = (key: string) => w.requests.filter((r) => r.tool === "listJiraIssueChangelogs" && r.args.issueIdOrKey === key).length;
    expect([reads("BULK-1"), reads("BULK-2")]).toEqual([1, 1]);
    v.touch("BULK-1", 5 * MIN);
    await w.advance(20 * MIN);
    await w.advance(20 * MIN);
    expect([reads("BULK-1"), reads("BULK-2")]).toEqual([2, 1]);
  }), 120_000);

test("every call carries the configured site's cloudId, found once a scope", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect(v.cloudless).toEqual([]);
    expect(w.requests.filter((r) => r.tool === "getAccessibleAtlassianResources").length).toBe((await w.scopes()).filter((x) => x.state !== "retired").length);
  }), 120_000);

test("a site the account cannot reach fails loudly", () =>
  withWorld({ ...suite, settings: { ...suite.settings, jira_url: "https://nowhere.atlassian.net" } }, async (w) => {
    await w.connect();
    await w.advance(0, { failures: true }).catch(() => undefined);
    const error = await until("the issues scope records its failure", async () => {
      const e = (await w.scopes()).find((s) => s.scope === "issues")?.last_error;
      return typeof e === "string" && e;
    });
    expect(error).toContain("can't reach https://nowhere.atlassian.net");
    expect(await w.rows("issue")).toEqual([]);
  }), 120_000);

test("an issue whose changelog failed is read again by the next pass", () => {
  let failed = false;
  return withWorld(
    suite,
    async (w, v) => {
      v.fill(3);
      await w.connect();
      await w.settle();
      await w.advance(20 * MIN);
      await w.advance(20 * MIN);
      expect(failed).toBe(true);
      expect((await w.rows("issue_changelog_sync")).map((r) => r.issue_key)).toEqual(["BULK-1", "BULK-2", "BULK-3"]);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "listJiraIssueChangelogs" && args.issueIdOrKey === "BULK-2" && !failed) {
          failed = true;
          throw new Error("rate limited");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a rejected nextPageToken restarts the walk with no gap or duplicate", () => {
  let refusedJql: string | undefined;
  // The refused walk's own next search: a restart from its checkpoint sends the same query with no page token.
  let after: Record<string, unknown> | undefined;
  return withWorld(
    suite,
    async (w, v) => {
      v.fill(120);
      await w.connect();
      await w.settle();
      expect(refusedJql).toBeDefined();
      expect(after).toBeDefined();
      expect(after?.nextPageToken).toBeUndefined();
      expect((await w.rows("issue")).length).toBe(120);
    },
    {
      pin: true,
      wrap: (vendor) => (tool, args) => {
        if (tool === "searchJiraIssuesUsingJql") {
          if (refusedJql === undefined && args.nextPageToken !== undefined && args.view === "full" && typeof args.jql === "string") {
            refusedJql = args.jql;
            throw new Error("The nextPageToken is invalid or has expired");
          }
          if (refusedJql !== undefined && after === undefined && args.jql === refusedJql) after = args;
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);
