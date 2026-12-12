import { SourceDecl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { accountsHandler, type LoadedSource, type SignedIn, type SourcesDeps } from "../../src/sources/index.ts";
import type { WorkspaceId } from "../../src/kinds/index.ts";
import { world } from "../fixture.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { hostSources } from "../../src/runtime/index.ts";
import { memVault, sourcesDb, testDecl } from "../fixtures/source-world.ts";

// What the test's own deps say of a source's needs. The world's runner reconciles every account's scopes on its own (its first
// pass can land after a test inserted its rows), so it reads the same needs, or it retires the scope this declares as unneeded.
const NEEDS = { bulkIngest: async () => true, enabled: async () => ({ features: [] as string[], appSources: [] as string[] }) };

// One account sync as the engine runs it (the handler `spawnAccountsSync` queues): the source's connection, and the account whose
// sign-in was just saved, if any.
const sync = (deps: SourcesDeps, ws: WorkspaceId, signedIn: SignedIn, account?: string) =>
  accountsHandler(deps, signedIn).run({ ws, connection: "test", ...(account === undefined ? {} : { account }) }, { step: async (_name: string, fn: () => Promise<unknown>) => fn() } as never, undefined as never);

// More account syncs at once than the store's pool holds connections (pg's default, 10): each must finish, and the
// source's accounts end as one connected account.
test("more concurrent account syncs than pooled connections all finish", async () => {
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 2, now: () => new Date() });
  const decl = testDecl({ historyDays: 0 });
  const w = await world({ sources: { loaded: [{ module: "test", connection: "test", decl }], calls: vendor.calls, vault: memVault() }, sourceNeeds: NEEDS });
  try {
    const src: LoadedSource = { module: "test", connection: "test", decl: SourceDecl.parse(decl), listen: false, reads: [] };
    const deps: SourcesDeps = {
      store: w.core.store,
      calls: vendor.calls,
      needs: NEEDS,
      now: () => new Date(),
      attests: () => false,
      source: (n) => (n === src.decl.name ? src : undefined),
      loaded: () => [src],
    };
    const syncs = Array.from({ length: 25 }, () => sync(deps, w.ws, async () => ["acct"]));
    const done = await Promise.race([Promise.all(syncs).then(() => "done"), Bun.sleep(30_000).then(() => "stuck")]);
    expect(done).toBe("done");
    expect(await w.q("select account, disconnected_at is null as on from core.source_accounts where workspace_id = $1", [w.ws])).toEqual([{ account: "acct", on: true }]);
  } finally {
    await w.close();
  }
}, 60_000);

// A scope waiting on the owner to authorize it clears only when the account it reads is the one a saved sign-in named:
// the start-up sync of every account (no account named) and another account's sign-in are not proof its credential changed.
test("a saved sign-in clears a backoff only for the account it names", async () => {
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 2, now: () => new Date() });
  const decl = testDecl({ historyDays: 0 });
  const w = await world({ sources: { loaded: [{ module: "test", connection: "test", decl }], calls: vendor.calls, vault: memVault() }, sourceNeeds: NEEDS });
  try {
    const src: LoadedSource = { module: "test", connection: "test", decl: SourceDecl.parse(decl), listen: false, reads: [] };
    const deps: SourcesDeps = {
      store: w.core.store,
      calls: vendor.calls,
      needs: NEEDS,
      now: () => new Date(),
      attests: () => false,
      source: (n) => (n === src.decl.name ? src : undefined),
      loaded: () => [src],
    };
    // Two connected accounts, both waiting on the owner: one refusal past the bound.
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
      for (const account of ["acct", "other"]) {
        await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'test', $2, now())", [w.ws, account]);
        await tx.query(
          `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at, auth)
           values ($1, 'test', $2, 'c1', 'needs_authorization', 'keep', '{"kind":"time","high":"2026-01-01T00:00:00.000Z"}', now(), 0, 60000, 3, 'Bad credentials',
                   now() + interval '30 minutes', '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/connections?connect=test","fails":3,"walk":"live"}')`,
          [w.ws, account],
        );
      }
    });
    const state = async (account: string) => (await w.q("select state, auth, next_at from core.source_scopes where account = $1", [account]))[0];
    // The start-up sync: both accounts are signed in, neither was named by an event, so both keep waiting.
    await sync(deps, w.ws, async () => ["acct", "other"]);
    expect((await state("acct")).state).toBe("needs_authorization");
    expect((await state("other")).state).toBe("needs_authorization");
    // A saved sign-in for one account clears that one's wait only.
    await sync(deps, w.ws, async () => ["acct", "other"], "other");
    expect((await state("acct")).state).toBe("needs_authorization");
    expect((await state("other")).state).toBe("live");
    expect((await state("other")).auth).toBeNull();
  } finally {
    await w.close();
  }
}, 60_000);

