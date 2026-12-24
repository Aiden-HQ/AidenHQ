import { HostFns, opParts } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused, onDemandServices, pasteableSecrets, serviceSettings, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { manifestFacts, reposAt, type ModuleFacts, type Settings, type SettingsPorts } from "../settings/index.ts";

// The settings service bound to the module registry: its catalog reads each loaded manifest (`registrySettingsPorts`),
// and a module reaches its own settings through `settings.read` (its own keys, plus the core settings it may phrase its
// answers in) and `settings.save` (a writer tool's change, `moduleSave`'s rules; or its own subscriber's, `moduleCodeSave`'s).

// The core settings any module may read, settings of its own or none: how times read to the owner, who the owner is, and
// `code_agent` (the delegation key: the agent that takes code work, read by any module that files such work).
const CORE_READS: readonly string[] = ["timezone", "time_format", "owner_name", "owner_email", "agent_signature", "code_agent"];

const Read = HostFns["settings.read"].args;
// `base`: the revision the tool computed its value from, so a change made since is refused rather than overwritten.
const Save = HostFns["settings.save"].args;


function factsOf(m: LoadedModule): ModuleFacts {
  return {
    name: m.name,
    tier: m.tier,
    ...manifestFacts(m.manifest),
    // An adapter's connection runs in the release's own container for the module (`foreign` in the release manifest), as a service of its own does.
    foreign: m.manifest.services !== undefined || Object.values(m.manifest.connections ?? {}).some((c) => c.transport.kind === "adapter"),
    serviceSettings: serviceSettings(m.manifest.services),
    onDemand: onDemandServices(m.manifest),
    ...(m.manifest.adapter_env ? { adapterEnv: m.manifest.adapter_env } : {}),
    validates: m.bundle !== undefined,
    // Every secret the owner may paste: shapes come from the host-bound declarations.
    secrets: Object.fromEntries(pasteableSecrets(m).map((k) => [k, { ...(m.manifest.secrets?.[k]?.shape ? { shape: m.manifest.secrets[k].shape } : {}), ...(m.manifest.secret_probes?.[k] ? { probe: m.manifest.secret_probes[k] } : {}) }])),
  };
}

/**
 * The settings ports of a running module host: every loaded module's declarations, and the
 * module's own `hook:validate` (a module without one validates nothing). `host` is read lazily: settings start first.
 */
export function registrySettingsPorts(ws: WorkspaceId, host: () => ModuleHost | undefined): SettingsPorts {
  // The same list while the same revisions run, so the settings catalog is built once per module set.
  let last: { mods: LoadedModule[]; facts: ModuleFacts[] } = { mods: [], facts: [] };
  const facts = () => {
    const mods = [...(host()?.registry.modules.values() ?? [])];
    if (mods.length !== last.mods.length || mods.some((m, i) => m !== last.mods[i])) last = { mods, facts: mods.map(factsOf) };
    return last.facts;
  };
  return {
    // The registry is one workspace's: another workspace sees no modules, and is never validated against them.
    modules: (w) => (w === ws ? facts() : []),
    // An off module is known from the shipped catalogue; with no module host yet, only the owner turns one on.
    ownerTurnsOn: (module) => host()?.catalogue().some((m) => m.name === module && m.ownerGranted) ?? true,
    organisations: (w) => (w === ws ? (host()?.organisations() ?? []) : []),
    shareSecrets: async (set, unset) => host()?.secrets.shareSet(set, unset) ?? { kind: "refused", code: "not_wired", why: "no module host runs in this build" },
    validate: async (w, module, input) => {
      const h = host();
      if (!h || w !== ws) return { ok: true };
      const r = await h.workers.invoke(module, "hook:validate", input, 10_000);
      if (!("ok" in r)) {
        if (r.error === "no_handler") return { ok: true };
        throw new Error(`${module}'s hook:validate failed: ${r.why}`);
      }
      return Verdict.parse(r.value);
    },
  };
}
const Verdict = z.union([z.strictObject({ ok: z.literal(true) }), z.strictObject({ ok: z.literal(false), errors: z.array(z.strictObject({ field: z.string(), message: z.string() })) })]);

