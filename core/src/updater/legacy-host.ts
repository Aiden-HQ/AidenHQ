// What the retired cutover left of the legacy install, as legacy's own settings place it: legacy-reclaim.ts decides which of it
// goes and when. Read only: nothing here removes anything.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { type Exec, exec as realExec, reason } from "./host.ts";

/** What a final cutover may remove of legacy (legacy-reclaim.ts decides which and when), as legacy's own settings place it: `scratch`
 * no rollback needs, `rollback` the stores a rollback to legacy would need, and the paths nothing may touch. Unresolved settings
 * stay as written (the guard refuses them). */
export type Leftovers = { home: string; root: string; scratch: string[]; rollback: string[]; volumes: string[]; images: string[]; protect: string[] };
// The warehouse's data volume as its compose file names it (modules/warehouse/apps/warehouse/compose.yaml `pgdata`).
const WAREHOUSE_DATA = "app-warehouse_pgdata";

export async function legacyLeftovers(o: { root: string; exec?: Exec }): Promise<Leftovers> {
  const root = o.root;
  const run = o.exec ?? realExec;
  const ok = async (argv: string[], what: string) => {
    const r = await run(argv);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${reason(r)}`);
    return r;
  };
  // As aidenhq-freeze resolves it: `AIDENHQ_DATA_DIR` in the checkout's .env, relative to the checkout, else `data`.
  const dataDir = () => {
    const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
    const set = [...env.matchAll(/^\s*AIDENHQ_DATA_DIR=["']?([^"'\n]*)["']?\s*$/gm)].pop()?.[1]?.trim() || "data";
    return isAbsolute(set) ? set : join(root, set);
  };
  // The setting's own path, not where a link in it leads: the reclaim removes a link, never its target.
  const dataSet = dataDir();
  // The checkout's owner ran the legacy units, the kernel and its stores.
  let name: string | null = null;
  const userName = async () => (name ??= (await ok(["id", "-nu", String(statSync(root).uid)], "reading the legacy user")).out.trim());
  const envOf = () => (existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "");
  const envValue = (key: string) => [...envOf().matchAll(new RegExp(`^\\s*${key}=["']?([^"'\\n]+)["']?\\s*$`, "gm"))].pop()?.[1]?.trim();
  const home = async () => (await ok(["getent", "passwd", await userName()], "reading the legacy user's home")).out.split(":")[5]?.trim() || join("/home", await userName());
  // A `.env` directory setting as legacy's scripts read it: `~` and `$HOME` are the user's home, a relative one is the checkout's.
  const envDir = async (key: string, fallback: string) => {
    const raw = envValue(key);
    if (!raw) return fallback;
    const dir = raw.replace(/^~(?=\/|$)/, await home()).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, await home());
    return isAbsolute(dir) ? dir : join(root, dir);
  };
  // As the legacy runner reads it (kernel/src/sandbox-config.ts): `runner.yaml` in `AIDENHQ_CONFIG_DIR`, a missing or null key its default.
  const runnerDir = async (key: "state_dir" | "work_dir", fallback: string) => {
    const file = join(await envDir("AIDENHQ_CONFIG_DIR", join(root, "config")), "runner.yaml");
    const doc = z.record(z.string(), z.unknown()).safeParse(existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : null);
    const value = doc.success ? doc.data[key] : undefined;
    if (value !== undefined && value !== null && (typeof value !== "string" || !value)) throw new Error(`${file}: ${key} is not a folder path`);
    const set = typeof value === "string" ? value : fallback;
    return set.startsWith("~/") ? join(await home(), set.slice(2)) : isAbsolute(set) ? set : join(root, set);
  };
  // As legacy's apply reads it (ops/setup.sh `vault_expand`): `~`, `$HOME` and `${HOME}` stand for the legacy user's home; the .env is
  // never executed, so any other expansion is not resolved (the folder is then not mounted).
  const notesVault = async (raw: string | undefined) => {
    if (!raw) return null;
    const dir = raw.replace(/^~(?=\/|$)/, await home()).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, await home());
    return !dir.includes("$") && isAbsolute(dir) && existsSync(dir) ? dir : null;
  };
  const vaultDir = async () => {
    const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
    const set = [...env.matchAll(/^\s*AIDENHQ_SECRETS_DIR=["']?([^"'\n]+)["']?\s*$/gm)].pop()?.[1];
    // A relative setting is the checkout's own (bootstrap.sh makes it there), never the cutover's working directory.
    return set ? (isAbsolute(set) ? set : join(root, set)) : join(await home(), ".config", "aidenhq");
  };
  const warehouseVolumes = async () => {
    const r = await ok(["docker", "volume", "ls", "-q", "--filter", "label=com.docker.compose.project=app-warehouse"], "listing the warehouse's volumes");
    const named = (await run(["docker", "volume", "inspect", "-f", "{{.Name}}", WAREHOUSE_DATA])).code === 0 ? [WAREHOUSE_DATA] : [];
    return [...new Set([...r.out.split("\n").map((l) => l.trim()).filter(Boolean), ...named])].sort();
  };
  const h = await home();
  // Only legacy's generation archives: the folder is shared with the drill's own checkpoints.
  const ckpt = await envDir("AIDENHQ_CHECKPOINT_DIR", join(h, "checkpoints"));
  const gens = existsSync(ckpt) && lstatSync(ckpt).isDirectory() ? readdirSync(ckpt).filter((n) => /^gen-[0-9]+$/.test(n)).map((n) => join(ckpt, n)) : [];
  // Legacy's computer images and instance images (keep-labelled, so no prune takes them), by tag.
  const tags = (await ok(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], "listing images")).out.split("\n").map((l) => l.trim());
  const images = tags.filter((t) => (t.startsWith("aidenhq/computer:") || t.startsWith("aidenhq-local/")) && !t.endsWith(":<none>"));
  const remote = envValue("AIDENHQ_INSTANCE_REMOTE");
  return {
    home: h,
    root,
    scratch: [
      await runnerDir("work_dir", "~/aidenhq-work"),
      await runnerDir("state_dir", "~/.local/state/aidenhq-runner"),
      join(h, ".local", "state", "aidenhq-computers"),
      await envDir("AIDENHQ_SOURCES_DIR", join(h, ".cache", "aidenhq", "sources")),
      join(h, ".local", "bin", "aidenhq-apply"),
      join(h, ".aidenhq", "bin", "disk-guard.sh"),
    ],
    rollback: [dataSet, await envDir("AIDENHQ_STATE_DIR", join(h, ".local", "state", "aidenhq")), ...gens],
    volumes: await warehouseVolumes(),
    images,
    protect: [
      await envDir("AIDENHQ_INSTANCE_DIR", join(h, "aidenhq-instance")),
      join(h, "aidenhq-instance"),
      join(h, "aidenhq-instance.git"),
      ...(remote && isAbsolute(remote) ? [remote] : []),
      await vaultDir(),
      join(h, ".config", "aidenhq"),
      join(h, ".local", "share", "aidenhq"),
      ...[await notesVault(envValue("VAULT_DIR"))].filter((v): v is string => v !== null),
      // A kube install's app folders: the cutover copies only some of them into the new core.
      join(dataSet, "apps", ".volumes"),
    ],
  };
}
