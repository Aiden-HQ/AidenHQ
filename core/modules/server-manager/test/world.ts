// Loads the real Server manager module beside stand-ins for the modules it names (board, the chief of staff, tasks), and puts its SSH
// service behind a real HTTP server: the service's own API over a stand-in host, so the worker talks to the code the container runs and
// every command the host was asked is on record.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../../src/config/index.ts";
import { type ModuleHost, type SettingsView } from "../../../src/modhost/index.ts";
import { startCore } from "../../../src/runtime/index.ts";
import { world } from "../../../test/fixture.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { createApi } from "../service/src/api.ts";
import { KeyFiles } from "../service/src/keys.ts";
import { fakeHost, KEY } from "../service/test/host.ts";
import { fileVault } from "../../../test/file-vault.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; skills?: string[]; agent?: string }> = {
  board: { manifest: "" },
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
  tasks: { manifest: "", skills: ["delegate-work"] },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-servers-"));
  cpSync(here, join(dir, "server-manager"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  return dir;
}

// The shared host world with a long attempt lease: a maintenance run is a call that legitimately takes longer than the harness's 30 s.
async function hostWorld(o: { dirs: { official: string }; livenessMs: number; serviceUrl: () => string; settings?: SettingsView }): Promise<HostWorld> {
  const vaultDir = mkdtempSync(join(tmpdir(), "ahq-vault-"));
  writeFileSync(join(vaultDir, "agent_token_key"), "k".repeat(48), { mode: 0o600 });
  writeFileSync(join(vaultDir, "send_auth_key"), "send-auth-key-0123456789-0123456789", { mode: 0o600 });
  const modules = {
    dirs: o.dirs,
    runDir: mkdtempSync(join(tmpdir(), "ahq-run-")),
    vault: fileVault(vaultDir),
    livenessMs: o.livenessMs,
    serviceUrl: o.serviceUrl,
    credentials: { headers: async () => undefined },
    ...(o.settings ? { settings: o.settings } : {}),
  };
  // No kernel source pass: the upkeep source's checks would race the tests' own calls; a test runs its ops by hand.
  const noCalls = { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) };
  const sources = { loaded: [], calls: noCalls, vault: { get: () => undefined, put: () => undefined } };
  const w = await world({ leaseSeconds: 300, modules, sources });
  const host: ModuleHost | undefined = w.core.modules;
  if (!host) throw new Error("the module host did not start");
  // A second core on the same database and module dirs: what a restart loads. The caller closes it.
  const restart = () =>
    startCore(loadConfig({ DATABASE_URL: w.db.url }), {
      parts: {},
      body: async () => ({}),
      secret: () => "test-secret-0123456789-0123456789-0123456789",
      modules: { ...modules, runDir: mkdtempSync(join(tmpdir(), "ahq-run-")), ws: w.ws },
      sources: { ...sources, ws: w.ws },
    });
  return { ...w, host, vault: { dir: vaultDir, vault: fileVault(vaultDir), put: () => undefined }, runDir: modules.runDir, restart };
}

export const KEY_MAP_FILE = "secrets/server-manager/servers_keys";
export type Seen = { method: string; path: string; fields: string[] };

export async function serversWorld(o: { host?: Parameters<typeof fakeHost>[0]; machines?: Record<string, unknown>[]; settings?: SettingsView } = {}) {
  const host = fakeHost(o.host);
  const stateDir = join(host.root, "data");
  const keys = new KeyFiles(stateDir);
  let machines = o.machines ?? [{ name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key", quiet_start: "00:00", quiet_end: "00:00" }];
  const api = createApi({ machines: () => JSON.stringify(machines), timeZone: () => "UTC", keys, transport: host.transport, stateDir, log: () => undefined });
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      let fields: string[] = [];
      try {
        const v: unknown = body ? JSON.parse(body) : {};
        fields = typeof v === "object" && v !== null ? Object.keys(v) : [];
      } catch {
        fields = ["(not json)"];
      }
      seen.push({ method: req.method, path: url.pathname, fields });
      const r = await api(req.method, url.pathname + url.search, body);
      return Response.json(r.body, { status: r.status });
    },
  });
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000, serviceUrl: () => server.url.href, ...(o.settings ? { settings: o.settings } : {}) });
  // The owner's key, typed into the Sign-ins panel: it reaches the service only through the kernel's `services.call` body.
  const typed = KEY;
  h.vault.vault.put(KEY_MAP_FILE, JSON.stringify({ "vm-one-key": { private_key: typed } }));
  const refused = h.host.registry.refused.get("server-manager");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("server-manager")) throw new Error(`server-manager did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  const close = async () => {
    await h.close();
    void server.stop(true);
  };
  const setMachines = (m: Record<string, unknown>[]) => { machines = m; };
  return { h, host, seen, close, setMachines };
}
export type ServersWorld = Awaited<ReturnType<typeof serversWorld>>;

/** The module's own rows, read as the owner of the database: write `sm.<table>` for its schema (mod_server_manager). */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql.replaceAll("sm.", '"mod_server_manager".'), params)).rows;
