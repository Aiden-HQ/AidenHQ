// The shared runtime image of the node services (services/service-base): a service's Dockerfile builds `FROM ${BASE}` with
// `ARG BASE=aidenhq/service-base`, so every service image sits on the same layers. A release builds the base once and each service
// on its digest (scripts/release-images.ts); a local build names the base by content, as the computer images are
// (scripts/computers.ts). `node scripts/service-base.ts` builds that tag when this host lacks it: the apply runs it before the service builds,
// and so does anyone building by hand (`node scripts/compile.ts && node scripts/service-base.ts && docker compose build`).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirHash } from "./dir-hash.ts";

export const SERVICE_BASE = "services/service-base";
export const SERVICE_BASE_IMAGE = "aidenhq/service-base";

/** The local tag of the base image a checkout builds: its content names it, so a changed base is a changed build argument and rebuilds the services on it. */
export const serviceBaseTag = (productDir: string) => `${SERVICE_BASE_IMAGE}:${dirHash(join(productDir, SERVICE_BASE)).slice(0, 12)}`;

/** Whether the Dockerfile in `dir` declares `ARG BASE=aidenhq/service-base`, that is builds on the base. */
export const buildsOnServiceBase = (dir: string) => new RegExp(`^ARG BASE=${SERVICE_BASE_IMAGE}$`, "m").test(readFileSync(join(dir, "Dockerfile"), "utf8"));

/** Builds the base this checkout names when the host lacks it, and prints its tag. */
export function ensureServiceBase(productDir: string) {
  const tag = serviceBaseTag(productDir);
  const has = spawnSync("docker", ["image", "inspect", tag], { stdio: "ignore" }).status === 0;
  if (!has && spawnSync("docker", ["build", "--quiet", "-t", tag, join(productDir, SERVICE_BASE)], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, BUILDX_NO_DEFAULT_ATTESTATIONS: "1" } }).status !== 0) throw new Error(`the service base ${tag} failed to build`);
  return tag;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(ensureServiceBase(join(dirname(fileURLToPath(import.meta.url)), ".."))); } catch (e) { console.error((e as Error).message); process.exit(1); }
}
