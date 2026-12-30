import { expect, test } from "bun:test";
import { refuse } from "../../src/kinds/index.ts";
import { reconcileScopes, sourcesRetention, validateDecl } from "../../src/sources/index.ts";
import { scopesEmpty } from "../../src/store/index.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";
import { testDecl } from "../fixtures/source-world.ts";
import { signIn } from "../board-world.ts";

import { MIN, HOUR, DAY, type S, run, account, duePassOf } from "../fixtures/sources-pass.ts";
test("a reconnect clears a plain failure backoff and polls at once, but never an account pause", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle();
    for (let i = 0; i < 3; i++) {
      v.script.push(() => "throw");
      await duePassOf(s);
    }
    const failing = await s.scope();
    expect(failing.fails).toBe(3);
    expect(new Date(failing.next_at).getTime()).toBeGreaterThan(s.now().getTime() + 2 * MIN);
    const pausedUntil = new Date(s.now().getTime() + 3 * HOUR);
    await s.w.q("update core.source_accounts set paused_until = $1 where source = 'test' and account = 'acct'", [pausedUntil]);
    await s.connect();
    const cleared = await s.scope();
    expect(cleared).toMatchObject({ fails: 0, last_error: null });
    expect(new Date(cleared.next_at).getTime()).toBeLessThanOrEqual(s.now().getTime());
    // The pause is the account's own: the scope is due but nothing is read until it ends.
    expect(new Date((await account(s)).paused_until).getTime()).toBe(pausedUntil.getTime());
    const runs = Number(cleared.runs);
    await s.api.due();
    expect(Number((await s.scope()).runs)).toBe(runs);
  }), 30_000);

