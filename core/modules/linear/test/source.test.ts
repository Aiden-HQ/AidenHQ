import { expect, test } from "bun:test";
import { linear as expected } from "../../../test/fixtures/expected-linear.ts";
import { checkExpected, sourceSuite, withWorld, type SourceSuite } from "../../../test/fixtures/source-suite.ts";

import { linear } from "../src/source.ts";
import { linearVendor, T0 } from "./vendor.ts";

const MIN = 60_000;
const suite: SourceSuite<ReturnType<typeof linearVendor>> = {
  module: "linear",
  connection: "linear",
  impl: linear,
  vendor: () => linearVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.changed();
    await w.advance(60 * MIN);
    await w.advance(5 * MIN);
  },
  expected,
};

sourceSuite(suite);

test("with bulk ingest off, only what Intake and the people matching need is kept, and its events still flow", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await w.rows("users")).length).toBe(2);
    expect(await w.rows("project")).toEqual([]);
    expect(await w.rows("cycle")).toEqual([]);
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(expected.events);
  }, { bulk: false }), 120_000);

test("a rejected page token restarts the walk with no gap or duplicate", () => {
  let rejected = false;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(rejected).toBe(true);
      expect((await w.rows("issue")).length).toBe(4);
      expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(expected.events);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && args.cursor !== undefined && !rejected) {
          rejected = true;
          throw new Error("Invalid cursor: expired");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a page too large for one read is asked again smaller", () => {
  let refused = 0;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(refused).toBeGreaterThan(0);
      expect((await w.rows("issue")).length).toBe(4);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && Number(args.limit) > 25) {
          refused++;
          throw new Error("oversized: linear.list_issues answered 2000000 bytes, too many for one read");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a recovery walk offers the same events a live read does, for the kernel to publish or keep silent", async () => {
  const vendor = linearVendor(100);
  vendor.changed();
  const host = { tools: { call: async (_c: string, tool: string, args: Record<string, unknown>) => ({ kind: "ok", result: vendor.answer(tool, args) }) }, host: async () => ({ rows: [] }) } as never;
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const impl = linear(() => new Date(iso(60 * MIN)));
  const scope = { scope: "issues", account: "a" } as never;
  const history = await impl.fetch(scope, { since: iso(6 * MIN), until: iso(60 * MIN) }, "history", {}, host);
  const kinds = (p: { items: { events?: { kind: string }[] | undefined }[] }) => new Set(p.items.flatMap((i) => i.events ?? []).map((e) => e.kind));
  expect(kinds(history)).toEqual(new Set(["issue_assigned", "comment"]));
  const live = await impl.fetch(scope, { since: iso(-120 * MIN) }, "live", {}, host);
  expect(kinds(live)).toEqual(new Set(["issue_assigned", "comment"]));
});

test("a session serving only the PascalCase tools, with nested pages, ingests the same rows and events", () =>
  withWorld({ ...suite, vendor: () => linearVendor(2, { tools: "pascal", nestedPage: true }) }, async (w, v) => {
    await suite.play(w, v);
    await checkExpected(w, expected);
  }), 120_000);

test("a session serving only the entity-tool set ingests the same rows and events", () =>
  withWorld({ ...suite, vendor: () => linearVendor(2, { tools: "entity" }) }, async (w, v) => {
    await suite.play(w, v);
    await checkExpected(w, expected);
  }), 120_000);

test("an entity-tool set whose search returns only references hydrates them through RetrieveEntities", () =>
  withWorld({ ...suite, vendor: () => linearVendor(2, { tools: "entity", refs: true }) }, async (w, v) => {
    await suite.play(w, v);
    await checkExpected(w, expected);
  }), 120_000);

const entitiesOf = (v: unknown) => (v as { entities: Record<string, unknown>[] }).entities;
const without = (x: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(x).filter(([k]) => !keys.includes(k)));

test("an entity search issue missing a mapped field is hydrated through RetrieveEntities", async () => {
  const vendor = linearVendor(100, { tools: "entity" });
  vendor.changed();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const issueSelect = (args: Record<string, unknown>) => {
    const sel = args.selectByType as { Issue?: Record<string, unknown> } | undefined;
    return sel?.Issue !== undefined && Object.hasOwn(sel.Issue, "title");
  };
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        const answer = vendor.answer(tool, args);
        if (tool === "SearchEntities" && args.type === "Issue") {
          return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => without(x, ["description", "priority", "project"])) } };
        }
        if (tool === "RetrieveEntities" && issueSelect(args)) {
          return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => ({ ...x, description: "details", priority: "High", project: { name: "Launch" } })) } };
        }
        return { kind: "ok", result: answer };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  const page = await impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN) }, "live", {}, host);
  const rows = page.items.filter((i) => i.table === "issue").map((i) => i.row ?? {});
  expect(rows.find((r) => r.issue_id === "eng-1")).toMatchObject({ description: "details", priority: "High", project: "Launch" });
});

