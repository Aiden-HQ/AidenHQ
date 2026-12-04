import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { openStore } from "../src/store.js";

it("a file written before the SDK port opens in place: its device reads, updates and deletes", () => {
  const file = join(mkdtempSync(join(tmpdir(), "push-")), "push.sqlite");
  copyFileSync(new URL("./fixtures/push-before-sdk.db", import.meta.url), file);
  const store = openStore(file);
  expect(store.devices()).toMatchObject([{ label: "Phone", created: "2026-12-01T00:00:00.000Z", last_ok: "2026-12-02T00:00:00.000Z" }]);
  const id = store.devices()[0]!.id;
  expect(store.subscriptions()).toEqual([{ id, sub: { endpoint: "https://push.example/fx", keys: { p256dh: "pk", auth: "ak" } } }]);
  expect(store.addDevice({ endpoint: "https://push.example/fx", keys: { p256dh: "p2", auth: "a2" } }, "Renamed")).toBe(id);
  expect(store.devices()[0]!.label).toBe("Renamed");
  expect(store.removeDevice(id)).toBe(true);
  expect(store.removeDevice(id)).toBe(false);
});