test("a history refusal's streak survives the live page that commits before it", () =>
  run({ historyDays: 7, pageSize: 1 }, async (s, v) => {
    const t0 = s.now().getTime();
    for (let d = 1; d <= 4; d++) v.add("c1", `old${d}`, t0 - d * DAY);
    const sso = { cause: "sso" as const, message: "Access to the requested organization (o) is blocked by SAML SSO.", url: "https://github.com/orgs/o/sso" };
    // Every history page is refused; the live page each pass is read first and commits. Its success must not clear the
    // history refusal's run, so the third history refusal trips the bound.
    for (let i = 0; i < 3; i++) v.script.push(() => undefined, () => ({ needsAuthorization: sso }));
    await s.connect();
    await s.idle();
    const duePass = async () => {
      const s0 = await s.scope();
      const due = new Date(s0.next_at).getTime();
      if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
      const before = Number(s0.runs);
      await until("the due pass runs", async () => {
        const cur = await s.scope();
        return Number(cur.runs) > before && cur.live_run === null;
      });
    };
    // The connect pass reads the live page (it commits) and is refused on the history page: one refusal, still at cadence.
    expect((await s.scope()).auth).toMatchObject({ cause: "sso", fails: 1, walk: "history" });
    expect(new Date((await s.scope()).next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // Two refusals are under the bound: the walk keeps its place and the scope keeps polling at its cadence.
    await duePass();
    expect((await s.scope()).auth).toMatchObject({ fails: 2, walk: "history" });
    expect(new Date((await s.scope()).next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
    // The third in a row (no successful history page between) stops the normal cadence.
    await duePass();
    const waiting = await s.scope();
    expect(waiting.state).toBe("history");
    expect(waiting.auth).toMatchObject({ cause: "sso", message: sso.message, url: sso.url, fails: 3, walk: "history" });
    const backoffMs = new Date(waiting.next_at).getTime() - s.now().getTime();
    expect(backoffMs).toBeGreaterThan(29 * MIN);
    expect(backoffMs).toBeLessThan(31 * MIN);
  }), 60_000);

test("a replay on a scope in an authorization wait owes the range and clears the wait once the walk reads", () =>
  run({}, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - 2 * HOUR).toISOString();
    v.add("c1", "old", s.now().getTime() - HOUR);
    await s.w.q(
      `update core.source_scopes set auth = '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/connections?connect=test","fails":3,"walk":"live"}', fails = 3 where scope = 'c1'`,
    );
    // A replay is not the owner's reset of the wait: it owes the range.
    expect(await s.api.replayScope(s.w.ws, "test", "acct", "c1", from)).toMatchObject({ from });
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
    await s.settled();
    const after = await s.scope();
    expect(after.auth).toBeNull();
    expect(await s.events()).toEqual(["acct/message:c1/old"]);
    expect((await s.dispositions()).map((d) => d.outcome)).toContain("resynced");
  }), 60_000);
test("a resync clears a run of refusals still under the bound, so the next refusal is not the third", () =>
  run({ historyDays: 7 }, async (s, v) => {
    v.earliest = s.now().getTime() - DAY;
    v.add("c1", "old", s.now().getTime() - 2 * HOUR);
    await s.connect();
    await s.idle("c1");
    // Two SSO refusals sit on a live scope, under the bound: state still `live`, auth.fails 2, at its normal cadence.
    await s.w.q(
      `update core.source_scopes set state = 'live', auth = '{"cause":"sso","message":"Access blocked by SAML SSO","url":"https://github.com/orgs/o/sso","fails":2,"walk":"live"}', fails = 2 where scope = 'c1'`,
    );
    // The owner fixes the SSO and clicks Resync: the run is cleared, so a later refusal starts the count over. The resync
    // makes the scope due at once, so its next vendor answer (one refusal) is scripted first and that pass is the one awaited.
    const sso = { cause: "sso" as const, message: "Access blocked by SAML SSO", url: "https://github.com/orgs/o/sso" };
    v.script.push(() => ({ needsAuthorization: sso }));
    const before = Number((await s.scope()).runs);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    // One refusal after the owner's fix is the first, not the third: the scope keeps its cadence, no 30-minute backoff.
    const after = await until("the pass after the resync", async () => {
      const r = await s.scope();
      return Number(r.runs) > before && r.live_run === null && r;
    });
    expect(after.auth).toMatchObject({ fails: 1 });
    expect(after.state).not.toBe("needs_authorization");
    expect(new Date(after.next_at).getTime() - s.now().getTime()).toBeLessThan(2 * MIN);
  }), 60_000);

test("removed scope with retire: purge deletes its rows; keep keeps them", () =>
  run({ scopes: [{ scope: "c1", retire: "purge" }, { scope: "c2", retire: "keep" }], bulk: true }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    await s.idle("c2");
    const t = s.now().getTime() + 1000;
    v.add("c1", "p", t);
    v.add("c2", "k", t);
    await s.nextPass("c1");
    await s.nextPass("c2");
    expect(Number((await s.w.q("select count(*) as n from src_test.message"))[0].n)).toBe(2);
    v.scopes = [];
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.w.q("select ts from src_test.message")).map((r) => r.ts)).toEqual(["k"]);
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").length).toBe(2);
  }), 30_000);

test("one pass per scope", () =>
  run({}, async (s) => {
    await s.connect();
    await Promise.all([s.api.due(), s.api.due(), s.api.due()]);
    await s.idle();
    expect(Number((await s.scope()).runs)).toBe(1);
  }), 30_000);

test("bulk ingest toggle", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    await s.connect();
    await s.idle("c1");
    expect(await s.scope("opt")).toBeUndefined();
    v.add("c1", "m", s.now().getTime() + 1000);
    await s.nextPass("c1");
    expect(await s.events()).toEqual(["acct/message:c1/m"]);
    expect(await s.w.q("select * from src_test.users")).toEqual([]);
    s.needs.bulk = true;
    await s.api.reconcile(s.w.ws, "test", "acct");
    await until("the optional scope is walked", async () => {
      const sc = await s.scope("opt");
      return sc?.state === "live" && sc.live_run === null && sc.owed_from === null && sc.resync === null;
    });
    expect((await s.w.q("select user_id, baseline from src_test.users"))).toEqual([{ user_id: "u-old", baseline: true }]);
    expect(await s.events()).toEqual(["acct/message:c1/m"]);
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.w.q("select count(*) as n from src_test.users"))[0].n).toBe("1");
    s.needs.features.delete("intake");
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("c1")).state).toBe("retired");
    // A retirement recorded before the bulk marker: reconcile recovers it from the declaration and the bulk policy.
    await s.w.q("update core.dispositions set detail = detail - 'bulk' where outcome = 'retired'");
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").map((d) => d.detail)).toContainEqual({ purge: false, bulk: true });
  }), 30_000);

