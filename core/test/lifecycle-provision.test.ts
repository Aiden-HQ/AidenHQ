import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterAt, runProvision } from "../src/lifecycle/index.ts";
import { fileVault, type Registry } from "../src/modhost/index.ts";

test("provision makes the adapter's bearer, the send key pair and the gate's two files, and never replaces one", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-provision-"));
  const env = { AIDENHQ_SECRETS: dir };
  expect(runProvision(env, { gate: true, adapters: ["telegram-live"] })).toEqual(["adapter telegram-live", "gate"]);
  const v = fileVault(dir);
  const before = ["adapter_telegram-live_key", "send_auth_key", "send_auth_key.pub", "gate/secret", "identity/gate.pem"].map((n) => [n, v.get(n)]);
  for (const [n, value] of before) expect([n, typeof value]).toEqual([n, "string"]);
  expect(String(v.get("identity/gate.pem"))).toContain("BEGIN PRIVATE KEY");
  runProvision(env, { gate: true, adapters: ["telegram-live"] });
  expect(["adapter_telegram-live_key", "send_auth_key", "send_auth_key.pub", "gate/secret", "identity/gate.pem"].map((n) => [n, v.get(n)])).toEqual(before);
  expect(() => runProvision(env, { gate: false, adapters: ["Bad Name"] })).toThrow("bad adapter service name");
  // The credentials the owner pastes later exist as empty files (a single-file mount needs one) that read as unset, and a pasted value survives a rerun.
  runProvision(env, { gate: false, adapters: ["telegram-live:secrets/telegram/telegram_api_id,secrets/telegram/telegram_api_hash:telegram_tdlib_key"] });
  expect(readFileSync(join(dir, "secrets/telegram/telegram_api_id"), "utf8")).toBe("");
  expect(v.get("secrets/telegram/telegram_api_id")).toBeUndefined();
  v.put("secrets/telegram/telegram_api_id", "12345");
  const tdlib = v.get("telegram_tdlib_key");
  expect(String(tdlib).length).toBeGreaterThanOrEqual(40);
  runProvision(env, { gate: false, adapters: ["telegram-live:secrets/telegram/telegram_api_id,secrets/telegram/telegram_api_hash:telegram_tdlib_key"] });
  expect(v.get("secrets/telegram/telegram_api_id")).toBe("12345");
  expect(v.get("telegram_tdlib_key")).toBe(tdlib);
});

test("an adapter connection is found by its transport service's name on the internal network", () => {
  const registry = { modules: new Map([["telegram", { manifest: { connections: { telegram_account: { transport: { kind: "adapter", service: "telegram-live" } }, other: { transport: { kind: "worker" } } } } }]]) } as unknown as Registry;
  expect(adapterAt(registry, "telegram_account")).toEqual({ service: "telegram-live", url: "http://telegram-live:8090/mcp" });
  expect(adapterAt(registry, "other")).toBeUndefined();
  expect(adapterAt(undefined, "telegram_account")).toBeUndefined();
});
