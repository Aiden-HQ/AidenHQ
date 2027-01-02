import { z } from "zod";
import { errText, isMap, type Refusal } from "../kinds/index.ts";
import { authOf, signingSecret } from "./connection.ts";
import type { Vault } from "./moddb.ts";
import type { SigninMark } from "./status.ts";
import { tooShort } from "./redact.ts";
import type { LoadedModule, Registry } from "./registry.ts";

// A module's pasted secrets live in the vault at `secrets/<module>/<name>`, an organisation's displaced owner value at
// `secrets-aside/<module>/<name>`. This file is the only builder of those names; the updater (which can't import modhost)
// keeps its own copy of the first.

/** The vault name of a module's secret. */
export const moduleSecretName = (module: string, name: string): string => `secrets/${module}/${name}`;
const asideName = (module: string, name: string) => `secrets-aside/${module}/${name}`;

/** A module secret's stored text, for the kernel's own use (a sign-in client, a header it sets); never handed back. */
export const readModuleSecret = (vault: Pick<Vault, "get">, module: string, name: string): string | undefined => vault.get(moduleSecretName(module, name));

/** The secrets the owner may paste for a module: its host-bound `secrets`, its sign-in clients' values and its setup
 *  flows' paste steps. */
export function pasteableSecrets(m: Pick<LoadedModule, "manifest">): string[] {
  const clients = Object.values(m.manifest.connections ?? {}).flatMap((c) => {
    const auth = authOf(c);
    return auth.kind === "oauth" ? [auth.client?.id_secret, auth.client?.secret_secret] : [signingSecret(auth)];
  });
  const pasted = (m.manifest.setup_flows ?? []).flatMap((f) => f.steps.map((s) => (s.kind === "paste" ? s.secret : undefined)));
  return [...new Set([...Object.keys(m.manifest.secrets ?? {}), ...clients, ...pasted].filter((s): s is string => typeof s === "string"))];
}

// A map secret's file as JSON: entries by key, each a record of string fields; anything else reads as no entries.
const MapFile = z.record(z.string(), z.unknown());
const Entry = z.record(z.string(), z.unknown());
/** One entry's field, from a map secret's file text: undefined unless the entry exists (as its own key) and the field is a non-empty string. */
export function entryField(raw: string | undefined, key: string, field: string): string | undefined {
  let json: unknown;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    return undefined;
  }
  const map = MapFile.safeParse(json);
  if (!map.success || !Object.hasOwn(map.data, key)) return undefined;
  // Each entry stands alone: a malformed sibling takes nothing from this one.
  const entry = Entry.safeParse(map.data[key]);
  const v = entry.success ? entry.data[field] : undefined;
  return typeof v === "string" && v !== "" ? v : undefined;
}
/** The keys of a map secret's file text that have `field`, sorted. */
export function entryKeys(raw: string | undefined, field: string): string[] {
  let json: unknown;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    return [];
  }
  const map = MapFile.safeParse(json);
  return map.success ? Object.keys(map.data).filter((k) => entryField(raw, k, field) !== undefined).sort() : [];
}

const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The settings' check of a pasted or cleared secret (its declared shape, then the module's own hook), given at composition. */
export type SecretCheck = (s: { module: string; name: string; key?: string; op: "set" | "clear"; value?: unknown; issued?: true }) => Promise<Refusal | undefined>;
type Saved = Promise<{ ok: true } | Refusal>;

export type ModuleSecrets = {
  get(module: string, name: string): string | undefined;
  // Whether a pasteable secret holds a value (never the value).
  saved(module: string, name: string): boolean;
  // A JSON-map secret's keys (never a value).
  keys(module: string, secret: string): string[];
  // The owner's own value (pasted, or issued by the vendor to the owner's own press), checked first; empty clears it. A
  // connection signing with it holds it as its credential too. An organisation's later return to own apps keeps it.
  // `issued`: the vendor gave the value (a sign-in or a create), so the module's declared vendor probe of a pasted value is skipped.
  ownerSave(module: string, name: string, value: string, o?: { issued?: true }): Saved;
  // A value the owner saved before, carried whole (a map secret's every entry included): the kernel's own
  // checks only (declared, a credential's length, a declared pattern), never the module's hook, which judges one press.
  put(module: string, name: string, value: string): Saved;
  // One entry of a JSON-map secret, checked first; null clears the key.
  ownerSaveEntry(module: string, secret: string, key: string, entry: Record<string, string> | null): Saved;
  // An organisation's shared values over the owner's own, all or nothing: `set` keeps the owner's value aside the first
  // time; `unset` puts it back (one the owner pasted since stays). A failed write restores everything it touched.
  shareSet(set: { module: string; secret: string; value: string }[], unset: { module: string; secret: string }[]): Saved;
};

