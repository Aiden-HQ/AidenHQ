import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProvision } from "../../src/lifecycle/index.ts";
import { vaultWorld } from "../file-vault.ts";

test("provision makes the kernel's keys, the adapter's bearer, the send key pair and the gate's three files, and never replaces one", async () => {
  const w = await vaultWorld();
  try {
    expect(await runProvision(w.env, { gate: true, adapters: ["telegram-live"] })).toEqual(["adapter telegram-live", "gate"]);
    const names = ["agent_token_key", "receipt_secret", "adapter_telegram-live_key", "send_auth_key", "send_auth_key.pub", "gate/secret", "identity/gate.pem", "identity/apps.pem"];
    let v = await w.vault();
    const before = names.map((n) => [n, v.get(n)]);
    for (const [n, value] of before) expect([n, typeof value]).toEqual([n, "string"]);
    expect(String(v.get("identity/gate.pem"))).toContain("BEGIN PRIVATE KEY");
    // The apps platform's key is the gate's to sign agents with: a file it mounts, the vault's own value, never another key.
    expect(readFileSync(join(w.dir, "identity/apps.pem"), "utf8").trim()).toBe(String(v.get("identity/apps.pem")).trim());
    expect(v.get("identity/apps.pem")).not.toBe(v.get("identity/gate.pem"));
    // The mounted files hold the vault's values; the kernel's own keys and the private send key are never files.
    expect(readFileSync(join(w.dir, "gate/secret"), "utf8")).toBe(String(v.get("gate/secret")));
    expect(readFileSync(join(w.dir, "send_auth_key.pub"), "utf8").trim()).toBe(String(v.get("send_auth_key.pub")));
    for (const n of ["agent_token_key", "send_auth_key"]) expect(() => readFileSync(join(w.dir, n))).toThrow();
    await v.close();
    await runProvision(w.env, { gate: true, adapters: ["telegram-live"] });
    v = await w.vault();
    expect(names.map((n) => [n, v.get(n)])).toEqual(before);
    await v.close();
    await expect(runProvision(w.env, { gate: false, adapters: ["Bad Name"] })).rejects.toThrow("bad adapter service name");
    // The credentials the owner pastes later exist as empty files (a single-file mount needs one) that read as unset, and a pasted value survives a rerun.
    const spec = "telegram-live:secrets/telegram/telegram_api_id,secrets/telegram/telegram_api_hash:telegram_tdlib_key";
    await runProvision(w.env, { gate: false, adapters: [spec] });
    expect(readFileSync(join(w.dir, "secrets/telegram/telegram_api_id"), "utf8")).toBe("");
    v = await w.vault();
    expect(v.get("secrets/telegram/telegram_api_id")).toBeUndefined();
    await v.put("secrets/telegram/telegram_api_id", "12345");
    const tdlib = v.get("telegram_tdlib_key");
    expect(String(tdlib).length).toBeGreaterThanOrEqual(40);
    await v.close();
    await runProvision(w.env, { gate: false, adapters: [spec] });
    v = await w.vault();
    expect([v.get("secrets/telegram/telegram_api_id"), v.get("telegram_tdlib_key")]).toEqual(["12345", tdlib]);
    expect(readFileSync(join(w.dir, "secrets/telegram/telegram_api_id"), "utf8")).toBe("12345");
    await v.close();
    // A file the vault took in that no container mounts goes with --prune; the mounted ones, and a file it holds no secret for, stay.
    writeFileSync(join(w.dir, "auth_secret"), "from-the-installer");
    writeFileSync(join(w.dir, "stray"), "");
    await runProvision(w.env, { gate: true, adapters: [spec], prune: true });
    expect(["auth_secret", "stray", "gate/secret", "secrets/telegram/telegram_api_id"].map((n) => existsSync(join(w.dir, n)))).toEqual([false, true, true, true]);
    v = await w.vault();
    expect(v.get("auth_secret")).toBe("from-the-installer");
    await v.close();
  } finally {
    await w.db.drop();
  }
});
