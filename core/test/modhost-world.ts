import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModuleHost, type MarketplaceHeads, type ModuleDirs, type ModuleHost, type ModuleHostOpts, type NetPolicy, type Registry, type RepoTrees, type Sandbox, type SettingsView } from "../src/modhost/index.ts";
import { openStore } from "../src/store/index.ts";
import { seedDefault } from "../src/settings/index.ts";

import type { Executor, ReviewHook } from "../src/writes/index.ts";
import { startCore } from "../src/runtime/index.ts";
import { world, type WorldOpts } from "./fixture.ts";
import { until } from "./until.ts";
import { fileVault } from "./file-vault.ts";

export const fixtures = new URL("./fixtures/modules/", import.meta.url).pathname;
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
  o: { moduleTicks?: boolean; restart?: WorldOpts["restart"]; dirs?: Partial<ModuleDirs>; livenessMs?: number; sandbox?: Sandbox | { unavailable: string }; net?: NetPolicy; credentials?: Record<string, Record<string, string>>; pathTokens?: Record<string, string>; attempts?: number; executor?: Executor; review?: ReviewHook; instance?: { agentRules: Record<string, string> }; http?: boolean; probeKey?: string; board?: string; pins?: ModuleHostOpts["pins"]; serviceUrl?: (module: string, service: string, port: number) => string; settings?: SettingsView; withBoard?: boolean | NonNullable<WorldOpts["board"]>; sources?: WorldOpts["sources"]; consumer?: WorldOpts["consumer"]; sourceNeeds?: WorldOpts["sourceNeeds"]; apps?: WorldOpts["apps"]; repos?: RepoTrees; marketplaces?: MarketplaceHeads; adapter?: ModuleHostOpts["adapter"]; mints?: ModuleHostOpts["mints"]; code?: WorldOpts["sandbox"]; loop?: WorldOpts["loop"]; parts?: WorldOpts["parts"]; leaseSeconds?: number } = {},
) {
  const v = testVault();
  const runDir = mkdtempSync(join(tmpdir(), "ahq-run-"));
  const w = await world({
    ...(o.moduleTicks ? { moduleTicks: true } : {}),
    ...(o.restart ? { restart: o.restart } : {}),
    ...(o.attempts ? { attempts: o.attempts } : {}),
    ...(o.leaseSeconds ? { leaseSeconds: o.leaseSeconds } : {}),
    ...(o.executor ? { executor: o.executor } : {}),
    ...(o.review ? { review: o.review } : {}),
    ...(o.http ? { http: { port: 0 } } : {}),
    ...(o.probeKey ? { probeKey: o.probeKey } : {}),
    ...(o.withBoard ? { board: o.withBoard === true ? { listen: { port: 0 } } : o.withBoard } : {}),
    ...(o.sources ? { sources: o.sources } : {}),
    ...(o.consumer ? { consumer: o.consumer } : {}),
    ...(o.sourceNeeds ? { sourceNeeds: o.sourceNeeds } : {}),
    ...(o.apps ? { apps: o.apps } : {}),
    ...(o.code ? { sandbox: o.code } : {}),
    ...(o.loop ? { loop: o.loop } : {}),
    ...(o.parts ? { parts: o.parts } : {}),
    modules: {
      dirs: { official: join(fixtures, "official"), ...o.dirs },
      runDir,
      vault: v.vault,
      livenessMs: o.livenessMs ?? 30_000,
      // A device sign-in asks the vendor again at once (the fake vendor names a one-second interval).
      deviceWaitMs: () => 10,
      ...(o.sandbox ? { sandbox: o.sandbox } : {}),
      ...(o.net ? { net: o.net } : {}),
      ...(o.instance ? { instance: o.instance } : {}),
      ...(o.board ? { board: o.board } : {}),
      ...(o.pins ? { pins: o.pins } : {}),
      ...(o.serviceUrl ? { serviceUrl: o.serviceUrl } : {}),
      ...(o.settings ? { settings: o.settings } : {}),
      ...(o.repos ? { repos: o.repos } : {}),
      ...(o.marketplaces ? { marketplaces: o.marketplaces } : {}),
      ...(o.adapter ? { adapter: o.adapter } : {}),
      ...(o.mints ? { mints: o.mints } : {}),
      credentials: { headers: async (c) => o.credentials?.[`${c.connection}/${c.account}`], pathToken: async (c) => o.pathTokens?.[`${c.connection}/${c.account}`] },
    },
  });
  const host: ModuleHost | undefined = w.core.modules;
  if (!host) throw new Error("the module host did not start");
  // A second core on the same database and module dirs: what a restart loads. The caller closes it.
  const restart = () =>
    startCore(w.db.url, {
      parts: o.parts ?? {},
      body: async () => ({}),
      secret: () => "test-secret-0123456789-0123456789-0123456789",
      modules: { dirs: { official: join(fixtures, "official"), ...o.dirs }, runDir: mkdtempSync(join(tmpdir(), "ahq-run-")), vault: v.vault, livenessMs: o.livenessMs ?? 30_000, credentials: { headers: async () => undefined }, ws: w.ws },
    });
  return { ...w, host, vault: v, runDir, restart };
}
export type HostWorld = Awaited<ReturnType<typeof hostWorld>>;

