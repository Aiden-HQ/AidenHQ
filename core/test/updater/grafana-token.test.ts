import { describe, expect, test } from "bun:test";
import { ensureGrafanaToken } from "../../src/updater/index.ts";

// A Grafana that answers the calls the mint makes, recording what it was asked.
function grafana(o: { up?: boolean; existing?: boolean; goodToken?: string; refuse?: boolean; role?: string } = {}) {
  const asked: string[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const h = (init.headers ?? {}) as Record<string, string>;
    asked.push(`${init.method ?? "GET"} ${path} ${h.authorization?.startsWith("Basic ") ? "admin" : h.authorization ? "bearer" : "anon"}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === "/api/health") return o.up === false ? json(503, {}) : json(200, {});
    if (path === "/api/user") return json(h.authorization === `Bearer ${o.goodToken}` ? 200 : 401, {});
    if (o.refuse && path === "/api/serviceaccounts") return json(401, {});
    if (path === "/api/serviceaccounts" && init.method === "POST") return o.existing ? json(400, {}) : json(201, { id: 7 });
    if (path === "/api/serviceaccounts/search") return json(200, { serviceAccounts: [{ id: 7, name: "aidenhq-viewer", role: o.role ?? "Viewer" }] });
    if (path === "/api/serviceaccounts/7/tokens") return json(200, { key: "glsa_NEW" });
    return json(404, {});
  }) as unknown as typeof fetch;
  return { f, asked };
}

// The vault as the updater reaches it (`aidenhq secret`), with the reads it made.
function host(values: Record<string, string> = {}, running = true) {
  const vault = new Map(Object.entries(values).filter(([, v]) => v !== ""));
  const reads: string[] = [];
  const secrets = { get: async (n: string) => (reads.push(n), vault.get(n)), put: async (n: string, v: string) => void vault.set(n, v) };
  const alerts: string[] = [];
  const run = async (argv: string[]) => ({ code: 0, out: running && argv.join(" ").includes("service=monitoring-grafana") ? "abc123\n" : "", err: "" });
  return { secrets, run, alerts, reads, alert: async (id: string, text: string) => void alerts.push(`${id}: ${text}`), at: (n: string) => vault.get(n) };
}

describe("Grafana's Viewer token", () => {
  test("a Viewer service account and its token are made with the admin password and stored in the empty file provision left", async () => {
    const g = grafana();
    const h = host({ grafana_admin_password: "pw", grafana_service_account_token: "" });
    expect(await ensureGrafanaToken({ ...h, fetch: g.f })).toContain("minted a Viewer service-account token");
    expect(h.at("grafana_service_account_token")).toBe("glsa_NEW");
    expect(g.asked).toEqual(["GET /api/health anon", "POST /api/serviceaccounts admin", "POST /api/serviceaccounts/7/tokens admin"]);
  });

  test("a stale token (legacy's, from a database that is not carried) is replaced, an existing account is found", async () => {
    const g = grafana({ existing: true });
    const h = host({ grafana_admin_password: "pw", grafana_service_account_token: "glsa_OLD" });
    await ensureGrafanaToken({ ...h, fetch: g.f });
    expect(g.asked).toContain("GET /api/user bearer");
    expect(g.asked).toContain("GET /api/serviceaccounts/search admin");
    expect(h.at("grafana_service_account_token")).toBe("glsa_NEW");
  });

  test("the token is held between rounds and read from the vault again every ten minutes", async () => {
    const g = grafana({ goodToken: "glsa_OK" });
    const h = host({ grafana_admin_password: "pw", grafana_service_account_token: "glsa_OK" });
    let now = 0;
    const d = { ...h, fetch: g.f, held: {}, now: () => new Date(now) };
    expect(await ensureGrafanaToken(d)).toBeNull();
    expect(await ensureGrafanaToken(d)).toBeNull();
    expect(h.reads).toEqual(["grafana_service_account_token"]);
    // The vault's token changed (a restore): the next read finds it, and a dead one is replaced.
    await h.secrets.put("grafana_service_account_token", "glsa_RESTORED");
    now = 600_000;
    expect(await ensureGrafanaToken(d)).toContain("minted");
    expect(h.at("grafana_service_account_token")).toBe("glsa_NEW");
  });

  test("credentials go only to a Grafana container this install runs, and an inconclusive token check keeps the token", async () => {
    const g = grafana();
    const off = host({ grafana_admin_password: "pw" }, false);
    expect(await ensureGrafanaToken({ ...off, fetch: g.f })).toBeNull();
    expect(g.asked).toEqual([]);
    const flaky = host({ grafana_admin_password: "pw", grafana_service_account_token: "glsa_KEEP" });
    const f = (async (url: string) => (new URL(url).pathname === "/api/health" ? new Response("{}") : new Response("{}", { status: 503 }))) as unknown as typeof fetch;
    expect(await ensureGrafanaToken({ ...flaky, fetch: f })).toBeNull();
    expect(flaky.at("grafana_service_account_token")).toBe("glsa_KEEP");
  });

  test("an existing service account that is not a Viewer never gets a token", async () => {
    const g = grafana({ existing: true, role: "Admin" });
    const h = host({ grafana_admin_password: "pw" });
    await expect(ensureGrafanaToken({ ...h, fetch: g.f })).rejects.toThrow("not Viewer");
    expect(g.asked.some((a) => a.includes("/tokens"))).toBe(false);
    expect(h.at("grafana_service_account_token")).toBeUndefined();
    expect(h.alerts).toHaveLength(1);
  });
});
