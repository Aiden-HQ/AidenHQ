import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { failed, machine, ok, type Reply } from "./wire-world.ts";

// The updater's Grafana Viewer-token round (`wire().grafanaToken`, the job `serve` runs every minute) over a fake Grafana, a fake
// vault (`aidenhq secret get/put` through the kernel image) and a fake docker.
function world(o: { up?: boolean; existing?: boolean; goodToken?: string; refuse?: boolean; role?: string; vault?: Record<string, string>; running?: boolean; flaky?: boolean } = {}) {
  const vault = new Map(Object.entries(o.vault ?? {}).filter(([, v]) => v !== ""));
  const reads: string[] = [];
  const asked: string[] = [];
  const grafana = (url: string, init: RequestInit): Reply | undefined => {
    const path = new URL(url).pathname;
    const h = (init.headers ?? {}) as Record<string, string>;
    asked.push(`${init.method ?? "GET"} ${path} ${h.authorization?.startsWith("Basic ") ? "admin" : h.authorization ? "bearer" : "anon"}`);
    const json = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });
    if (path === "/api/health") return o.up === false ? json(503, {}) : json(200, {});
    if (o.flaky) return json(503, {});
    if (path === "/api/user") return json(h.authorization === `Bearer ${o.goodToken}` ? 200 : 401, {});
    if (o.refuse && path === "/api/serviceaccounts") return json(401, {});
    if (path === "/api/serviceaccounts" && init.method === "POST") return o.existing ? json(400, {}) : json(201, { id: 7 });
    if (path === "/api/serviceaccounts/search") return json(200, { serviceAccounts: [{ id: 7, name: "aidenhq-viewer", role: o.role ?? "Viewer" }] });
    if (path === "/api/serviceaccounts/7/tokens") return json(200, { key: "glsa_NEW" });
    return json(404, {});
  };
  const m = machine({
    exec: (argv, opts) => {
      const at = argv.join(" ");
      if (at.startsWith("docker ps") && at.includes("monitoring-grafana")) return ok(o.running === false ? "" : "abc123\n");
      const i = argv.indexOf("secret");
      if (i > 0 && argv[i + 1] === "get") {
        const name = argv[i + 2] ?? "";
        reads.push(name);
        const value = vault.get(name);
        if (value === undefined) return { code: 3, out: "", err: "" };
        writeFileSync(argv[argv.indexOf("--out") + 1] ?? "", value);
        return ok();
      }
      if (i > 0 && argv[i + 1] === "put") {
        vault.set(argv[i + 2] ?? "", readFileSync(opts?.stdinFile ?? "", "utf8"));
        return ok();
      }
      return undefined;
    },
    http: (url, init) => (url.startsWith("http://127.0.0.1:3131/") ? grafana(url, init) : undefined),
  });
  return { ...m, vault, reads, asked };
}
const pw = { grafana_admin_password: "pw" };

describe("Grafana's Viewer token", () => {
  test("a Viewer service account and its token are made with the admin password and stored in the empty file provision left", async () => {
    const x = world({ vault: { ...pw, grafana_service_account_token: "" } });
    expect(await x.w.grafanaToken()).toContain("minted a Viewer service-account token");
    expect(x.vault.get("grafana_service_account_token")).toBe("glsa_NEW");
    expect(x.asked).toEqual(["GET /api/health anon", "POST /api/serviceaccounts admin", "POST /api/serviceaccounts/7/tokens admin"]);
  });

  test("a stale token (legacy's, from a database that is not carried) is replaced, an existing account is found", async () => {
    const x = world({ existing: true, vault: { ...pw, grafana_service_account_token: "glsa_OLD" } });
    await x.w.grafanaToken();
    expect(x.asked).toContain("GET /api/user bearer");
    expect(x.asked).toContain("GET /api/serviceaccounts/search admin");
    expect(x.vault.get("grafana_service_account_token")).toBe("glsa_NEW");
  });

  test("the token is held between rounds and read from the vault again every ten minutes", async () => {
    const x = world({ goodToken: "glsa_OK", vault: { ...pw, grafana_service_account_token: "glsa_OK" } });
    expect(await x.w.grafanaToken()).toBeNull();
    expect(await x.w.grafanaToken()).toBeNull();
    expect(x.reads).toEqual(["grafana_service_account_token"]);
    // The vault's token changed (a restore): the next read finds it, and a dead one is replaced.
    x.vault.set("grafana_service_account_token", "glsa_RESTORED");
    x.minutes(10);
    expect(await x.w.grafanaToken()).toContain("minted");
    expect(x.vault.get("grafana_service_account_token")).toBe("glsa_NEW");
  });

  test("credentials go only to a Grafana container this install runs, and an inconclusive token check keeps the token", async () => {
    const off = world({ running: false, vault: pw });
    expect(await off.w.grafanaToken()).toBeNull();
    expect(off.asked).toEqual([]);
    const flaky = world({ flaky: true, vault: { ...pw, grafana_service_account_token: "glsa_KEEP" } });
    expect(await flaky.w.grafanaToken()).toBeNull();
    expect(flaky.vault.get("grafana_service_account_token")).toBe("glsa_KEEP");
  });

  test("an existing service account that is not a Viewer never gets a token", async () => {
    const x = world({ existing: true, role: "Admin", vault: pw });
    await expect(x.w.grafanaToken()).rejects.toThrow("not Viewer");
    expect(x.asked.some((a) => a.includes("/tokens"))).toBe(false);
    expect(x.vault.get("grafana_service_account_token")).toBeUndefined();
    expect(await x.ids()).toHaveLength(1);
  });

  test("a refused admin password is not tried again for an hour, so a stale one never trips Grafana's lockout", async () => {
    const x = world({ refuse: true, vault: pw });
    await expect(x.w.grafanaToken()).rejects.toThrow();
    const asks = () => x.asked.filter((a) => a.startsWith("POST /api/serviceaccounts ")).length;
    expect(asks()).toBe(1);
    x.minutes(30);
    expect(await x.w.grafanaToken()).toBeNull();
    expect(asks()).toBe(1);
    x.minutes(31);
    await expect(x.w.grafanaToken()).rejects.toThrow();
    expect(asks()).toBe(2);
  });
});
