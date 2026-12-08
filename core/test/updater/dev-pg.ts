import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// The updater's dump, restore and quiesce tests run `docker compose exec` in core/compose.dev.yaml's postgres (CI job core-pg starts
// it). CORE_PG_COMPOSE and CORE_PG_PROJECT point a local run at a private copy (its own project and port).
export const devCompose = process.env.CORE_PG_COMPOSE ?? fileURLToPath(new URL("../../compose.dev.yaml", import.meta.url));
export const compose = ["docker", "compose", "-p", process.env.CORE_PG_PROJECT ?? "core", "-f", devCompose];

// A laptop that never ran `bun run db` has no such container: those tests skip there, and CI (which always has it) fails if it is down.
const up = spawnSync(compose[0] as string, [...compose.slice(1), "ps", "--status", "running", "-q", "postgres"], { encoding: "utf8" }).stdout?.trim() !== "";
export const devPgTest = up || process.env.CI ? test : test.skip;
