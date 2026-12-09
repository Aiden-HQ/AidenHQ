import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Every write a legacy install can file (`records.kind`), read from the legacy source at test time: the official modules'
// `writes:` kinds, the kernel's own kinds and codehost-local's (declared in code), and every write or destructive connection tool
// (an ordinary connection write is filed as `conn.tool`, unwrapped to `<connection>.<tool>`). Test-time only.

const REPO = join(import.meta.dirname, "../../../..");

export type LegacyKinds = {
  /** Each declared kind with the `connection.tool`s its module routed into it (none for a kernel or executor kind). */
  kinds: { kind: string; tools: string[] }[];
  /** Every write or destructive tool of a legacy module's connections not routed into a kind. */
  tools: string[];
  /** Every tool of a legacy module's connections, of any class (a grant names them all). */
  every: string[];
};

type Mod = { writes?: Record<string, { tools?: string[] }>; connections?: Record<string, { tools?: { read?: string[]; write?: string[]; destructive?: string[] } }> };

export async function legacyKinds(): Promise<LegacyKinds> {
  const kinds: LegacyKinds["kinds"] = [];
  const routed = new Set<string>();
  const written: string[] = [];
  const every: string[] = [];
  const modules = join(REPO, "modules");
  for (const name of readdirSync(modules)) {
    const file = join(modules, name, "module.yaml");
    if (!existsSync(file)) continue;
    const def = Bun.YAML.parse(readFileSync(file, "utf8")) as Mod;
    const conns = Object.entries(def.connections ?? {});
    for (const [c, v] of conns) {
      for (const t of [...(v.tools?.write ?? []), ...(v.tools?.destructive ?? [])]) written.push(`${c}.${t}`);
      for (const t of [...(v.tools?.read ?? []), ...(v.tools?.write ?? []), ...(v.tools?.destructive ?? [])]) every.push(`${c}.${t}`);
    }
    for (const [k, w] of Object.entries(def.writes ?? {})) {
      const tools = (w.tools ?? []).map((t) => `${conns.find(([, v]) => [...(v.tools?.write ?? []), ...(v.tools?.destructive ?? [])].includes(t))?.[0]}.${t}`);
      for (const t of tools) routed.add(t);
      kinds.push({ kind: k.includes(".") ? k : `${name}.${k}`, tools });
    }
  }
  // Declared in code: the kernel's own kinds and the local code host's (a variable path keeps them out of the core's import graph).
  const kernel = (await import(join(REPO, "kernel/src/kinds.ts"))) as { KERNEL_KINDS: Record<string, { tools: string[] }> };
  const local = (await import(join(REPO, "modules/codehost-local/src/kinds.ts"))) as { LOCAL_KINDS: Record<string, { tools: string[] }> };
  for (const [kind, k] of [...Object.entries(kernel.KERNEL_KINDS), ...Object.entries(local.LOCAL_KINDS)]) {
    kinds.push({ kind, tools: k.tools });
    for (const t of k.tools) routed.add(t);
  }
  return { kinds, tools: [...new Set(written)].filter((t) => !routed.has(t)), every: [...new Set(every)] };
}