test("a resync on a scope retired by bulk restores the connection's bulk intent and re-baselines", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    s.needs.bulk = true;
    await s.connect();
    await s.idle("c1");
    await until("the optional scope is walked", async () => {
      const sc = await s.scope("opt");
      return sc?.state === "live" && sc.live_run === null && sc.owed_from === null && sc.resync === null;
    });
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").map((d) => d.detail)).toContainEqual({ purge: false, bulk: true });
    await s.w.q("delete from src_test.users");
    expect(await s.api.resync(s.w.ws, "test", "acct", "opt")).toBeUndefined();
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    // The fake source's own bulk answer stands in for the connection's column the rebuild just set.
    s.needs.bulk = true;
    await s.api.due();
    await until("the rebuild walk ends", async () => {
      const sc = await s.scope("opt");
      return sc?.state === "live" && sc.live_run === null && sc.owed_from === null && sc.resync === null;
    });
    expect(await s.w.q("select user_id, baseline from src_test.users")).toEqual([{ user_id: "u-old", baseline: true }]);
    // Retiring it again keeps the latest record alone: the earlier retirement is not left behind.
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.dispositions()).filter((d) => d.outcome === "retired").length).toBe(1);
  }), 30_000);

test("a resync on an empty live scope keeps its news boundary, so an item after the last poll is announced", () =>
  run({ cursor: "time", overlapMs: 0 }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    expect(await s.events()).toEqual([]);
    // The item arrives after the poll but before the owner presses Resync: a fresh cursor from now would pass over it.
    v.add("c1", "m-late", s.now().getTime() + 1000);
    s.w.clock.offsetMs += 2000;
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    await s.api.due();
    await until("the late item's event", async () => (await s.events()).includes("acct/message:c1/m-late"));
  }), 30_000);

test("a resync on an empty live scope restores the writes its rebuild needs", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    expect(Number((await s.w.q("select count(*) as n from src_test.users"))[0].n)).toBe(0);
    // `users` is not a table the enabled feature requires, so bulk-off would discard it from the history walk.
    const at = s.now().getTime() - DAY;
    v.items.push({ id: "u-old", at, scope: "c1", seq: ++v.seq, item: { at: new Date(at).toISOString(), table: "users", row: { user_id: "u-old", handle: null } } });
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    // The fake source's own bulk answer stands in for the connection's column the rebuild just set.
    s.needs.bulk = true;
    await s.api.due();
    await until("the rebuild walk ends", async () => (await s.scope())?.state === "live" && (await s.scope()).live_run === null);
    expect(await s.w.q("select user_id from src_test.users")).toEqual([{ user_id: "u-old" }]);
  }), 30_000);

test("a resync on an absent scope names the missing bulk or coverage state, and once the settings declare it creates and walks it", () =>
  run(
    {
      historyDays: 7,
      scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"], historyDays: 0 }],
      coverage: { settings: [{ key: "acct_orgs", title: "Synced organizations" }, { key: "acct_coverage", title: "Warehouse coverage" }] },
    },
    async (s, v) => {
      await s.connect();
      await s.idle("feed");
      // Bulk ingest is off: the missing scope explains the switch rather than answering a bare unknown scope.
      const off = await s.api.resync(s.w.ws, "test", "acct", "org:acme");
      const offWhy = off && "why" in off ? off.why : "";
      expect(off).toMatchObject({ kind: "refused", code: "unknown_scope" });
      expect(offWhy).toContain('"Keep a saved copy"');
      expect(offWhy).toContain("#/agents/modules/test/settings");
      // An agent reads it too: nothing in it asks for a repair.
      expect(offWhy).toContain("the owner's choice, not a fault");
      expect(offWhy).not.toMatch(/turn it on|set acct_/);
      // Keep a saved copy is on, but the source still declares no such scope under its current settings.
      s.needs.bulk = true;
      await s.w.q("update core.connections set bulk_ingest = true where name = 'test'");
      const absent = await s.api.resync(s.w.ws, "test", "acct", "org:acme");
      const absentWhy = absent && "why" in absent ? absent.why : "";
      expect(absent).toMatchObject({ kind: "refused", code: "unknown_scope" });
      expect(absentWhy).toContain("declares no such scope");
      expect(absentWhy).toContain('"Synced organizations" and "Warehouse coverage"');
      expect(absentWhy).not.toContain("not a fault");
      // The settings now declare the scope: resync reconciles it at once and re-baselines it, walking history.
      const at = s.now().getTime() - DAY;
      v.add("org:acme", "m-old", at);
      v.scopes.push({ scope: "org:acme", retire: "keep", historyDays: 7 });
      expect(await s.api.resync(s.w.ws, "test", "acct", "org:acme")).toBeUndefined();
      expect(await s.scope("org:acme")).toMatchObject({ state: "history" });
      await s.api.due();
      await until("the new scope's history walk ends", async () => (await s.scope("org:acme"))?.state === "live" && (await s.scope("org:acme")).live_run === null);
      expect(await s.w.q("select ts from src_test.message where channel_id = 'org:acme'")).toEqual([{ ts: "m-old" }]);
    },
  ), 30_000);

