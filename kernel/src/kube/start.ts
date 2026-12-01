#!/usr/bin/env node
// The hosted kernel container's entry point (kernel/Dockerfile): the instance's one volume laid out as a self-hosted host's
// folders (the image's config/ and data/ link into it), the vault folder filled from the mounted Secrets, then the kernel.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hydrate } from "./secrets.ts";

const repo = resolve(import.meta.dirname, "../../..");
const volume = process.env.AIDENHQ_VOLUME || "/data";
for (const d of ["config", "data", "work", "runner-state", "state", "home", "state/modules"]) mkdirSync(join(volume, d), { recursive: true });
// The tracked templates (config/*.example.yaml, grants/), kept in the image as config.dist.
if (existsSync(join(repo, "config.dist"))) cpSync(join(repo, "config.dist"), join(volume, "config"), { recursive: true, force: false, errorOnExist: false });
const runner = join(volume, "config", "runner.yaml");
if (!existsSync(runner)) writeFileSync(runner, `work_dir: ${join(volume, "work")}\nstate_dir: ${join(volume, "runner-state")}\n`);
hydrate(process.env.AIDENHQ_SECRETS_DIR!, [process.env.AIDENHQ_RUNTIME_MOUNT || "/run/aidenhq/runtime", process.env.AIDENHQ_STATIC_MOUNT || "/run/aidenhq/static"]);
await import("../main.ts");
