import { afterAll, afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importLegacy } from "../../src/cutover/index.ts";
import { serviceName } from "../../src/kinds/index.ts";
import { connectionDir } from "../../src/modhost/index.ts";
import type { createSettings } from "../../src/settings/index.ts";
import { credentialsPort, manifestOf } from "../cutover-credentials.ts";
import { dropImportedTemplate, importedWorld, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

// Legacy's self-hosted Primer, carried as the release's own: the connection's address becomes the kernel's address for the
// primer-server service, and its sign-in the token that server seeds (never printed).
const SECRET = "c0ffee".repeat(10) + "abcd";
const ADDRESS = `http://${serviceName("primer", "primer-server")}:3000/mcp`;
const PRIMER_YAML = `
protocol: 2
version: 1.0.0
core: ^1.0.0
name: primer
title: Primer
description: test
connections:
  primer:
    transport: { kind: mcp, url: "\${settings.primer_mcp_url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    tools: { read: [], write: [], destructive: [] }
settings:
  primer_mcp_url: { title: Primer MCP address, required: true }
  primer_mode: { title: How Primer runs, default: connect, values: [self-host, connect] }
services:
  primer-server: { image: "ghcr.io/aiden-hq/primer-server@sha256:${"1".repeat(64)}", port: 3000, when: { primer_mode: self-host }, limits: { memory: 1g, cpus: 1 } }
`;
const PRIMER = manifestOf(PRIMER_YAML);

const PRIMER_NO_SERVER = manifestOf(PRIMER_YAML.replace(/services:[\s\S]*$/, ""));

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

// The settings as the step uses them, over the map the port's registry reads (the kernel's loader puts a saved address in).
const settingsOver = (values: Map<string, unknown>) =>
  // as: the two calls `saveIfDiffers` makes.
  ({
    read: async (_ws: unknown, subjects: { key: string }[]) => subjects.map((x) => ({ value: values.get(x.key) ?? "", rev: 0 })),
    save: async (_ws: unknown, b: { changes: { subject: { key: string }; value: unknown }[] }) => {
      const c = b.changes[0];
      if (c) values.set(c.subject.key, c.value);
      return {};
    },
  }) as unknown as ReturnType<typeof createSettings>;

async function run(o: { mode?: string; token?: boolean; password?: boolean; noService?: boolean }) {
  open = await importedWorld();
  const i = open;
  const instance = mkdtempSync(join(tmpdir(), "legacy-instance-"));
  writeFileSync(join(instance, "instance.yaml"), o.mode ? `settings:\n  primer_mode: ${o.mode}\n` : "settings: {}\n");
  writeFileSync(join(i.src.root, ".env"), `AIDENHQ_INSTANCE_DIR=${instance}\n`);
  const dir = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  mkdirSync(dir, { recursive: true });
  if (o.token !== false) writeFileSync(join(dir, "primer_connector_token"), `${SECRET}\n`);
  if (o.password !== false) writeFileSync(join(dir, "primer_db_password"), "pw\n");
  const values = new Map<string, unknown>();
  const port = await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [o.noService ? PRIMER_NO_SERVER : PRIMER], settings: values });
  // `again`: the same stage run once more, with the release's Primer server present.
  const again = async () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: settingsOver(values), only: ["self-hosted"], legacyVault: dir, vault: i.vault, credentials: await credentialsPort({ store: i.w.core.store, ws: i.w.ws, vault: i.vault, manifests: [PRIMER], settings: values }) });
  const go = () => importLegacy(i.w.core.store, i.owner, i.src, "tail", { now: () => new Date(), settings: settingsOver(values), only: ["self-hosted"], legacyVault: dir, vault: i.vault, credentials: port });
  return { i, values, go, again };
}
const tokenOf = (i: Imported) => JSON.parse(i.vault.get(`${connectionDir(i.w.ws, "primer")}/default.json`) ?? "null") as Record<string, unknown> | null;

test("legacy's own Primer (its default mode) is the release's: the address and the seeded token carry, and nothing prints the token", async () => {
  const logged = spyOn(console, "error");
  const { i, values, go } = await run({});
  // A hosted Primer's old sign-in the sign-ins step already carried to the same account: legacy ran its own, so this one replaces it.
  await i.owner.pool.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'credential', 'modules/primer/token.json#default', 'primer/default')", [i.w.ws]);
  await go();
  expect(values.get("primer_mcp_url")).toBe(ADDRESS);
  expect(tokenOf(i)).toMatchObject({ access_token: `primer_pat_${SECRET}`, endpoint: ADDRESS });
  expect(await i.q("select connection, account, is_default from core.connection_accounts where connection = 'primer'")).toEqual([{ connection: "primer", account: "default", is_default: true }]);
  expect(await i.q("select legacy_id, new_id from cutover.idmap where new_id = 'primer/default'")).toEqual([{ legacy_id: "primer_connector_token", new_id: "primer/default" }]);
  // Named, so verification (before its server runs) never fails the cutover on its probe.
  expect(await i.q("select ref from cutover.report where kind = 'primer_carried'")).toEqual([{ ref: "primer/default" }]);
  // A second run changes nothing and logs no second sign-in.
  const signins = async () => (await i.q("select count(*)::int as n from events.log where kind = 'connection.account'"))[0]?.n;
  const once = await signins();
  await go();
  expect(await signins()).toBe(once);
  const rows = JSON.stringify(await i.q("select * from cutover.report union all select workspace_id, kind, legacy_id, new_id, 'tail', at from cutover.idmap"));
  expect(rows).not.toContain(SECRET);
  expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
});

test("an organization's Primer (connect mode), or no token or database password (no carried Primer), leaves the connection to the sign-ins step", async () => {
  for (const o of [{ mode: "connect" }, { token: false }, { password: false }]) {
    const { i, values, go } = await run(o);
    await go();
    expect([o, values.get("primer_mcp_url"), tokenOf(i)]).toEqual([o, undefined, null]);
    await open?.close();
    open = undefined;
  }
});

test("a retry that ends differently replaces the earlier outcome's report row, so the owner is told one thing", async () => {
  const kinds = async (i: Imported) => (await i.q("select kind from cutover.report where ref = 'primer/default' order by kind")).map((r) => r.kind);
  // Failed first (the release has no Primer server): the owner is told to connect it.
  const failed = await run({ noService: true });
  await failed.go();
  expect(await kinds(failed.i)).toEqual(["connection"]);
  // Then a retry that carries it: only the carried row remains.
  await failed.again();
  expect(await kinds(failed.i)).toEqual(["primer_carried"]);
});
