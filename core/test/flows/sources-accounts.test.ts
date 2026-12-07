import { SourceDecl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { syncAccounts, type LoadedSource, type SourcesDeps } from "../../src/sources/index.ts";
import { world } from "../fixture.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";

// More account syncs at once than the store's pool holds connections (pg's default, 10): each must finish, and the
// source's accounts end as one connected account.
test("more concurrent account syncs than pooled connections all finish", async () => {
  const vendor = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 2, now: () => new Date() });
  const decl = testDecl({ historyDays: 0 });
  const w = await world({ sources: { loaded: [{ module: "test", connection: "test", decl }], calls: vendor.calls, vault: memVault() } });
  try {
    const src: LoadedSource = { module: "test", connection: "test", decl: SourceDecl.parse(decl), listen: false, reads: [] };
    const deps: SourcesDeps = {
      store: w.core.store,
      engine: w.core.engine,
      calls: vendor.calls,
      needs: { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) },
      now: () => new Date(),
      attests: () => false,
      source: (n) => (n === src.decl.name ? src : undefined),
      loaded: () => [src],
    };
    const syncs = Array.from({ length: 25 }, () => syncAccounts(deps, w.ws, async () => ["acct"]));
    const done = await Promise.race([Promise.all(syncs).then(() => "done"), Bun.sleep(30_000).then(() => "stuck")]);
    expect(done).toBe("done");
    expect(await w.q("select account, disconnected_at is null as on from core.source_accounts where workspace_id = $1", [w.ws])).toEqual([{ account: "acct", on: true }]);
  } finally {
    await w.close();
  }
}, 60_000);
