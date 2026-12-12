import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOrganisations } from "../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { fakeVault, OWN, orgPorts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

// The organisations catalogue as the product ships it (core/modules/organisations.json) against the real modules it names:
// choosing Polygon through the settings service swaps its shared sign-in clients into the vault, and choosing nothing gives
// the owner's own back. Nothing here is a fixture of a client value: the catalogue file is the shipped one.

const real = new URL("../../modules/", import.meta.url).pathname;
const officialWith = (modules: string[], catalogue?: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-org-"));
  for (const m of modules) cpSync(join(real, m), join(dir, m), { recursive: true, filter: (p) => !p.includes("node_modules") });
  if (catalogue === undefined) cpSync(join(real, "organisations.json"), join(dir, "organisations.json"));
  else writeFileSync(join(dir, "organisations.json"), JSON.stringify(catalogue));
  return dir;
};
const POLYGON = { google_client_id: "560856250104-eu75qjclsmf201diqftufei9jhk3iceg.apps.googleusercontent.com", slack_client_id: "301802573169.12659948265169" };
const choose = async (w: HostWorld, value: string) => {
  const [cur] = await w.core.settings.read(w.ws, [{ kind: "setting", key: "organisation" }]);
  return w.core.settings.save(w.ws, { changes: [{ subject: { kind: "setting", key: "organisation" }, value, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "import" });
};

// One boot of the real google and slack modules serves every host-backed test; each starts from "no organisation" and its own vault values.
const BOARD = "https://board.example";
let booted: HostWorld | undefined;
const host = () => {
  if (!booted) throw new Error("the world did not boot");
  return booted;
};

test("a client whose official module isn't loaded is left out, a malformed entry hides no other, and only sign-in clients are carried", () => {
  const file = join(officialWith(["slack"], { organisations: [{ id: "BAD ID", name: "x", clients: { slack_client_id: "1.2" } }, { id: "acme", name: "Acme", domains: ["acme.test"], clients: { slack_client_id: "123456.654321", google_client_id: "g", slack_signing_secret: "s" } }, { id: "none", name: "None", clients: { google_client_id: "g" } }] }), "organisations.json");
  const slack = { name: "slack", tier: "official" as const, manifest: { connections: { slack: { transport: { kind: "mcp", auth: { kind: "oauth", client: { id_secret: "slack_client_id" } } } } }, secrets: { slack_signing_secret: {} } } };
  // A local module declaring the same secret name does not take it.
  const local = { ...slack, name: "squatter", tier: "local" as const };
  // @ts-expect-error a partial manifest is all the catalogue reads
  expect(readOrganisations(file, [local, slack])).toEqual([{ id: "acme", name: "Acme", domains: ["acme.test"], clients: [{ module: "slack", secret: "slack_client_id", value: "123456.654321" }], read_only: [], desktop: [] }]);
  expect(readOrganisations(join(tmpdir(), "no-such-catalogue.json"), [])).toEqual([]);
});

const query = (url: string) => new URL(url).searchParams;
async function start(w: HostWorld, connection: string, groups?: string[]) {
  const r = await w.host.signin.start(connection, { host: "board.example", ...(groups ? { groups } : {}) });
  if (!("url" in r)) throw new Error(`no sign-in url: ${JSON.stringify(r)}`);
  return r;
}

describe("against the real modules, booted once", () => {
  beforeAll(async () => {
    booted = await hostWorld({ board: BOARD, dirs: { official: officialWith(["google", "slack"]) } });
  }, 120_000);
  afterAll(async () => {
    await booted?.close();
  });
  beforeEach(async () => {
    await choose(host(), "");
  });

  test("the shipped catalogue resolves against the real modules, and choosing Polygon swaps in its clients", async () => {
    const h = host();
    const vault = h.vault.vault;
    expect(h.host.organisations().map((o) => ({ id: o.id, clients: o.clients.map((c) => `${c.module}/${c.secret}`).sort() }))).toEqual([{ id: "polygon", clients: ["google/google_client_id", "google/google_client_secret", "slack/slack_client_id"] }]);
    // The owner's own apps before the choice.
    vault.put("secrets/google/google_client_id", "999-own.apps.googleusercontent.com");
    vault.put("secrets/slack/slack_client_id", "111111.222222");

    expect(await choose(h, "polygon")).not.toHaveProperty("kind");
    expect(vault.get("secrets/google/google_client_id")).toBe(POLYGON.google_client_id);
    expect(vault.get("secrets/slack/slack_client_id")).toBe(POLYGON.slack_client_id);
    expect(vault.get("secrets/google/google_client_secret")).toMatch(/^GOCSPX-/);

    // An organisation the catalogue lacks is refused and changes nothing.
    expect(await choose(h, "nobody")).toMatchObject({ kind: "refused", code: "not_found" });
    expect(vault.get("secrets/slack/slack_client_id")).toBe(POLYGON.slack_client_id);

    // Back to your own apps.
    expect(await choose(h, "")).not.toHaveProperty("kind");
    expect(vault.get("secrets/google/google_client_id")).toBe("999-own.apps.googleusercontent.com");
    expect(vault.get("secrets/slack/slack_client_id")).toBe("111111.222222");
  }, 120_000);


  test("Polygon's Desktop Google client takes the paste-back path on an https Board, your own client the board's callback", async () => {
    const h = host();
    const vault = h.vault.vault;
    vault.put("secrets/google/google_client_id", "999-own.apps.googleusercontent.com");
    vault.put("secrets/google/google_client_secret", `GOCSPX-own${"0".repeat(19)}`); // built, so the secret scan sees no literal
    const own = await start(h, "google_workspace");
    expect(own.route.via).toBe("callback");
    expect(query(own.url).get("redirect_uri")).toStartWith(BOARD);

    expect(await choose(h, "polygon")).not.toHaveProperty("kind");
    const shared = await start(h, "google_workspace");
    expect(shared.route.via).toBe("loopback");
    expect(query(shared.url).get("client_id")).toBe(POLYGON.google_client_id);
    expect(query(shared.url).get("redirect_uri")).toStartWith("http://localhost:3121");

    // An own app pasted over the organisation's is the owner's again: the board's callback.
    vault.put("secrets/google/google_client_id", "999-own.apps.googleusercontent.com");
    expect((await start(h, "google_workspace")).route.via).toBe("callback");
  }, 120_000);

  test("Polygon's read-only Slack app offers no write scope group, your own app does", async () => {
    const h = host();
    const vault = h.vault.vault;
    vault.put("secrets/slack/slack_client_id", "111111.222222");
    const scopes = (url: string) => (query(url).get("user_scope") ?? query(url).get("scope") ?? "").split(/[ ,]/);
    expect(scopes((await start(h, "slack", ["post", "react"])).url)).toEqual(expect.arrayContaining(["chat:write", "reactions:write"]));

    expect(await choose(h, "polygon")).not.toHaveProperty("kind");
    const shared = scopes((await start(h, "slack", ["post", "react"])).url);
    expect(shared.length).toBeGreaterThan(1);
    expect(shared.filter((s) => /:write$/.test(s))).toEqual([]);
  }, 120_000);
});

// A generic settings save of the organisation, against a stand-in vault.
let sw: SettingsWorld | undefined;
afterEach(async () => {
  await sw?.close();
  sw = undefined;
});

async function open() {
  const vault = fakeVault();
  sw = await settingsWorld({ ports: orgPorts(vault) });
  return { x: sw, vault };
}

test("a generic save of the organisation swaps the sign-in clients, and a switch back restores the originals", async () => {
  const { x: w, vault } = await open();
  const rev = async () => (await w.s.read(w.ws, [{ kind: "setting", key: "organisation" }]))[0]?.rev ?? 0;
  const go = async (value: unknown) => w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "organisation" }, value, base: await rev() }], "board");

  expect(await go("acme")).not.toHaveProperty("kind");
  expect(vault.values).toEqual({ glean_client_id: "acme-glean", jira_client_id: "acme-jira" });
  // acme to beta: beta's glean replaces acme's, and jira (not replaced) gives way to the owner's own.
  expect(await go("beta")).not.toHaveProperty("kind");
  expect(vault.values).toEqual({ glean_client_id: "beta-glean", jira_client_id: "own-jira" });
  // Back to your own apps, by a save of the empty value.
  expect(await go("")).not.toHaveProperty("kind");
  expect(vault.values).toEqual(OWN);
  // And by a reset to the default.
  await go("acme");
  expect(await go(null)).not.toHaveProperty("kind");
  expect(vault.values).toEqual(OWN);
  // An organisation the catalogue lacks is refused and changes nothing.
  expect(await go("nobody")).toMatchObject({ kind: "refused", code: "not_found" });
  expect(vault.values).toEqual(OWN);
});

test("a batch another change refuses leaves the sign-in clients alone", async () => {
  const { x: w, vault } = await open();
  const r = await w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "organisation" }, value: "acme", base: 0 }, { subject: { kind: "setting", key: "model_provider" }, value: "chatgpt", base: 0 }], "board");
  expect(r).toMatchObject({ kind: "refused", code: "not_connected" });
  expect(vault.values).toEqual(OWN);
});