export function moduleSecrets(d: {
  vault: Vault;
  registry: Pick<Registry, "modules">;
  // The credential store (credentials.ts), where a connection signing with a secret holds it.
  creds: { put(connection: string, account: string, token: { access_token: string }, still?: undefined, by?: SigninMark | null): Promise<unknown>; accounts(connection: string): Promise<{ account: string }[]>; remove(connection: string, account: string): Promise<unknown> };
  check: SecretCheck;
  // The connections read the changed secret again: a sign-in client's id may be what saved accounts were granted to.
  rebind(): Promise<void>;
  // A module setting changed: a connection signed by a map reads connected from its first entry on.
  changed(): Promise<void>;
  // The owner replaced an entry of a map secret: an agent's own app was given new tokens.
  reentered(module: string, secret: string): Promise<void>;
}): ModuleSecrets {
  const get = (module: string, name: string) => readModuleSecret(d.vault, module, name);
  const undeclared = (module: string, name: string): Refusal | undefined => {
    const m = d.registry.modules.get(module);
    return m && pasteableSecrets(m).includes(name) ? undefined : { kind: "refused", code: "not_found", why: `${module} declares no secret ${name}` };
  };
  const signingWith = (module: string, name: string) => Object.entries(d.registry.modules.get(module)?.manifest.connections ?? {}).filter(([, c]) => signingSecret(authOf(c)) === name);
  // A secret a connection signs with is a credential, held to a credential's shortest length; an empty one clears it.
  const shortCredential = (module: string, name: string, value: string): Refusal | undefined => {
    const why = value && signingWith(module, name).length ? tooShort(value) : undefined;
    return why ? { kind: "refused", code: "invalid", why } : undefined;
  };
  // `by`: the owner's own press (credentials.ts `put`), or null for a value no person gave now.
  const write = async (module: string, name: string, value: string, by: SigninMark | null): Promise<{ ok: true }> => {
    if (value) await d.vault.put(moduleSecretName(module, name), value);
    // Cleared in place (an empty file reads as unset): a container that mounted the file keeps reading the same inode when a value is pasted again.
    else if (get(module, name) !== undefined) await d.vault.put(moduleSecretName(module, name), "");
    for (const [connection] of signingWith(module, name)) {
      if (value) await d.creds.put(connection, "default", { access_token: value }, undefined, by);
      else for (const a of await d.creds.accounts(connection)) await d.creds.remove(connection, a.account);
    }
    await d.rebind();
    return { ok: true };
  };
  const readMap = (module: string, secret: string): Record<string, unknown> => {
    const raw = get(module, secret);
    if (raw === undefined || raw === "") return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isMap(parsed)) throw new Error(`secret ${module}/${secret} is not a JSON map`);
    return parsed;
  };

  return {
    get,
    saved: (module, name) => (get(module, name) ?? "") !== "",
    keys: (module, secret) => Object.keys(readMap(module, secret)).filter((k) => MAP_KEY.test(k)),
    async ownerSave(module, name, value, o) {
      // Declared is read after the module's hook answers: a module turned off meanwhile keeps nothing.
      const bad = (await d.check(value ? { module, name, op: "set", value, ...(o?.issued ? { issued: true as const } : {}) } : { module, name, op: "clear" })) ?? undeclared(module, name) ?? shortCredential(module, name, value);
      if (bad) return bad;
      await d.vault.remove(asideName(module, name));
      // A value the vendor gave with a sign-in is part of that one sign-in.
      return write(module, name, value, o?.issued ? { borrowed: true } : {});
    },
    async put(module, name, value) {
      const bad = undeclared(module, name) ?? shortCredential(module, name, value);
      if (bad) return bad;
      const pattern = d.registry.modules.get(module)?.manifest.secrets?.[name]?.shape?.pattern;
      if (pattern && value && !new RegExp(pattern).test(value)) return { kind: "refused", code: "invalid", why: `${name} doesn't have its declared shape` };
      await d.vault.remove(asideName(module, name));
      return write(module, name, value, null);
    },
    async ownerSaveEntry(module, secret, key, entry) {
      if (!MAP_KEY.test(key)) return { kind: "refused", code: "invalid", why: `bad secret map key ${key}` };
      // A shape with fields describes one entry; a pattern describes the whole map's text, so the entry is checked as a map holding just this key.
      const fields = d.registry.modules.get(module)?.manifest.secrets?.[secret]?.shape?.fields;
      const value = entry && (fields ? entry : JSON.stringify({ [key]: entry }));
      const bad = (await d.check({ module, name: secret, key, op: entry ? "set" : "clear", ...(value ? { value } : {}) })) ?? undeclared(module, secret);
      if (bad) return bad;
      const map = readMap(module, secret);
      const replaced = entry !== null && key in map;
      if (entry === null) delete map[key];
      else map[key] = entry;
      await d.vault.put(moduleSecretName(module, secret), JSON.stringify(map));
      await d.changed();
      if (replaced) await d.reentered(module, secret);
      return { ok: true };
    },
    async shareSet(set, unset) {
      for (const c of [...set, ...unset]) {
        const bad = undeclared(c.module, c.secret);
        if (bad) return bad;
      }
      for (const c of set) {
        const short = shortCredential(c.module, c.secret, c.value);
        if (short) return short;
      }
      const touched = [...set, ...unset].map((c) => ({ ...c, value: get(c.module, c.secret), aside: d.vault.get(asideName(c.module, c.secret)) }));
      try {
        for (const c of set) {
          if (d.vault.get(asideName(c.module, c.secret)) === undefined) await d.vault.put(asideName(c.module, c.secret), JSON.stringify({ v: get(c.module, c.secret) ?? null }));
          await write(c.module, c.secret, c.value, null);
        }
        for (const c of unset) {
          const aside = d.vault.get(asideName(c.module, c.secret));
          if (aside === undefined) continue;
          await write(c.module, c.secret, z.object({ v: z.string().nullable() }).parse(JSON.parse(aside)).v ?? "", null);
          await d.vault.remove(asideName(c.module, c.secret));
        }
        return { ok: true };
      } catch (e) {
        for (const t of touched.reverse()) {
          await write(t.module, t.secret, t.value ?? "", null);
          if (t.aside === undefined) await d.vault.remove(asideName(t.module, t.secret));
          else await d.vault.put(asideName(t.module, t.secret), t.aside);
        }
        return { kind: "refused", code: "refused", why: `the organisation's values could not be saved: ${errText(e)}` };
      }
    },
  };
}
