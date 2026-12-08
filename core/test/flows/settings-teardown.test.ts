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

test("close waits for a module settings change still applying, so it never touches an ended pool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-teardown-"));
  cpSync(join(fixtures, "services", "svc"), join(dir, "svc"), { recursive: true });
  h = await hostWorld({ dirs: { local: dir } });
  const x = h;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let called = false;
  let applied = false;
  x.host.settingsChanged = async () => {
    called = true;
    await gate;
    applied = true;
  };
  try {
    const rev = (await x.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:svc_greeting'", [x.ws]))[0]?.rev ?? 0;
    await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "svc_greeting" }, value: "hey", base: rev }], "board");
    await until("the module host is applying the change", async () => called);
    let closed = false;
    const closing = x.close().then(() => (closed = true));
    // Teardown reaches the settings wait while the change still holds the gate.
    await Promise.race([closing, new Promise((r) => setTimeout(r, 500))]);
    expect(closed).toBe(false);
    release();
    await closing;
    h = undefined;
    expect(applied).toBe(true);
  } finally {
    release();
  }
});
