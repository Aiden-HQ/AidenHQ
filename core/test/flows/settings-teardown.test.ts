import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";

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
  let applied = false;
  let called = false;
  x.host.settingsChanged = async () => {
    called = true;
    await gate;
    applied = true;
  };
  const rev = (await x.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:svc_greeting'", [x.ws]))[0]?.rev ?? 0;
  await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "svc_greeting" }, value: "hey", base: rev }], "board");
  await new Promise((r) => setTimeout(r, 300));
  expect(called).toBe(true);
  let closed = false;
  const closing = x.close().then(() => (closed = true));
  await new Promise((r) => setTimeout(r, 300));
  expect(closed).toBe(false);
  release();
  await closing;
  h = undefined;
  expect(applied).toBe(true);
});
