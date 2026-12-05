// The shared runtime image of the node services (services/service-base): a service's Dockerfile builds `FROM ${BASE}` with
// `ARG BASE=aidenhq/service-base`, so every service image sits on the same layers. A release builds the base once and each service
// on its digest (scripts/release-images.ts); a local build names the base by content, as the computer images are
// (scripts/computers.ts), and ops builds it when this host lacks the tag.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dirHash } from "./dir-hash.ts";

export const SERVICE_BASE = "services/service-base";
export const SERVICE_BASE_IMAGE = "aidenhq/service-base";

/** The local tag of the base image a checkout builds: its content names it, so a changed base is a changed build argument and rebuilds the services on it. */
export const serviceBaseTag = (productDir: string) => `${SERVICE_BASE_IMAGE}:${dirHash(join(productDir, SERVICE_BASE)).slice(0, 12)}`;

/** Whether the Dockerfile in `dir` declares `ARG BASE=aidenhq/service-base`, that is builds on the base. */
export const buildsOnServiceBase = (dir: string) => new RegExp(`^ARG BASE=${SERVICE_BASE_IMAGE}$`, "m").test(readFileSync(join(dir, "Dockerfile"), "utf8"));
