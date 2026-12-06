import { opParts } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import type { Settings } from "../settings/index.ts";

// A module's own settings, through the settings service: `settings.read` (its own keys, plus the few core settings a
// module may phrase its answers in) and `settings.save` (a writer tool's change, `moduleSave`'s rules).

// The core settings a module reads: who the owner is and how times read to them.
const PUBLIC_CORE: readonly string[] = ["owner_name", "owner_email", "timezone", "time_format"];

const Read = z.strictObject({ keys: z.array(z.string().min(1)).max(100) });
const Save = z.strictObject({ changes: z.array(z.strictObject({ key: z.string().min(1), value: z.unknown() })).min(1).max(50) });

export function bindSettingsHostFns(host: ModuleHost, settings: Settings, ws: WorkspaceId): void {
  const own = (module: string, key: string) => settings.catalog(ws).decl(key)?.module === module;
  host.registerHostFn(
    "settings.read",
    Read,
    async (call, args) => {
      const { keys } = Read.parse(args);
      const outside = keys.filter((k) => !own(call.module.name, k) && !PUBLIC_CORE.includes(k));
      if (outside.length) throw new HostRefused(`module ${call.module.name} reads only its own settings, not ${outside.join(", ")}`);
      const rows = await settings.read(ws, keys.map((key) => ({ kind: "setting" as const, key })));
      return Object.fromEntries(rows.map((r) => [r.key.replace(/^setting:/, ""), { value: r.value, rev: r.rev }]));
    },
    () => true,
  );
  host.registerHostFn(
    "settings.save",
    Save,
    async (call, args) => {
      const { changes } = Save.parse(args);
      const p = opParts(call.op);
      if (p?.ns !== "tool") throw new HostRefused("settings.save runs only inside the module's own writer tool");
      // Each change's base is the revision it replaces now: the tool merged its change onto the value it just read.
      const subjects = changes.map((c) => ({ kind: "setting" as const, key: c.key }));
      const revs = new Map((await settings.read(ws, subjects)).map((r) => [r.key, r.rev]));
      const r = await settings.moduleSave(ws, { module: call.module.name, tool: p.rest, ...(call.ref ? { ref: call.ref } : {}) }, changes.map((c) => ({ subject: { kind: "setting", key: c.key }, value: c.value, base: revs.get(`setting:${c.key}`) ?? 0 })));
      if ("code" in r) throw new HostRefused(`${r.code}: ${r.why}`);
      return r;
    },
    (m) => Object.values(m.manifest.settings ?? {}).some((d) => (d.writers ?? []).some((w) => w !== "owner")),
  );
}