test("an entity search cycle missing its team is hydrated, and a cycle whose team stays unknown is dropped", async () => {
  const vendor = linearVendor(100, { tools: "entity" });
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const cycleSelect = (args: Record<string, unknown>) => (args.selectByType as { Cycle?: unknown } | undefined)?.Cycle !== undefined;
  let withTeam = true;
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        const answer = vendor.answer(tool, args);
        if (tool === "SearchEntities" && args.type === "Team") {
          return { kind: "ok", result: { entities: [...entitiesOf(answer), { id: "t2", key: "OPS", name: "Ops", type: "Team" }] } };
        }
        if (tool === "SearchEntities" && args.type === "Cycle") {
          return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => without(x, ["team"])) } };
        }
        if (tool === "RetrieveEntities" && cycleSelect(args) && !withTeam) {
          return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => without(x, ["team"])) } };
        }
        return { kind: "ok", result: answer };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  const cycles = async () =>
    (await impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN) }, "live", {}, host)).items
      .filter((i) => i.table === "cycle")
      .map((i) => i.row ?? {});
  expect(await cycles()).toEqual([expect.objectContaining({ cycle_id: "cy1", team: "ENG" })]);
  withTeam = false;
  expect(await cycles()).toEqual([]);
});

test("an entity search comment without an issue reference is hydrated, and fails when none is available", async () => {
  const vendor = linearVendor(100, { tools: "entity" });
  vendor.changed();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  let withIssue = true;
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        const answer = vendor.answer(tool, args);
        if (tool === "RetrieveEntities") {
          const wanted = (args.entities as { type?: string }[] | undefined) ?? [];
          const issue = (args.selectByType as { Issue?: Record<string, unknown> } | undefined)?.Issue;
          if (wanted.some((e) => e.type === "Issue") && issue !== undefined && Object.hasOwn(issue, "comments")) {
            return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => without(x, ["comments"])) } };
          }
          if (wanted.some((e) => e.type === "Comment")) {
            return { kind: "ok", result: { ...(answer as object), entities: entitiesOf(answer).map((x) => (withIssue ? { ...x, issueId: "eng-3" } : without(x, ["issueId"]))) } };
          }
        }
        return { kind: "ok", result: answer };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  const comments = async () =>
    (await impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN) }, "live", {}, host)).items
      .filter((i) => i.table === "comment")
      .map((i) => i.row ?? {});
  expect((await comments()).map((c) => [c.comment_id, c.issue_id]).sort()).toEqual([["c0", "eng-3"], ["c1", "eng-3"]]);
  withIssue = false;
  await expect(comments()).rejects.toThrow("has no issue reference");
});

test("a reference tool unavailable under both names skips its table and the issues walk still succeeds", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect(await w.rows("users")).toEqual([]);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await w.rows("comment")).length).toBe(2);
    expect((await w.rows("project")).length).toBe(1);
    expect((await w.rows("cycle")).length).toBe(1);
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(expected.events);
  }, {
    wrap: (vendor) => (tool, args) => {
      if (tool === "list_users" || tool === "ListUsers") throw new Error(`tool ${tool} is not offered`);
      return vendor(tool, args);
    },
  }), 120_000);

test("comments unavailable under both names skip comments and still ingest issues", () =>
  withWorld(suite, async (w, v) => {
    const checkpoint = async () => (await w.w.q("select module_state from core.source_scopes where scope = 'issues'"))[0]?.module_state;
    await suite.play(w, v);
    expect(await w.rows("comment")).toEqual([]);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(["linear:assigned:eng-2:2026-12-06T12:31:00.000Z"]);
    expect((await checkpoint())?.comment_since).toEqual(expect.any(String));
  }, {
    wrap: (vendor) => (tool, args) => {
      if (tool === "list_comments" || tool === "ListComments") throw new Error("unknown tool");
      return vendor(tool, args);
    },
  }), 120_000);

test("a comment outage is checkpointed and the next pass with access reads the missed comments and events back", () => {
  let down = true;
  return withWorld(suite, async (w, v) => {
    const checkpoint = async () => (await w.w.q("select module_state from core.source_scopes where scope = 'issues'"))[0]?.module_state;
    await suite.play(w, v);
    expect(await w.rows("comment")).toEqual([]);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await checkpoint())?.comment_since).toEqual(expect.any(String));
    down = false;
    await w.advance(6 * MIN);
    expect((await w.rows("comment")).length).toBe(2);
    expect((await w.events()).map((e) => String(e.source_id))).toContain("comment:c1");
    expect((await checkpoint())?.comment_since).toBeUndefined();
  }, {
    wrap: (vendor) => (tool, args) => {
      if (down && (tool === "list_comments" || tool === "ListComments")) throw new Error("unknown tool");
      return vendor(tool, args);
    },
  });
}, 120_000);