test("a resync of an absent scope declares only that scope and leaves other scopes' retirement and rows alone", () =>
  run(
    { scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"] }, { scope: "gone", retire: "purge" }] },
    async (s, v) => {
      s.needs.bulk = true;
      await s.connect();
      await s.idle("feed");
      await s.idle("gone");
      v.add("gone", "m-keep", s.now().getTime() + 1000);
      await s.nextPass("gone");
      expect(await s.w.q("select ts from src_test.message where channel_id = 'gone'")).toEqual([{ ts: "m-keep" }]);
      // The vendor no longer lists `gone`, which a full reconcile would retire and purge. The settings now declare `org:acme`.
      v.scopes = [
        { scope: "feed", retire: "keep", requiredBy: ["intake"], historyDays: 0 },
        { scope: "org:acme", retire: "keep", historyDays: 7 },
      ];
      v.add("org:acme", "m-old", s.now().getTime() - DAY);
      expect(await s.api.resync(s.w.ws, "test", "acct", "org:acme")).toBeUndefined();
      // Only the requested scope was declared: `gone` stays live with its rows until the account's next full reconcile.
      expect((await s.scope("gone")).state).toBe("live");
      expect(await s.w.q("select ts from src_test.message where channel_id = 'gone'")).toEqual([{ ts: "m-keep" }]);
      expect(await s.scope("org:acme")).toMatchObject({ state: "history" });
      await s.api.due();
      await until("the new scope's history walk ends", async () => (await s.scope("org:acme"))?.state === "live" && (await s.scope("org:acme")).live_run === null);
      await s.api.reconcile(s.w.ws, "test", "acct");
      expect((await s.scope("gone")).state).toBe("retired");
      expect(await s.w.q("select ts from src_test.message where channel_id = 'gone'")).toEqual([]);
    },
  ), 30_000);

test("two scoped reconciles of different scopes do not coalesce", () =>
  run(
    { historyDays: 7, scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"] }] },
    async (s, v) => {
      s.needs.bulk = true;
      await s.w.q("update core.connections set bulk_ingest = true where name = 'test'");
      await s.connect();
      await s.idle("feed");
      v.scopes.push({ scope: "org:a", retire: "keep", historyDays: 7 }, { scope: "org:b", retire: "keep", historyDays: 7 });
      const decl = validateDecl(testDecl({ historyDays: 7 }));
      const src = { module: "test", connection: "test", decl, listen: false, reads: [] };
      const deps = {
        store: s.w.core.store,
        calls: v.calls,
        needs: { bulkIngest: async () => s.needs.bulk, enabled: async () => ({ features: [...s.needs.features], appSources: [] }) },
        now: s.now,
        attests: () => false,
        source: () => src,
        loaded: () => [src],
      };
      const a = reconcileScopes(deps, s.w.ws, "test", "acct", { scope: "org:a" });
      const b = reconcileScopes(deps, s.w.ws, "test", "acct", { scope: "org:b" });
      await Promise.all([a, b]);
      expect(await s.scope("org:a")).toMatchObject({ state: "starting" });
      expect(await s.scope("org:b")).toMatchObject({ state: "starting" });
    },
  ), 30_000);

// The Board's own routes over this world (it runs the real Board on its listener): the sources listing (with the scope probe the
// runtime hands it) and the Resync route, as the signed-in owner's page calls them.
const BOARD = "http://board.test";
async function boardApi(s: S) {
  const url = s.w.core.http?.url ?? "";
  const cookie = await signIn(s.w, url);
  return {
    listing: async () => ((await (await fetch(`${url}/api/connections/sources`, { headers: { cookie } })).json()) as { sources: { scope: string; resync: boolean }[] }).sources,
    resync: async (scope: string) => (await fetch(`${url}/api/sources/test/acct/${scope}/resync`, { method: "POST", headers: { cookie, origin: BOARD, "content-type": "application/json" }, body: "{}" })).json(),
  };
}

test("Board Resync rebuilds an emptied scope beside a full sibling (the scope's own rows decide, not the source's)", () =>
  run(
    {
      historyDays: 7,
      origin: BOARD,
      scopes: [
        { scope: "c1", retire: "keep", requiredBy: ["intake"] },
        { scope: "c2", retire: "keep", requiredBy: ["intake"] },
      ],
    },
    async (s, v) => {
      const at = s.now().getTime() - DAY;
      v.add("c1", "m-c1", at);
      v.add("c2", "m-c2", at);
      await s.connect();
      await s.idle("c1");
      await s.idle("c2");
      await until("both scopes hold their rows", async () => (await s.w.q("select count(*) as n from src_test.message"))[0].n === "2");
      // A writer fix empties both scopes' tables. The first resync's history walk puts only its own rows back.
      await s.w.q("delete from src_test.message");
      expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
      s.needs.bulk = true;
      await s.api.due();
      await until("c1's rebuild walk ends", async () => (await s.scope("c1"))?.state === "live" && (await s.scope("c1")).live_run === null);
      expect((await s.w.q("select count(*) as n from src_test.message where channel_id = 'c1'"))[0].n).toBe("1");
      // c2 lost its rows too: the rows c1 put back in the same table must not answer emptiness for c2.
      // The Board offers Resync on c2 (its own rows are gone) and not on c1, and its route rebuilds it.
      const b = await boardApi(s);
      expect(await b.listing()).toEqual([expect.objectContaining({ scope: "c1", resync: false }), expect.objectContaining({ scope: "c2", resync: true })]);
      expect(await b.resync("c2")).toEqual({ ok: true });
      expect((await s.scope("c2")).state).toBe("history");
      await s.api.due();
      await until("c2's rebuild walk ends", async () => (await s.scope("c2"))?.state === "live" && (await s.scope("c2")).live_run === null);
      expect((await s.w.q("select count(*) as n from src_test.message where channel_id = 'c2'"))[0].n).toBe("1");
    },
  ), 30_000);

test("the Board's sources listing names a connected source with no warehouse coverage yet, and clears it once a history scope exists", () =>
  run(
    {
      origin: BOARD,
      historyDays: 0,
      coverage: { settings: [{ key: "acct_orgs", title: "Synced organizations" }, { key: "acct_coverage", title: "Warehouse coverage" }] },
      scopes: [{ scope: "feed", retire: "keep", requiredBy: ["intake"] }],
    },
    async (s) => {
      await s.connect();
      await s.idle("feed");
      const url = s.w.core.http?.url ?? "";
      const cookie = await signIn(s.w, url);
      const read = async () => (await (await fetch(`${url}/api/connections/sources`, { headers: { cookie } })).json()) as { sources: { scope: string }[]; missingCoverage: unknown[] };
      expect(await read()).toMatchObject({
        sources: [expect.objectContaining({ scope: "feed" })],
        missingCoverage: [{ source: "test", module: "test", connection: "test", bulkIngest: false, settings: [{ key: "acct_orgs", title: "Synced organizations" }, { key: "acct_coverage", title: "Warehouse coverage" }] }],
      });
      await s.w.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, next_at) values ($1, 'test', 'acct', 'org:acme', 'live', 'keep', '{}', now(), 7, 60000, now())", [s.w.ws]);
      expect((await read()).missingCoverage).toEqual([]);
      // A retired scope cannot copy history now: the note returns.
      await s.w.q("update core.source_scopes set state = 'retired', retired_at = now() where scope = 'org:acme'");
      expect((await read()).missingCoverage).toHaveLength(1);
    },
  ), 30_000);

test("a resync of a starting scope keeps its owed range for the recovery walk", () =>
  run({ historyDays: 7 }, async (s, v) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - HOUR).toISOString();
    v.add("c1", "m-owed", s.now().getTime() - 30 * MIN);
    await s.w.q("update core.source_scopes set state = 'starting', live = null, live_since = null, history = null, resync = null, covered_to = null, owed_from = $1, next_at = now() where scope = 'c1'", [from]);
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
    await s.settled();
    expect(await s.events()).toContain("acct/message:c1/m-owed");
  }), 30_000);

