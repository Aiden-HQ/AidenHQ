import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Manifest } from "@aidenhq/core-sdk";
import { importLegacy } from "../../src/cutover/index.ts";
import { credentialStore, resolveConnections, signins, SIGNIN_LOOPBACK, type NetPolicy, type Registry } from "../../src/modhost/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { credentialsPort, manifestOf } from "../cutover-credentials.ts";
import { dropImportedTemplate, importedWorld, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

// A legacy install's hand-made sign-in clients (HubSpot, Slack, Google) list the redirects legacy signed in through. The import
// remembers each for the client the core will start with, so the first reconnect after the move lands on that same callback
// instead of the paste way the vendor's client refuses.

const ORIGIN = "https://agents.example-tail.ts.net:8443";
const FAR = Date.now() + 30 * 86_400_000;
const signin = (id: string, connection: string, route: string) => `signins:\n  - { id: ${id}, label: ${id}, connection: ${connection}, route: ${route}, missing: m, stopped: s }\n`;
const module = (name: string, connection: string, client: string, route: string, extra = "") =>
  manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: ${name}
title: ${name}
description: test
connections:
  ${connection}:
    transport: { kind: http, base: "https://api.${name}.example", auth: { oauth: { register: preregistered, client: ${client}, scopes: { always: [] }, resource: false, endpoints: { authorize: "https://${name}.example/a", token: "https://${name}.example/t" } } } }
    tools: { read: [], write: [], destructive: [] }
${extra}${signin(name, connection, route)}`);
const HUBSPOT = module("hubspot", "hubspot", "{ id_secret: hubspot_client_id, secret_secret: hubspot_client_secret }", "{ named_host: true }");
const SLACK = module("slack", "slack", "{ id_secret: slack_client_id }", "{ named_host: true, also_loopback: true }", "    accounts: many\n");
const GOOGLE = module("google", "google_workspace", "{ id_secret: google_client_id, secret_secret: google_client_secret }", "{ named_host: true }", "    accounts: many\n");
const NOTION = manifestOf(`
protocol: 2
version: 1.0.0
core: ^2.0.0
name: notion
title: Notion
description: test
connections:
  notion:
    transport: { kind: mcp, url: "https://mcp.notion.example/mcp", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
${signin("notion", "notion", "{}")}`);
const MANIFESTS = [HUBSPOT, SLACK, GOOGLE, NOTION];

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function carry(o: { meta?: Record<string, string>; lan?: string; replace?: boolean }) {
  open = await importedWorld();
  const i = open;
  const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  const file = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const token = (client: string) => JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: FAR, client_id: client, token_endpoint: "https://x.example/t" });
  file("modules/hubspot/token.json", token(o.replace ? "old-hub-client" : "hub-client"));
  file("hubspot_client_id", "hub-client\n");
  file("hubspot_client_secret", "hub-secret\n");
  file("modules/slack/workspaces.json", JSON.stringify({ primary: "T1", workspaces: { T1: JSON.parse(token("123.456")) } }));
  file("slack_client_id", "123.456\n");
  file("modules/connections/notion/token.json", JSON.stringify({ ...JSON.parse(token("dcr-legacy")), endpoint: "https://mcp.notion.example/mcp", resource: "https://mcp.notion.example/mcp" }));
  file("modules/google/google_oauth.json", JSON.stringify({ primary: "a@x.test", accounts: { "a@x.test": { refresh_token: "g1", scopes: [] } } }));
  file("google_client_id", "g-client\n");
  file("google_client_secret", "g-secret\n");
  // Legacy's board: its address in .env, and the redirect memory in its meta table.
  if (o.lan) appendFileSync(join(i.src.root, ".env"), `BOARD_LAN_URL=${o.lan}\n`);
  const board = join(i.src.root, "data/board/board.sqlite");
  mkdirSync(dirname(board), { recursive: true });
  const db = new DatabaseSync(board);
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const [k, v] of Object.entries(o.meta ?? {})) db.prepare("insert into meta (key, value) values (?, ?)").run(k, v);
  db.close();
  const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: MANIFESTS });
  const run = () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: createSettings(i.w.core.store, NO_MODULES), only: ["credentials"], legacyVault: dir, vault: i.vault, credentials: port });
  // The core's sign-ins over the carried vault, on the board's origin.
  const modules = new Map(MANIFESTS.map((m: Manifest) => [m.name, { name: m.name, manifest: m }]));
  const resolved = resolveConnections([...modules.values()].map((m) => ({ ...m, tier: "official" })) as never, () => undefined);
  const registry = { modules, connection: (c: string) => resolved.get(c) } as unknown as Registry;
  const net = {} as NetPolicy;
  const creds = credentialStore({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, registry, net });
  const at = (origin: string) => signins({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, registry, net, creds, board: new URL(origin), probe: async () => ({ kind: "ok", value: {} }) as never });
  const start = async (origin: string, connection: string, account?: string) => {
    const r = await at(origin).start(connection, { host: new URL(origin).host, ...(account ? { account } : {}) });
    if (!("url" in r)) throw new Error(`no browser start: ${JSON.stringify(r)}`);
    return { via: r.route.via, redirect: new URL(r.url).searchParams.get("redirect_uri") };
  };
  const memory = async () => Object.fromEntries((await i.q("select connection, client_id, origin from core.signin_redirects order by 1")).map((r) => [`${String(r.connection)}/${String(r.client_id)}`, r.origin]));
  return { i, run, start, memory };
}

test("each hand-made client reconnects on the callback legacy's board built, at the kept origin", async () => {
  const x = await carry({ lan: ORIGIN });
  await x.run();
  // Keyed by the client id each sign-in starts with. A dynamically registered sign-in (Notion) keeps none: it registers a client for
  // the board's callback at its next start.
  expect(await x.memory()).toEqual({ "google_workspace/g-client": ORIGIN, "hubspot/hub-client": ORIGIN, "slack/123.456": ORIGIN });
  for (const [c, id] of [["hubspot", "hubspot"], ["slack", "slack"], ["google_workspace", "google"]] as const) expect(await x.start(ORIGIN, c)).toEqual({ via: "callback", redirect: `${ORIGIN}/${id}/callback` });
  // A board at another origin (the bridge not keeping legacy's) is told to add its callback at the vendor, never sent to a refused one.
  const moved = "https://agents.example-tail.ts.net";
  expect(await x.start(moved, "hubspot")).toEqual({ via: "loopback", redirect: `${SIGNIN_LOOPBACK}/hubspot/callback` });
});

test("legacy's own memory wins: a client that lists loopback, and a Desktop Google client, stay on loopback", async () => {
  const x = await carry({ lan: ORIGIN, meta: { "signin_redirect:slack:123.456": SIGNIN_LOOPBACK, "signin_redirect:hubspot": SIGNIN_LOOPBACK, "google_client:a@x.test": "desktop" } });
  await x.run();
  expect(await x.memory()).toEqual({ "google_workspace/g-client": SIGNIN_LOOPBACK, "hubspot/hub-client": SIGNIN_LOOPBACK, "slack/123.456": SIGNIN_LOOPBACK });
  for (const [c, id] of [["hubspot", "hubspot"], ["slack", "slack"], ["google_workspace", "google"]] as const) expect(await x.start(ORIGIN, c)).toEqual({ via: "loopback", redirect: `${SIGNIN_LOOPBACK}/${id}/callback` });
});

test("a legacy board with no https address seeds nothing, and a landing since the import stands on a re-run", async () => {
  const x = await carry({ lan: "http://192.168.1.20:3121" });
  await x.run();
  expect(await x.memory()).toEqual({});
  await x.i.close();
  open = undefined;
  const y = await carry({ lan: ORIGIN });
  await y.run();
  await y.i.q("update core.signin_redirects set origin = $1 where connection = 'hubspot'", [SIGNIN_LOOPBACK]);
  await y.run();
  expect((await y.memory())["hubspot/hub-client"]).toBe(SIGNIN_LOOPBACK);
});

test("a replacement client not yet signed in with gets only legacy's memory for it, never the old client's or a guess", async () => {
  const x = await carry({ lan: ORIGIN, meta: { "signin_redirect:hubspot": ORIGIN }, replace: true });
  await x.run();
  expect((await x.memory())["hubspot/hub-client"]).toBeUndefined();
});
