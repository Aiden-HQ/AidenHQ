import { expect, test } from "bun:test";
import { world } from "../fixture.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { until } from "../until.ts";

// A disconnect commits with its scopes' retirement: one that fails leaves the account connected, so the retry (the
// account sync's) finds it and retires its scopes then.
test("a disconnect that fails partway is retried, never left half done", async () => {
  const vendor = fakeVendor({ cursor: "time", overlapMs: 3_600_000, pageSize: 2, now: () => new Date() });
  vendor.scopes = [{ scope: "c1", retire: "purge", requiredBy: ["intake"] }];
  let failing = false;
  const w = await world({
    sources: { loaded: [{ module: "test", connection: "test", decl: testDecl({ historyDays: 0 }) }], calls: vendor.calls, vault: memVault() },
    sourceNeeds: {
      bulkIngest: async () => {
        if (failing) throw new Error("the database went away");
        return false;
      },
      enabled: async () => ({ features: ["intake"], appSources: [] }),
    },
  });
  try {
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
    });
    const api = w.core.sources;
    if (!api) throw new Error("the sources runner is not wired");
    await api.connect(w.ws, "test", "acct");
    await until("c1 is live", async () => (await w.q("select state from core.source_scopes where scope = 'c1'"))[0]?.state === "live");
    failing = true;
    await expect(api.disconnect(w.ws, "test", "acct")).rejects.toThrow("went away");
    expect(await w.q("select disconnected_at is null as on from core.source_accounts")).toEqual([{ on: true }]);
    expect((await w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["live"]);
    failing = false;
    await api.disconnect(w.ws, "test", "acct");
    expect(await w.q("select disconnected_at is null as on from core.source_accounts")).toEqual([{ on: false }]);
    expect((await w.q("select state from core.source_scopes")).map((r) => r.state)).toEqual(["retired"]);
  } finally {
    await w.close();
  }
});