test("a scope probe never compares a non-text scope column, and a column that is not keyed by scheduler scopes counts as data", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    // Jira keys its sprint tables by an integer board id while its scheduler scopes are `issues` and `boards`.
    const pool = s.w.db.owner.pool;
    await pool.query("create table src_test.sprint (workspace_id uuid not null, board_id integer not null)");
    const probe = async (scopes: string[], tables: Parameters<typeof scopesEmpty>[4]) => Object.fromEntries((await scopesEmpty(pool, s.w.ws, "test", scopes, tables)).empty);
    const sprint = { name: "sprint", scope: "board_id", cols: { board_id: "integer" } };
    const message = { name: "message", scope: "channel_id", cols: { channel_id: "text" } };
    // No table answers per scope: the whole source is asked, so any row in any data table counts.
    expect(await probe(["c1"], [sprint])).toEqual({ c1: true });
    await pool.query("insert into src_test.sprint (workspace_id, board_id) values ($1, 7)", [s.w.ws]);
    expect(await probe(["c1"], [sprint])).toEqual({ c1: false });
    // Beside a table keyed by scheduler scopes (message.channel_id), the unkeyed rows are not data for a scope: c1 is gone, c2 is not.
    await pool.query("insert into src_test.message (workspace_id, channel_id, ts, sent_at, deleted, baseline) values ($1, 'c2', 'm1', now(), false, false)", [s.w.ws]);
    await pool.query("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms) values ($1, 'test', 'acct', 'c2', 'live', 'keep', now(), '{}', 0, 60000) on conflict do nothing", [s.w.ws]);
    expect(await probe(["c1", "c2"], [sprint, message])).toEqual({ c1: true, c2: false });
    // Every scope's rows gone while a shared table still holds some: the scoped table is empty, so the scopes are gone.
    await pool.query("delete from src_test.message");
    expect(await probe(["c1", "c2"], [sprint, message])).toEqual({ c1: true, c2: true });
  }), 30_000);

