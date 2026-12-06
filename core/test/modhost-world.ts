import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleDirs, ModuleHost, ModuleHostOpts, NetPolicy, Sandbox, Seed, SettingsView } from "../src/modhost/index.ts";
import { fileVault } from "../src/modhost/index.ts";
import type { Executor, ReviewHook } from "../src/writes/index.ts";
import { world, type WorldOpts } from "./fixture.ts";

export const fixtures = new URL("./fixtures/modules/", import.meta.url).pathname;
export const linux = process.platform === "linux";
export const KEY_FILL = "k".repeat(48);

// A real vault written the production way (one file per secret, 0600, under the kernel's user), with credentials the
// sandbox must keep out of every worker's reach.
function testVault() {
  const dir = mkdtempSync(join(tmpdir(), "ahq-vault-"));
  const put = (name: string, value: string) => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), value, { mode: 0o600 });
  };
  put("agent_token_key", KEY_FILL);
  put("send_auth_key", "send-auth-key-0123456789-0123456789");
  put("connections/probe-vendor/a.json", JSON.stringify({ access_token: "vendor-token-a" }));
  return { dir, vault: fileVault(dir), put };
}

export async function hostWorld(
  o: { dirs?: Partial<ModuleDirs>; livenessMs?: number; sandbox?: Sandbox | { unavailable: string }; net?: NetPolicy; credentials?: Record<string, Record<string, string>>; attempts?: number; executor?: Executor; review?: ReviewHook; seed?: Seed; instance?: { agentRules: Record<string, string> }; http?: boolean; board?: string; serviceUrl?: (module: string, service: string, port: number) => string; settings?: SettingsView; withBoard?: boolean; sources?: WorldOpts["sources"]; deliver?: ModuleHostOpts["deliver"] } = {},
) {
  const v = testVault();
  const runDir = mkdtempSync(join(tmpdir(), "ahq-run-"));
  const w = await world({
    ...(o.attempts ? { attempts: o.attempts } : {}),
    ...(o.executor ? { executor: o.executor } : {}),
    ...(o.review ? { review: o.review } : {}),
    ...(o.http ? { http: { port: 0 } } : {}),
    ...(o.withBoard ? { board: { listen: { port: 0 } } } : {}),
    ...(o.sources ? { sources: o.sources } : {}),
    modules: {
      dirs: { official: join(fixtures, "official"), ...o.dirs },
      runDir,
      vault: v.vault,
      livenessMs: o.livenessMs ?? 1_000,
      ...(o.sandbox ? { sandbox: o.sandbox } : {}),
      ...(o.net ? { net: o.net } : {}),
      ...(o.seed ? { seed: o.seed } : {}),
      ...(o.instance ? { instance: o.instance } : {}),
      ...(o.board ? { board: o.board } : {}),
      ...(o.serviceUrl ? { serviceUrl: o.serviceUrl } : {}),
      ...(o.settings ? { settings: o.settings } : {}),
      ...(o.deliver ? { deliver: o.deliver } : {}),
      credentials: { headers: async (c) => o.credentials?.[`${c.connection}/${c.account}`] },
    },
  });
  const host: ModuleHost | undefined = w.core.modules;
  if (!host) throw new Error("the module host did not start");
  return { ...w, host, vault: v, runDir };
}
export type HostWorld = Awaited<ReturnType<typeof hostWorld>>;

// The probe's tool runs these host calls in order and returns each result or error.
// A `tag` keeps the run's results in the worker once it finishes, for a later `{ recall: tag }` step.
export const probe = (h: HostWorld, steps: unknown[], o: { deadlineMs?: number; ref?: Parameters<ModuleHost["workers"]["invoke"]>[4]; tag?: string } = {}) =>
  h.host.workers.invoke("probe", "tool:probe.run", { steps, ...(o.tag ? { tag: o.tag } : {}) }, o.deadlineMs ?? 10_000, { bound: { connection: "probe", account: "default" }, ...o.ref });
