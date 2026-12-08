import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// The updater's dump, restore and quiesce tests run `docker compose exec` in core/compose.dev.yaml's postgres (CI job core-pg starts
// it). CORE_PG_COMPOSE and CORE_PG_PROJECT point a local run at a private copy (its own project and port).
const devCompose = process.env.CORE_PG_COMPOSE ?? fileURLToPath(new URL("../../compose.dev.yaml", import.meta.url));
export const compose = ["docker", "compose", "-p", process.env.CORE_PG_PROJECT ?? "core", "-f", devCompose];

// A laptop that never ran `bun run db` has no such container: those tests skip there, and CI (which always has it) fails if it is down.
// Only a probe that ran and found nothing means "down"; a probe that could not run (no docker, a bad CORE_PG_COMPOSE) throws.
const probe = spawnSync(compose[0] as string, [...compose.slice(1), "ps", "--status", "running", "-q", "postgres"], { encoding: "utf8", timeout: 15_000 });
if (probe.error || probe.status !== 0) throw new Error(`the dev Postgres probe failed: ${probe.error?.message ?? probe.stderr}`);
export const devPgTest = probe.stdout.trim() !== "" || process.env.CI ? test : test.skip;
