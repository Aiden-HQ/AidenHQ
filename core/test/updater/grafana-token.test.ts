import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function host(files: Record<string, string> = {}, running = true) {
  const secrets = mkdtempSync(join(tmpdir(), "gtoken-"));
  const paths = { opt: secrets, data: secrets, secrets, dumps: secrets, run: secrets };
  for (const [n, v] of Object.entries(files)) writeFileSync(join(secrets, n), v);
  const alerts: string[] = [];
  const run = async (argv: string[]) => ({ code: 0, out: running && argv.join(" ").includes("service=monitoring-grafana") ? "abc123\n" : "", err: "" });
  return { paths, run, alerts, alert: async (id: string, text: string) => void alerts.push(`${id}: ${text}`), at: (n: string) => join(secrets, n) };
}

describe("Grafana's Viewer token", () => {
  test("a Viewer service account and its token are made with the admin password and stored in the empty file provision left", async () => {
    const g = grafana();
    const h = host({ grafana_admin_password: "pw", grafana_service_account_token: "" });
    expect(await ensureGrafanaToken({ ...h, fetch: g.f })).toContain("minted a Viewer service-account token");
    expect(readFileSync(h.at("grafana_service_account_token"), "utf8")).toBe("glsa_NEW");
    expect(statSync(h.at("grafana_service_account_token")).mode & 0o777).toBe(0o640);
    expect(g.asked).toEqual(["GET /api/health anon", "POST /api/serviceaccounts admin", "POST /api/serviceaccounts/7/tokens admin"]);
  });

  test("a stale token (legacy's, from a database that is not carried) is replaced, an existing account is found", async () => {
    const g = grafana({ existing: true });
    const h = host({ grafana_admin_password: "pw", grafana_service_account_token: "glsa_OLD" });
    await ensureGrafanaToken({ ...h, fetch: g.f });
    expect(g.asked).toContain("GET /api/user bearer");
    expect(g.asked).toContain("GET /api/serviceaccounts/search admin");
    expect(readFileSync(h.at("grafana_service_account_token"), "utf8")).toBe("glsa_NEW");
  });

  test("credentials go only to a Grafana container this install runs, and an inconclusive token check keeps the token", async () => {
    const g = grafana();
    const off = host({ grafana_admin_password: "pw" }, false);
    expect(await ensureGrafanaToken({ ...off, fetch: g.f })).toBeNull();
    expect(g.asked).toEqual([]);
    const flaky = host({ grafana_admin_password: "pw", grafana_service_account_token: "glsa_KEEP" });
    const f = (async (url: string) => (new URL(url).pathname === "/api/health" ? new Response("{}") : new Response("{}", { status: 503 }))) as unknown as typeof fetch;
    expect(await ensureGrafanaToken({ ...flaky, fetch: f })).toBeNull();
    expect(readFileSync(flaky.at("grafana_service_account_token"), "utf8")).toBe("glsa_KEEP");
  });

  test("a link in the token's place is never followed", async () => {
    const h = host({ grafana_admin_password: "pw" });
    const outside = join(mkdtempSync(join(tmpdir(), "outside-")), "victim");
    writeFileSync(outside, "keep");
    symlinkSync(outside, h.at("grafana_service_account_token"));
    await expect(ensureGrafanaToken({ ...h, fetch: grafana().f })).rejects.toThrow();
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });

  test("an existing service account that is not a Viewer never gets a token", async () => {
    const g = grafana({ existing: true, role: "Admin" });
    const h = host({ grafana_admin_password: "pw" });
    await expect(ensureGrafanaToken({ ...h, fetch: g.f })).rejects.toThrow("not Viewer");
    expect(g.asked.some((a) => a.includes("/tokens"))).toBe(false);
    expect(existsSync(h.at("grafana_service_account_token"))).toBe(false);
    expect(h.alerts).toHaveLength(1);
  });
});
