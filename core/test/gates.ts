import { afterAll, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";

// Tests that need something a laptop may lack (Linux, Docker, the dev Postgres, a browser). CI always provides it, so there a missing
// one fails the file: a skipped test proves nothing. A local run skips the test and says why, so it reports "skipped", never "passed".

type Body = () => void | Promise<unknown>;
type Gated = (name: string, fn: Body, timeout?: number) => void;

function needs(missing: string | undefined): typeof test {
  if (!missing) return test;
  if (process.env.CI) throw new Error(`${missing} on CI`);
  console.warn(`skipped: ${missing}`);
  return test.skip;
}
// The probe runs at the file's first gated test, not at import, so importing one gate never pays for another's probe.
const gate = (missing: () => string | undefined): Gated => {
  let t: typeof test | undefined;
  return (name, fn, timeout) => (t ??= needs(missing()))(name, fn, timeout);
};

export const linux = process.platform === "linux";
export const linuxTest = gate(() => (linux ? undefined : `${process.platform} is not Linux`));
export const dockerTest = gate(() => (spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0 ? undefined : "no Docker daemon"));

// The updater's dump, restore and quiesce tests run `docker compose exec` in core/compose.dev.yaml's postgres (`bun run db`; CI job
// core-pg starts it). CORE_PG_COMPOSE and CORE_PG_PROJECT point a local run at a private copy (its own project and port).
const devCompose = process.env.CORE_PG_COMPOSE ?? fileURLToPath(new URL("../compose.dev.yaml", import.meta.url));
export const compose = ["docker", "compose", "-p", process.env.CORE_PG_PROJECT ?? "core", "-f", devCompose];
// No Docker daemon, or a probe that ran and found nothing, means "down"; a probe that failed with the daemon up (a bad CORE_PG_COMPOSE) throws.
export const pgTest = gate(() => {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) return "no Docker daemon to reach the dev Postgres";
  const probe = spawnSync(compose[0] as string, [...compose.slice(1), "ps", "--status", "running", "-q", "postgres"], { encoding: "utf8", timeout: 15_000 });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(`the dev Postgres probe failed: ${probe.stderr}`);
  return probe.stdout.trim() ? undefined : "the dev Postgres is not running (`cd core && bun run db`)";
});

/**
 * One Chromium for the calling file, launched now and closed after its tests (`bunx playwright-core install chromium-headless-shell`
 * provides it). `browserTest` hands each test that browser. `missing`: another need of the file's, which gates it the same way.
 */
export async function withBrowser(missing?: string): Promise<{ browser: Browser | undefined; browserTest: (name: string, fn: (b: Browser) => void | Promise<unknown>, timeout?: number) => void }> {
  let why = missing;
  const browser = why
    ? undefined
    : await chromium.launch().catch((e: unknown) => {
        why = `no Chromium playwright-core can launch (${String(e).split("\n")[0]})`;
        return undefined;
      });
  afterAll(() => browser?.close());
  const t = needs(why);
  return { browser, browserTest: (name, fn, timeout) => t(name, async () => void (browser && (await fn(browser))), timeout) };
}
