// Hosted secrets (docs/design/hosted.md): the kernel, compile and Paperclip setup read and write the vault folder exactly as
// self-hosted does (AIDENHQ_SECRETS_DIR), here a memory-backed folder. At start it is filled from the two Kubernetes Secrets the
// pod mounts: the runtime one (the kernel's own writes, KMS-encrypted by the cluster), then the static one (ESO's, which wins).
// After the steps that write secrets (bootstrap, each apply, a module's saved secret before its restart) `syncRuntime` copies
// every file that isn't a static key into the runtime Secret and awaits it, so module pods, which mount that Secret, and the
// next kernel see it. A file's path is its key with `/` written `__`. The vault's modules/ (each module's own state folder) is
// the volume's state/modules instead, where the module's pod mounts it: never in a Secret.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Kube } from "./client.ts";

export const keyOf = (path: string) => path.replace(/\//g, "__");
const pathOf = (key: string) => key.replace(/__/g, "/");
const KEY = /^[-._a-zA-Z0-9]+$/;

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

/** The vault folder's non-static files into the runtime Secret (only changed keys), awaited; how many changed. */
export async function syncRuntime({ kube, namespace, name, dir, staticKeys }: { kube: Kube; namespace: string; name: string; dir: string; staticKeys: string[] }) {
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