// A saved sign-in after two refusals clears the run even though the scope has not reached the bound: the next refusal under
// the replacement credential is counted as the first, not the third that would stop the cadence.
test("a saved sign-in clears a run of refusals before it reaches the bound", async () => {
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 2, now: () => new Date() });
  const decl = testDecl({ historyDays: 0 });
  const w = await world({ sources: { loaded: [{ module: "test", connection: "test", decl }], calls: vendor.calls, vault: memVault() }, sourceNeeds: NEEDS });
  try {
    const src: LoadedSource = { module: "test", connection: "test", decl: SourceDecl.parse(decl), listen: false, reads: [] };
    const deps: SourcesDeps = {
      store: w.core.store,
      calls: vendor.calls,
      needs: NEEDS,
      now: () => new Date(),
      attests: () => false,
      source: (n) => (n === src.decl.name ? src : undefined),
      loaded: () => [src],
    };
    // One connected account, still live, with two refusals stored but not yet backed off.
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
      await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'test', 'acct', now())", [w.ws]);
      await tx.query(
        `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live, live_since, history_days, every_ms, fails, last_error, next_at, auth)
         values ($1, 'test', 'acct', 'c1', 'live', 'keep', '{"kind":"time","high":"2026-01-01T00:00:00.000Z"}', now(), 0, 60000, 2, 'Bad credentials', now() + interval '1 minute',
                 '{"cause":"expired","message":"Bad credentials","url":"https://board.example/#/connections?connect=test","fails":2,"walk":"live"}')`,
        [w.ws],
      );
    });
    const state = async () => (await w.q("select state, auth, next_at from core.source_scopes where account = 'acct'"))[0];
    expect((await state()).auth).toMatchObject({ fails: 2 });
    // The owner saves a sign-in for the account: the run is cleared and the scope is due now.
    await sync(deps, w.ws, async () => ["acct"], "acct");
    expect((await state()).state).toBe("live");
    expect((await state()).auth).toBeNull();
    expect(new Date((await state()).next_at).getTime()).toBeLessThanOrEqual(Date.now());
  } finally {
    await w.close();
  }
}, 60_000);

// A source whose `decl` call failed (a worker still starting) is left out and named, so the runtime reads just it again.
test("a failed source declaration is named and loads on the next read of just that source", async () => {
  const s = await sourcesDb();
  try {
    let up = false;
    const entry = { connection: "test" };
    const host: Parameters<typeof hostSources>[0] = {
      registry: { modules: new Map([["test", { name: "test", manifest: { sources: { test: entry, other: entry } } }]]) },
      workers: {
        invoke: async (_module, op) => {
          return up ? { ok: true, value: { decl: testDecl() } } : { ok: false, error: "worker_restarted", why: "worker restarted" };
        },
      },
    };
    const failed = new Set<string>();
    const quiet = console.error;
    console.error = () => undefined;
    try {
      expect(await hostSources(host, s.deps, s.ws, undefined, failed)).toEqual([]);
    } finally {
      console.error = quiet;
    }
    expect([...failed].sort()).toEqual(["test/other", "test/test"]);
    up = true;
    // Only the one source asked for is read again.
    const retry = new Set(["test/test"]);
    failed.clear();
    expect((await hostSources(host, s.deps, s.ws, ["test"], failed, retry)).map((l) => l.decl.name)).toEqual(["test"]);
    expect(failed.size).toBe(0);
  } finally {
    await s.close();
  }
}, 60_000);
