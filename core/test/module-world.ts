// One module under test, loaded beside stand-ins for the modules it names. Each test file writes its own stand-ins (their
// manifests and canned answers stay beside the journeys that read them); the world checks every connection and tool a
// stand-in declares against the real modules' manifests, so a tool renamed or moved to another class in the real module
// fails here instead of leaving the stand-in green.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostWorld, type HostWorld } from "./modhost-world.ts";

const MODULES = new URL("../modules/", import.meta.url).pathname;
const CLASSES = ["read", "write", "destructive"] as const;
type Class = (typeof CLASSES)[number];
type Tools = Partial<Record<Class, string[]>>;
type Manifest = { connections?: Record<string, { tools?: Tools & { named?: string[] } }>; agents?: Record<string, unknown> };

/** A stand-in module: its manifest body (after the header), its worker source, one migration, skills and any other files. */
export type Stub = { manifest: string; main?: string; migration?: string; skills?: string[]; files?: Record<string, string> };

let real: Map<string, { module: string; tools: Map<string, Class> }> | undefined;
// Every connection the real modules declare, with each tool's class.
function realConnections() {
  if (real) return real;
  real = new Map();
  for (const module of readdirSync(MODULES)) {
    let text: string;
    try {
      text = readFileSync(join(MODULES, module, "manifest.yaml"), "utf8");
    } catch {
      continue;
    }
    const m = Bun.YAML.parse(text) as Manifest;
    for (const [name, c] of Object.entries(m.connections ?? {})) {
      // A `named` tool is a read tool listed once (M35).
      const named = (c.tools?.named ?? []).map((t) => [t, "read"] as const);
      real.set(name, { module, tools: new Map([...named, ...CLASSES.flatMap((k) => (c.tools?.[k] ?? []).map((t) => [t, k] as const))]) });
    }
  }
  return real;
}

/** What a stand-in declares that no real module does: a connection, a tool, or a tool under another class. */
export function stubDrift(name: string, manifest: string): string[] {
  const m = (Bun.YAML.parse(manifest) ?? {}) as Manifest;
  const out: string[] = [];
  for (const [conn, c] of Object.entries(m.connections ?? {})) {
    const r = realConnections().get(conn);
    if (!r) {
      out.push(`${name}: no real module declares the connection ${conn}`);
      continue;
    }
    for (const k of CLASSES) {
      for (const tool of c.tools?.[k] ?? []) {
        const has = r.tools.get(tool);
        if (!has) out.push(`${name}: ${conn}.${tool} is not a tool of ${r.module}'s ${conn}`);
        else if (has !== k) out.push(`${name}: ${conn}.${tool} is ${k} here but ${has} in ${r.module}`);
      }
    }
  }
  return out;
}

/** `real`: other real modules loaded as they ship; `edit`: a file of the module's copy (by path inside it) rewritten before it loads. */
type RootOpts = { module: string; stubs?: Record<string, Stub>; real?: string[]; edit?: Record<string, (text: string) => string> };

export function moduleRoot(o: RootOpts): string {
  const stubs = o.stubs ?? {};
  const drift = Object.entries(stubs).flatMap(([name, s]) => stubDrift(name, s.manifest));
  if (drift.length) throw new Error(`stand-ins that no longer match the real modules:\n${drift.join("\n")}`);
  const dir = mkdtempSync(join(tmpdir(), `ahq-${o.module}-`));
  for (const name of [o.module, ...(o.real ?? [])]) cpSync(join(MODULES, name), join(dir, name), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [file, f] of Object.entries(o.edit ?? {})) writeFileSync(join(dir, o.module, file), f(readFileSync(join(dir, o.module, file), "utf8")));
  for (const [name, s] of Object.entries(stubs)) {
    const at = join(dir, name);
    // The files come first so a stand-in's own manifest (the one checked above) is the one written.
    const files: Record<string, string> = {
      ...s.files,
      "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`,
      "src/main.ts": s.main ?? "export default { tools: {} };\n",
      ...(s.migration ? { "migrations/0001_stub.sql": s.migration } : {}),
      ...Object.fromEntries(Object.keys((Bun.YAML.parse(s.manifest) as Manifest | null)?.agents ?? {}).map((a) => [`agents/${a}/AGENTS.md`, "A stand-in agent.\n"])),
      ...Object.fromEntries((s.skills ?? []).map((k) => [`skills/${k}/SKILL.md`, `---\nname: ${k}\ndescription: A stand-in skill.\n---\nStand-in.\n`])),
    };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(at, f)), { recursive: true });
      writeFileSync(join(at, f), text);
    }
  }
  return dir;
}

/** The chief of staff every module's agents report to. */
export const CHIEF_OF_STAFF: Stub = { manifest: "agents:\n  chief-of-staff: { name: Aiden }" };

/** `root`: a folder `moduleRoot` wrote before (a restart loads the same one). */
export async function moduleWorld(o: RootOpts & { root?: string } & Omit<NonNullable<Parameters<typeof hostWorld>[0]>, "dirs">): Promise<HostWorld & { dir: string }> {
  const { module, stubs, real: copies, edit, root, ...opts } = o;
  const dir = root ?? moduleRoot({ module, ...(stubs ? { stubs } : {}), ...(copies ? { real: copies } : {}), ...(edit ? { edit } : {}) });
  const h = await hostWorld({ livenessMs: 5_000, ...opts, dirs: { official: dir } });
  const refused = h.host.registry.refused;
  if (refused.size || !h.host.registry.modules.has(module)) throw new Error(`${module} did not load: ${JSON.stringify([...refused])}`);
  return Object.assign(h, { dir });
}

/** Saves a setting as the owner does from the Board. */
export async function saveSetting(h: HostWorld, key: string, value: unknown): Promise<void> {
  const subject = { kind: "setting" as const, key };
  const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
  const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
  if (!("revision" in r)) throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
}
