import type { Vault } from "./moddb.ts";

// A module's JSON-map secret (one entry per key, such as an agent's own app tokens) in the vault file
// `secrets/<module>/<secret>`: which keys are set, never a value, and one key's whole entry written or cleared. The
// caller has checked the entry against the secret's declared shape (`checkSecret`) before it gets here.

const MAP_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type SecretMaps = {
  keys(module: string, secret: string): string[];
  // `entry` null clears the key.
  put(module: string, secret: string, key: string, entry: Record<string, string> | null): void;
};

export function secretMaps(vault: Vault): SecretMaps {
  const file = (module: string, secret: string) => `secrets/${module}/${secret}`;
  const read = (module: string, secret: string): Record<string, unknown> => {
    const raw = vault.get(file(module, secret));
    if (raw === undefined || raw === "") return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isMap(parsed)) throw new Error(`secret ${module}/${secret} is not a JSON map`);
    return parsed;
  };
  return {
    keys: (module, secret) => Object.keys(read(module, secret)).filter((k) => MAP_KEY.test(k)),
    put(module, secret, key, entry) {
      if (!MAP_KEY.test(key)) throw new Error(`bad secret map key ${key}`);
      const map = read(module, secret);
      if (entry === null) delete map[key];
      else map[key] = entry;
      vault.put(file(module, secret), JSON.stringify(map));
    },
  };
}
