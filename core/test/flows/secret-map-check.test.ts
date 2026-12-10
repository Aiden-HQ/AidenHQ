import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// A connection signed by a secret map (one entry per agent's own app) has no default entry: its check reads the map.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

const MANIFEST = `protocol: 2
version: 1.0.0
core: ^2.0.0
name: mapped
title: Mapped
description: A module whose one connection is signed by a secret map.
http: { hosts: [vendor.test] }
secrets:
  app_keys: { header: authorization, prefix: "Bearer ", hosts: [vendor.test], shape: { fields: [{ name: bot_token }] } }
connections:
  mapped_app:
    transport: { kind: http, base: "https://vendor.test/api", auth: { header: authorization, prefix: "Bearer ", secret_map: app_keys, field: bot_token } }
    accounts: many
    tools: { read: [items] }
`;

test("a secret-map connection is connected while its map holds an entry, and needs connecting when it holds none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-mapped-"));
  mkdirSync(join(dir, "mapped"));
  writeFileSync(join(dir, "mapped/manifest.yaml"), MANIFEST);
  h = await hostWorld({ dirs: { official: dir } });
  const status = async () => (await h?.q("select status from core.connections where name = 'mapped_app'"))?.[0]?.status;
  h.vault.put("secrets/mapped/app_keys", JSON.stringify({ aria: { bot_token: "xoxb-aria-0123456789-0123456789" } }));
  expect(await h.host.signin.check("mapped_app")).toEqual({ ok: true });
  expect(await status()).toBe("connected");
  h.vault.put("secrets/mapped/app_keys", "{}");
  expect(await h.host.signin.check("mapped_app")).toMatchObject({ ok: false });
  expect(await status()).toBe("needs_connect");
});

test("a secret-map connection left needs_connect is connected by the next load while its map holds an entry, and stays so when it holds none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-mapped-"));
  mkdirSync(join(dir, "mapped"));
  writeFileSync(join(dir, "mapped/manifest.yaml"), MANIFEST);
  h = await hostWorld({ dirs: { official: dir } });
  const status = async () => (await h?.q("select status from core.connections where name = 'mapped_app'"))?.[0]?.status;
  await h.q("update core.connections set status = 'needs_connect' where name = 'mapped_app'");
  const reload = async () => {
    const again = await h!.restart();
    await again.close();
  };
  await reload();
  expect(await status()).toBe("needs_connect");
  h.vault.put("secrets/mapped/app_keys", JSON.stringify({ aria: { bot_token: "xoxb-aria-0123456789-0123456789" } }));
  await reload();
  expect(await status()).toBe("connected");
  // A first entry saved on the page (the board then calls `settingsChanged`) connects it without a load.
  h.vault.put("secrets/mapped/app_keys", "{}");
  await h.q("update core.connections set status = 'needs_connect' where name = 'mapped_app'");
  h.host.secretMaps.put("mapped", "app_keys", "aria", { bot_token: "xoxb-aria-0123456789-0123456789" });
  await h.host.settingsChanged();
  expect(await status()).toBe("connected");
  // An owner's disconnect can't empty a map (its entries are removed on its own page), so none can be undone by a load.
  expect(await h.host.signin.disconnect("mapped_app", "aria")).toMatchObject({ kind: "refused", code: "no_signin" });
  expect(await status()).toBe("connected");
});