test("every issue-list name unavailable fails the issues pass", async () => {
  const vendor = linearVendor();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const calls: string[] = [];
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        calls.push(tool);
        if (tool === "list_issues" || tool === "ListIssues" || tool === "SearchEntities") return { kind: "failed", error: `tool ${tool} is not offered` };
        return { kind: "ok", result: vendor.answer(tool, args) };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  await expect(impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN) }, "live", {}, host)).rejects.toThrow("SearchEntities failed: tool SearchEntities is not offered");
  expect(calls).toContain("list_issues");
  expect(calls).toContain("ListIssues");
  expect(calls).toContain("SearchEntities");
});

test("GetCurrentUser reads me when the PascalCase session has no GetUser", async () => {
  const vendor = linearVendor();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const seen = new Map<string, Record<string, unknown>>();
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        seen.set(tool, args);
        if (tool === "get_user") return { kind: "failed", error: "tool get_user is gone upstream, and must say again that it only reads" };
        if (tool === "GetUser") return { kind: "failed", error: "tool GetUser is not offered" };
        if (tool === "GetCurrentUser") return { kind: "ok", result: vendor.answer("get_user", args) };
        return { kind: "ok", result: vendor.answer(tool, args) };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  const page = await impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN) }, "live", {}, host);
  expect(page.done).toBe(true);
  expect(seen.get("GetCurrentUser")).toEqual({});
});

test("auth failures, rate limits and shape errors are not treated as missing tools", async () => {
  const vendor = linearVendor();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const impl = linear(() => new Date(iso(60 * MIN)));
  const scope = { scope: "issues", account: "a" } as never;
  const attempt = async (reply: (tool: string) => Record<string, unknown> | undefined) => {
    const seen: string[] = [];
    const host = {
      tools: {
        call: async (_c: string, tool: string, args: Record<string, unknown>) => {
          seen.push(tool);
          return reply(tool) ?? { kind: "ok", result: vendor.answer(tool, args) };
        },
      },
      host: async () => ({ rows: [] }),
    } as never;
    const err = await impl.fetch(scope, { since: iso(-120 * MIN) }, "live", {}, host).then(() => undefined, (e: unknown) => e);
    return { err, seen };
  };
  const auth = await attempt((t) => (t === "list_users" ? { kind: "failed", error: "401 Unauthorized", unauthorized: true } : undefined));
  expect(String(auth.err)).toContain("list_users failed: 401 Unauthorized");
  expect(auth.seen).not.toContain("ListUsers");
  const limit = await attempt((t) => (t === "list_users" ? { kind: "failed", error: "rate limited", retryAt: 9_999_999_999_999 } : undefined));
  expect(String(limit.err)).toContain("list_users failed: rate limited");
  expect(limit.seen).not.toContain("ListUsers");
  const shape = await attempt((t) => (t === "list_users" ? { kind: "ok", result: { nope: [] } } : undefined));
  expect(String(shape.err)).toContain("no users list in the answer");
  expect(shape.seen).not.toContain("ListUsers");
  const missing = await attempt((t) => (t === "list_users" ? { kind: "failed", error: "user not found" } : undefined));
  expect(String(missing.err)).toContain("list_users failed: user not found");
  expect(missing.seen).not.toContain("ListUsers");
});

test("a refused page cursor is not mistaken for a missing tool", async () => {
  const vendor = linearVendor();
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const calls: string[] = [];
  const host = {
    tools: {
      call: async (_c: string, tool: string, args: Record<string, unknown>) => {
        calls.push(tool);
        if (tool === "list_issues") return { kind: "failed", error: "cursor not found" };
        if (tool === "ListIssues") return { kind: "failed", error: "tool ListIssues is not offered" };
        return { kind: "ok", result: vendor.answer(tool, args) };
      },
    },
    host: async () => ({ rows: [] }),
  } as never;
  const impl = linear(() => new Date(iso(60 * MIN)));
  const err = await impl.fetch({ scope: "issues", account: "a" } as never, { since: iso(-120 * MIN), page: "p1" }, "live", {}, host).then(() => undefined, (e: unknown) => e);
  expect(String(err)).toContain("Linear no longer accepts the page cursor");
  expect(calls).not.toContain("ListIssues");
});
