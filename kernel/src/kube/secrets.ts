// Hosted secrets (docs/design/hosted.md): the kernel, compile and Paperclip setup read and write the vault folder exactly as
// self-hosted does (AIDENHQ_SECRETS_DIR), here a memory-backed folder. At start it is filled from the two Kubernetes Secrets the
// pod mounts: the runtime one (the kernel's own writes, KMS-encrypted by the cluster), then the static one (ESO's, which wins).
// After the steps that write secrets (bootstrap, each apply, a module's saved secret before its restart) `syncRuntime` copies
// every file that isn't a static key into the runtime Secret and awaits it, so module pods, which mount that Secret, and the
// next kernel see it. A file's path is its key with `/` written `__`. The vault's modules/ (each module's own state folder) is
// the volume's state/modules instead, where the module's pod mounts it: never in a Secret.
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { SecretStore } from "../module-secrets.ts";
import type { Kube } from "./client.ts";
import { STATE_SECRET_DIR, stateSecretName } from "./state-secret-name.ts";

export const keyOf = (path: string) => path.replace(/\//g, "__");
const pathOf = (key: string) => key.replace(/__/g, "/");
export const KEY = /^[-._a-zA-Z0-9]+$/;

/** Each key file of the mounted Secrets (`from`, in order: a later one wins) into the vault folder, 0600. */
export function hydrate(dir: string, from: string[]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const src of from) {
    if (!existsSync(src)) continue;
    for (const k of readdirSync(src)) {
      // The kubelet's ..data links; and modules' own state, which lives on the volume (start.ts links it in).
      if (k.startsWith(".") || k.startsWith("modules__") || !KEY.test(k) || !statSync(join(src, k)).isFile()) continue;
      const to = join(dir, pathOf(k));
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(join(src, k), to);
    }
  }
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n), st = lstatSync(p); if (st.isDirectory()) walk(p); else if (st.isFile()) out.push(relative(dir, p)); } };
  if (existsSync(dir)) walk(dir);
  return out;
}

/**
 * One Secret write or bulk sync at a time, across the processes of this pod (the kernel's saves, the apply's syncs): a sync that
 * read a Secret between a write-through's patch and its vault write would put the old value back. A lock folder beside the vault,
 * taken by an atomic mkdir; one left by a crashed holder is broken after a minute.
 */
async function locked<T>(vaultDir: string, f: () => Promise<T>): Promise<T> {
  const lock = `${vaultDir}.lock`;
  const give = Date.now() + 30_000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { recursive: true, force: true }); } catch {}
      if (Date.now() > give) throw new Error("another write of the secrets holds the lock");
      await new Promise((ok) => setTimeout(ok, 25));
    }
  }
  try { return await f(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

/** The vault folder's non-static files into the runtime Secret (only changed keys), awaited; how many changed. */
export const syncRuntime = (o: Parameters<typeof syncRuntimeNow>[0]) => locked(o.dir, () => syncRuntimeNow(o));
async function syncRuntimeNow({ kube, namespace, name, dir, staticKeys }: { kube: Kube; namespace: string; name: string; dir: string; staticKeys: string[] }) {
  const path = `/api/v1/namespaces/${namespace}/secrets/${name}`;
  const cur = await kube.request<{ data?: Record<string, string> }>("GET", path);
  if (cur.status !== 200) throw new Error(`reading Secret ${name}: ${cur.status}`);
  const data: Record<string, string> = {};
  for (const f of files(dir)) {
    const k = keyOf(f);
    if (staticKeys.includes(f) || f.startsWith("modules/") || !KEY.test(k) || k.length > 253) continue;
    const v = readFileSync(join(dir, f)).toString("base64");
    if (cur.json.data?.[k] !== v) data[k] = v;
  }
  if (!Object.keys(data).length) return 0;
  const r = await kube.request("PATCH", path, { data }, "application/merge-patch+json");
  if (r.status >= 300) throw new Error(`writing Secret ${name}: ${r.status}`);
  return Object.keys(data).length;
}

const b64 = (text: string) => Buffer.from(text).toString("base64");

/** One key of a Secret written through (the merge patch is awaited): its new `resourceVersion`, the version this write committed. */
export async function patchKey({ kube, namespace, secret, key, text }: { kube: Kube; namespace: string; secret: string; key: string; text: string }): Promise<string> {
  if (!KEY.test(key) || key === "." || key.startsWith("..") || key.length > 253) throw new Error(`${key} is not a Secret key`);
  const r = await kube.request<{ metadata?: { resourceVersion?: string } }>("PATCH", `/api/v1/namespaces/${namespace}/secrets/${secret}`, { data: { [key]: b64(text) } }, "application/merge-patch+json");
  // A module the chart made no state Secret for (RBAC names them: secrets.stateModules) is refused here, loudly.
  if (r.status >= 300) throw new Error(`writing Secret ${secret}: ${r.status}`);
  const version = r.json?.metadata?.resourceVersion;
  if (!version) throw new Error(`writing Secret ${secret}: no resourceVersion answered`);
  return version;
}

/**
 * A module's saved state file, read by its pod at the name it always had (`/state/<name>`): a relative link on the volume's state
 * folder to the module's Secret, mounted inside that folder at `.secret`. Made as the module is, by an exclusively named temp link
 * renamed over the name, so a file or link the module left there is replaced and never followed.
 */
export function linkState(moduleDir: string, name: string) {
  if (name === STATE_SECRET_DIR) throw new Error(`${name} is where the state Secret is mounted`);
  mkdirSync(join(moduleDir, STATE_SECRET_DIR), { recursive: true, mode: 0o700 });
  const tmp = join(moduleDir, `.${name}.${randomBytes(6).toString("hex")}.link`);
  symlinkSync(`${STATE_SECRET_DIR}/${name}`, tmp);
  renameSync(tmp, join(moduleDir, name));
}

/**
 * The Kubernetes Secret backend of module-secrets.ts's SecretStore: every write patches its Secret and is persisted only when the
 * API has answered, with the Secret's `resourceVersion` as its version (a restart stamps it, so the new pods mount that Secret).
 * A board paste (`saveSecret`) goes to the runtime Secret, then into the vault view the kernel reads; a module's state file
 * (`saveState`) goes to `aidenhq-state-<module>`, then a link makes it the file its pod reads at /state/<name>.
 */
export function kubeSecretStore({ kube, namespace, runtimeSecret, staticKeys, secretsDir, vault }: { kube: Kube; namespace: string; runtimeSecret: string; staticKeys: string[]; secretsDir: string; vault: SecretStore }): SecretStore {
  return {
    async saveSecret(name, text) {
      // A key the static Secret (ESO's) holds is not this one's to write; the vault view keeps it as before.
      if (staticKeys.includes(name) || !KEY.test(keyOf(name))) return vault.saveSecret(name, text);
      return locked(secretsDir, async () => {
        const version = await patchKey({ kube, namespace, secret: runtimeSecret, key: keyOf(name), text });
        await vault.saveSecret(name, text);
        return { version };
      });
    },
    async saveState(module, name, text) {
      const version = await patchKey({ kube, namespace, secret: stateSecretName(module), key: name, text });
      linkState(join(secretsDir, "modules", module), name);
      return { version };
    },
  };
}
