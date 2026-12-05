// The shared runtime image of the node services (services/service-base): a service's Dockerfile builds `FROM ${BASE}` with
// `ARG BASE=aidenhq/service-base`, so every service image sits on the same layers. A release builds the base once and each service
// on its digest (scripts/release-images.ts); a local build names the base by content, as the computer images are
// (scripts/computers.ts). `node scripts/service-base.ts` builds that tag when this host lacks it: the apply runs it before the service builds,
// and so does anyone building by hand (`node scripts/compile.ts && node scripts/service-base.ts && docker compose build`).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirHash } from "./dir-hash.ts";

export const SERVICE_BASE = "services/service-base";
const SERVICE_BASE_IMAGE = "aidenhq/service-base";

/** The local tag of the base image a checkout builds: its content names it, so a changed base is a changed build argument and rebuilds the services on it. */
export const serviceBaseTag = (productDir: string) => `${SERVICE_BASE_IMAGE}:${dirHash(join(productDir, SERVICE_BASE)).slice(0, 12)}`;

/** Whether the Dockerfile (`dockerfile`, relative to `dir`) declares `ARG BASE=aidenhq/service-base`, that is builds on the base. */
export const buildsOnServiceBase = (dir: string, dockerfile = "Dockerfile") => new RegExp(`^ARG BASE=${SERVICE_BASE_IMAGE}$`, "m").test(readFileSync(join(dir, dockerfile), "utf8"));

type Build = string | { context: string; dockerfile?: string; args?: Record<string, string> };
type Service = { build?: Build; [field: string]: unknown };
/**
 * compose.modules.yaml's services with the base's tag as the BASE build argument of every built service on it: its own services
 * (modules, the connector, the gate) and, as an override entry, the root compose.yaml's (`root`). Relative contexts are the project's (`productDir`).
 */
export function withServiceBase(services: Record<string, Service>, root: Record<string, Service>, productDir: string) {
  const out = { ...services };
  const tag = serviceBaseTag(productDir);
  const onBase = (b: Build) => { const c = typeof b === "string" ? b : b.context; return buildsOnServiceBase(resolve(productDir, c), typeof b === "string" ? undefined : b.dockerfile); };
  const withArg = (b: Build) => (typeof b === "string" ? { context: b, args: { BASE: tag } } : { ...b, args: { ...b.args, BASE: tag } });
  for (const [name, s] of Object.entries(services)) if (s.build != null && onBase(s.build)) out[name] = { ...s, build: withArg(s.build) };
  for (const [name, s] of Object.entries(root)) if (s.build != null && services[name]?.build == null && onBase(s.build)) out[name] = { ...services[name], build: withArg(s.build) };
  return out;
}

/** Builds the base this checkout names when the host lacks it, and prints its tag. */
function ensureServiceBase(productDir: string) {
  const tag = serviceBaseTag(productDir);
  const has = spawnSync("docker", ["image", "inspect", tag], { stdio: "ignore" }).status === 0;
  if (!has && spawnSync("docker", ["build", "--quiet", "-t", tag, join(productDir, SERVICE_BASE)], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, BUILDX_NO_DEFAULT_ATTESTATIONS: "1" } }).status !== 0) throw new Error(`the service base ${tag} failed to build`);
  return tag;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(ensureServiceBase(join(dirname(fileURLToPath(import.meta.url)), ".."))); } catch (e) { console.error((e as Error).message); process.exit(1); }
}