export function bindSettingsHostFns(host: ModuleHost, settings: Settings, ws: WorkspaceId): void {
  const own = (module: string, key: string) => settings.catalog(ws).decl(key)?.module === module;
  host.registerHostFn(
    "settings.read",
    Read,
    async (call, args) => {
      const { keys } = Read.parse(args);
      const named = (k: string) => settings.catalog(ws).decl(k)?.decl.read_by?.includes(call.module.name) === true;
      const outside = keys.filter((k) => !own(call.module.name, k) && !CORE_READS.includes(k) && !named(k));
      if (outside.length) throw new HostRefused(`module ${call.module.name} reads only its own settings, not ${outside.join(", ")}`);
      const rows = await settings.read(ws, keys.map((key) => ({ kind: "setting" as const, key })));
      return Object.fromEntries(rows.map((r) => [r.key.replace(/^setting:/, ""), { value: r.value, rev: r.rev }]));
    },
    () => true,
    true,
  );
  // The repos a feed covers: each loaded module's setting that names the caller in `read_by` and says where it lists repos (`feed_repos`).
  host.registerHostFn(
    "settings.feed_repos",
    HostFns["settings.feed_repos"].args,
    async (call) => {
      const loaded = new Set(host.loaded());
      const lists = [...host.registry.modules.values()].filter((m) => loaded.has(m.name)).flatMap((m) => Object.entries(m.manifest.settings ?? {}).filter(([, d]) => d.feed_repos !== undefined && d.read_by?.includes(call.module.name) === true).map(([key, d]) => ({ key, pointer: d.feed_repos ?? "" })));
      if (!lists.length) return [];
      const rows = new Map((await settings.read(ws, lists.map((l) => ({ kind: "setting" as const, key: l.key })))).map((r) => [r.key.replace(/^setting:/, ""), r.value]));
      return [...new Set(lists.flatMap((l) => reposAt(rows.get(l.key), l.pointer)))];
    },
    () => true,
  );
  host.registerHostFn(
    "settings.save",
    Save,
    async (call, args) => {
      const { changes } = Save.parse(args);
      const p = opParts(call.op);
      // The module's own subscriber with no agent (a work pass: an event delivery is db-only, so never reaches here): its own code's change, from the revision it read.
      if (p?.ns === "subscriber" && !call.ref) {
        if (changes.some((c) => c.base === undefined)) throw new HostRefused("a subscriber's settings.save names the revision it read (base)");
        const r = await settings.moduleCodeSave(ws, call.module.name, changes.map((c) => ({ subject: { kind: "setting", key: c.key }, value: c.value, base: c.base ?? 0 })));
        if ("code" in r) throw new HostRefused(`${r.code}: ${r.why}`);
        return r;
      }
      if (p?.ns !== "tool") throw new HostRefused("settings.save runs only inside the module's own writer tool or its own subscriber");
      // A change without a base replaces the revision current now.
      const subjects = changes.map((c) => ({ kind: "setting" as const, key: c.key }));
      const revs = new Map((await settings.read(ws, subjects)).map((r) => [r.key, r.rev]));
      const r = await settings.moduleSave(ws, { module: call.module.name, tool: p.rest, ...(call.ref ? { ref: call.ref } : {}) }, changes.map((c) => ({ subject: { kind: "setting", key: c.key }, value: c.value, base: c.base ?? revs.get(`setting:${c.key}`) ?? 0 })));
      if ("code" in r) throw new HostRefused(`${r.code}: ${r.why}`);
      return r;
    },
    (m) => Object.values(m.manifest.settings ?? {}).some((d) => (d.writers ?? []).some((w) => w !== "owner")),
  );
}