test("a gap resync commits its bulk restore and its debt under one claim check", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    const from = new Date(s.now().getTime() - 60_000).toISOString();
    const to = new Date(s.now().getTime()).toISOString();
    await s.w.q(
      `insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, detail, source, account, scope)
       values ($1, 'source', 'test/acct/c1', 'window_expired', 'gone', $2, 'test', 'acct', 'c1')`,
      [s.w.ws, JSON.stringify({ from, to })],
    );
    // The grant goes after the restore's own check: the debt and the restore are one transaction, checked once, so a
    // claim that would refuse the second cannot leave the connection's bulk ingest on without the debt.
    let checks = 0;
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1", {
      claim: async () => (++checks > 1 ? refuse("not_granted", "the settler's grant is gone") : undefined),
    })).toBeUndefined();
    expect(checks).toBe(1);
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(true);
    expect(new Date((await s.scope()).owed_from).toISOString()).toBe(from);
  }), 30_000);

test("a resync on a scope with a pass in flight is refused", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    await s.w.q("update core.source_scopes set live_run = 'running' where source = 'test' and scope = 'c1'");
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toMatchObject({ code: "superseded" });
    await s.w.q("update core.source_scopes set live_run = null where source = 'test' and scope = 'c1'");
  }), 30_000);

test("a resync on a retired scope the source no longer declares leaves bulk ingest off", () =>
  run({ scopes: [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }, { scope: "opt", retire: "purge", historyDays: 3 }] }, async (s, v) => {
    const t0 = s.now().getTime();
    v.add("opt", "u-old", t0 - DAY, "old");
    s.needs.bulk = true;
    await s.connect();
    await s.idle("c1");
    await until("the optional scope is walked", async () => {
      const sc = await s.scope("opt");
      return sc?.state === "live" && sc.live_run === null && sc.owed_from === null && sc.resync === null;
    });
    s.needs.bulk = false;
    await s.api.reconcile(s.w.ws, "test", "acct");
    expect((await s.scope("opt")).state).toBe("retired");
    // The owner removes the repository from warehouse coverage: the source stops declaring the scope, and its old
    // retirement record still says the bulk rule dropped it.
    v.scopes = [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }];
    expect(await s.api.resync(s.w.ws, "test", "acct", "opt")).toMatchObject({ code: "not_declared" });
    expect((await s.scope("opt")).state).toBe("retired");
    expect((await s.w.q("select bulk_ingest from core.connections where name = 'test'"))[0].bulk_ingest).toBe(false);
  }), 30_000);

