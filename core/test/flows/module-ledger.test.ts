import { expect, test } from "bun:test";
import { hostWorld } from "../modhost-world.ts";

// The kernel's copy of a module's migration ledger (`core.module_migrations`) is rebuilt from the module's own ledger at each
// boot, in one insert, and a module with nothing new to apply still ends the boot with its copy whole.
test("a boot copies a module's whole ledger, and a lost copy comes back at the next boot", async () => {
  const h = await hostWorld();
  try {
    const copy = async () => (await h.db.owner.pool.query("select file from core.module_migrations where module = 'probe' order by file")).rows.map((r) => String(r.file));
    const own = (await h.db.owner.pool.query("select file from mod_probe.aidenhq_migrations order by file")).rows.map((r) => String(r.file));
    expect(own.length).toBeGreaterThan(0);
    expect(await copy()).toEqual(own);

    await h.db.owner.pool.query("delete from core.module_migrations where module = 'probe'");
    const second = await h.restart();
    try {
      expect(await copy()).toEqual(own);
    } finally {
      await second.close();
    }
  } finally {
    await h.close();
  }
}, 60_000);