/**
 * One start's module load on a world's database and nothing after it: a module host started on `dirs` (no worker runs
 * their code), stopped once it has admitted them. Answers its registry as the start left it.
 */
export async function loadOnce(w: { db: { url: string }; core: { store: Awaited<ReturnType<typeof startCore>>["store"]; identity: Awaited<ReturnType<typeof startCore>>["identity"] }; ws: Parameters<typeof startModuleHost>[1]["ws"] }, dirs: ModuleDirs): Promise<Registry> {
  const runDir = mkdtempSync(join(tmpdir(), "ahq-run-"));
  const host = await startModuleHost(w.core.store, {
    ws: w.ws,
    dirs,
    runDir,
    bundleDir: join(runDir, "bundles"),
    vault: testVault().vault,
    sandbox: { unavailable: "these modules run no worker" },
    databaseUrl: w.db.url,
    admin: () => openStore(w.db.url, { role: "owner" }),
    limits: () => ({ dayUsd: 1000, monthUsd: 5000 }),
    mint: w.core.identity.mintCapToken,
    verify: w.core.identity.verifyCapToken,
    seed: seedDefault,
    timezone: async () => "UTC",
    checkSecret: async () => undefined,
  });
  await host.stop();
  return host.registry;
}

// For a world whose modules declare a loaded source: the kernel queues each source connection's account sync at start, and a
// pending run executes whenever the engine reaches it. A test that adds accounts of its own would see it disconnect them (the sync
// keeps accounts to the connection's sign-ins), so it waits for the run before adding any.
export const accountsSynced = (h: HostWorld) =>
  until("the start-up account sync has run", async () => {
    const r = await h.q("select count(*) filter (where state not in ('completed', 'failed', 'cancelled'))::int as open, count(*)::int as n from absurd.t_runs where task_name = 'accounts'");
    return r[0]?.n >= 1 && r[0]?.open === 0;
  }, 20_000);

// A module world whose journeys drive the module's handlers by hand holds the kernel's delivery to that module: otherwise the
// consumer hands it the same events beside the journey (a second pass over the same rows, real call outcomes landing next to
// the ones a journey names). Held, its subscriptions take the one state the consumer never delivers (`behind`: it lists and
// commits only `active` ones), and their events wait in the log at their positions. `drainModule` is the kernel delivering at a
// moment the journey chose: everything owed, in order, with its real effects, then held again once nothing is moving.
export async function holdModule(h: HostWorld, module: string): Promise<void> {
  await until(`the kernel's delivery to ${module} to settle`, async () => {
    // The consumer's pass is joined, so none is in flight; the hold then commits only where that pass left nothing owed and
    // the engine has nothing to run (a call's send is a run, and its outcome a new event), checked in the same statement.
    await h.core.pass();
    const failed = await h.q("select subject, why from core.dispositions where workspace_id = $1 and subject_kind = 'subscription' and outcome = 'poison' and subject in (select 'subscription:' || id from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2)", [h.ws, module]);
    if (failed.length) throw new Error(`the kernel's delivery to ${module} poisoned an event: ${JSON.stringify(failed)}`);
    const held = await h.q(
      `update core.subscriptions set state = 'behind' where workspace_id = $1 and owner_kind = 'module' and module = $2
         and not exists (select 1 from absurd.t_runs where state in ('pending', 'running'))
         and not exists (select 1 from core.subscriptions s where s.workspace_id = $1 and s.owner_kind = 'module' and s.module = $2 and s.state = 'active'
           and s.position < (select coalesce(max(position), 0) from events.log where workspace_id = $1))
       returning id`,
      [h.ws, module],
    );
    return held.length > 0 || undefined;
  }, 20_000);
  // A pass the backstop timer started between the join above and the hold listed these subscriptions while they were active, and
  // would hand the module whatever a journey logs next: it is joined too, so none is left holding them.
  await h.core.pass();
}
export async function drainModule(h: HostWorld, module: string): Promise<void> {
  await h.q("update core.subscriptions set state = 'active' where workspace_id = $1 and owner_kind = 'module' and module = $2", [h.ws, module]);
  await holdModule(h, module);
}

// The probe's tool runs these host calls in order and returns each result or error.
// A `tag` keeps the run's results in the worker once it finishes, for a later `{ recall: tag }` step.
export const probe = (h: HostWorld, steps: unknown[], o: { deadlineMs?: number; ref?: Parameters<ModuleHost["workers"]["invoke"]>[4]; tag?: string } = {}) =>
  h.host.workers.invoke("probe", "tool:probe.run", { steps, ...(o.tag ? { tag: o.tag } : {}) }, o.deadlineMs ?? 10_000, { bound: { connection: "probe", account: "default" }, ...o.ref });