test("an empty resync that keeps its live cursor keeps its repair checkpoints", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    // A prior committed high-water mark, as a live page of items would have left.
    await s.w.q("update core.source_scopes set high_committed = now() where scope = 'c1'");
    const before = await s.scope();
    expect(before.live).not.toBeNull();
    expect(before.covered_to).not.toBeNull();
    expect(before.high_committed).not.toBeNull();
    expect(await s.api.resync(s.w.ws, "test", "acct", "c1")).toBeUndefined();
    const after = await s.scope();
    expect(after.live).toEqual(before.live);
    expect(after.covered_to).toEqual(before.covered_to);
    expect(after.high_committed).toEqual(before.high_committed);
  }), 30_000);

test("a resync that restores bulk takes the event head before the scope row", () =>
  run({ historyDays: 7 }, async (s) => {
    await s.connect();
    await s.idle("c1");
    const ws = s.w.ws;
    let resyncing: Promise<unknown> | undefined;
    let waiting: { scope: boolean } | undefined;
    await s.w.db.owner.tx(async (tx) => {
      await tx.query("insert into events.heads (workspace_id) values ($1) on conflict do nothing", [ws]);
      await tx.query("select 1 from events.heads where workspace_id = $1 for update", [ws]);
      resyncing = s.api.resync(ws, "test", "acct", "c1");
      // The resync is the waiter that has locked the connection's row. Its own locks are read, not the scope row's: a due pass may hold that a moment.
      waiting = await until("the resync waits on the event head", async () => {
        const locked = (table: string) => `exists (select 1 from pg_locks l where l.pid = a.pid and l.relation = '${table}'::regclass and l.mode in ('RowShareLock', 'RowExclusiveLock'))`;
        const { rows } = await s.w.db.owner.pool.query(
          `select ${locked("core.source_scopes")} as scope from pg_stat_activity a
           where a.datname = current_database() and a.wait_event_type = 'Lock' and a.query like '%events.heads%' and ${locked("core.connections")} limit 1`,
        );
        return rows[0] ? { scope: rows[0].scope === true } : undefined;
      });
    });
    expect(waiting).toEqual({ scope: false });
    expect(await resyncing).toBeUndefined();
  }), 30_000);

test("retention keeps a scope's retirement record, so its reason and bulk intent stay readable", () =>
  run({}, async (s) => {
    // Aged by the clock that stamps the rows, the database's: the kernel's stands far ahead here.
    const old = new Date(Date.now() - 63 * DAY);
    await s.w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.dispositions (workspace_id, at, subject_kind, subject, outcome, why, detail) values ($1, $2, 'source', 'test:acct:opt', 'retired', 'bulk ingest is off', '{\"bulk\":true}')", [s.w.ws, old]);
      await tx.query("insert into core.dispositions (workspace_id, at, subject_kind, subject, outcome, why) values ($1, $2, 'source', 'test:acct:opt', 'refused', 'an old refusal')", [s.w.ws, old]);
      await tx.query("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why) values ($1, 'source', 'test:acct:opt', 'repaired', 'just now')", [s.w.ws]);
    });
    await sourcesRetention({ store: s.w.core.store, now: () => new Date(Date.now() + 400 * DAY) });
    expect((await s.dispositions()).map((d) => [d.outcome, d.detail])).toEqual([["retired", { bulk: true }], ["repaired", {}]]);
  }), 30_000);
