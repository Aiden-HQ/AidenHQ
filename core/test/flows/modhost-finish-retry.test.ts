import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// A module revision whose code went live but whose follow-up steps (apps, bindings, tools) failed is finished by the next
// converge pass: its digest already runs, so it is not published a second time.
test("a revision whose follow-up step failed once is finished by the next converge", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-finish-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  h = await hostWorld({ dirs: { official: root } });
  const w = h;
  const save = async (on: boolean) => {
    const subject = { kind: "module" as const, module: "probe" };
    const cur = (await w.core.settings.read(w.ws, [subject]))[0];
    const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
    if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
  };
  await save(false);
  await until("the module stops", async () => (w.host.registry.modules.has("probe") ? undefined : true));

  // The bindings step reads the saved accounts: with that table away, the revision's code goes live and the step throws.
  await w.db.owner.pool.query("alter table core.connection_accounts rename to connection_accounts_away");
  let back = false;
  const restore = async () => {
    if (!back) await w.db.owner.pool.query("alter table core.connection_accounts_away rename to connection_accounts");
    back = true;
  };
  try {
    await save(true);
    await until("the revision's code is live", async () => (w.host.registry.modules.has("probe") ? true : undefined));
    // Past the failed pass, which retries only after its delay.
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    await restore();
  }

  // The same digest already runs; the next pass finishes the steps and reports the module.
  expect(await w.host.converge()).toEqual({ changed: ["probe"], retry: false });
  expect(await w.host.converge()).toEqual({ changed: [], retry: false });
}, 60_000);
