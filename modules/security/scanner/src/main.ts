// security-scanner: the src_security writer (src/scan.ts) and the optional App Auditor pass (src/auditor.ts). No inbound port, no MCP: it wakes hourly and runs a pass
// when the last one is a day old or the host wrote a newer SBOM batch. `node dist/src/main.js once` runs one pass now (docker compose exec security-scanner ...).
// After a pass that wrote anything, it posts a `security.scan_done` event to the kernel's log (wake.ts), which wakes Security Watch's routine.
// Its one inbound port is the security connection's MCP (mcp.ts), which exists to declare those events.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import { auditorClient, auditorPass } from "./auditor.js";
import { DDL, readSbomBatch, type Batch } from "./scan.js";
import { runSecurityPass } from "./pass.js";
import { grypeScan } from "./grype.js";
import { drainLoop, kernelEvents } from "@aidenhq/sdk/event-send";
import { SourceStore } from "@aidenhq/sdk/source-store";
import { serveStatus, type LastPass } from "./mcp.js";
import { scanDone } from "./wake.js";
import { zerowirePass } from "./zerowire.js";

const run = promisify(execFile);
const env = (k: string, d = "") => process.env[k] || d;
const file = (k: string) => {
  try {
    return readFileSync(env(k), "utf8").trim();
  } catch {
    return "";
  }
};
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

const SBOM = join(env("SBOM_DIR", "/sbom"), "current");
const GRYPE_ENV = { ...process.env, GRYPE_DB_AUTO_UPDATE: "false", GRYPE_CHECK_FOR_APP_UPDATE: "false" };
// The cache is a bind-mounted module data folder, which hides the image's own folders under it: create them here.
for (const k of ["GRYPE_DB_CACHE_DIR", "TMPDIR"]) if (process.env[k]) mkdirSync(process.env[k]!, { recursive: true });

async function readBatch(): Promise<Batch> {
  // One generation read through handles readSbomBatch pins (its directory and each SBOM file): the host swaps current/ and deletes the replaced batch between passes.
  return readSbomBatch(SBOM);
}

// No -q: grype's own errors go to stderr only while logging is on, and the failure message is built from them; the report still goes to stdout.
const execGrype = async (sbomFile: string, timeoutMs: number): Promise<string> => {
  const { stdout } = await run("grype", [`sbom:${sbomFile}`, "-o", "json"], { env: GRYPE_ENV, timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024 });
  return stdout;
};

async function grype(sbomFile: string, timeoutMs = 45 * 60_000): Promise<unknown> {
  return grypeScan(sbomFile, Math.min(timeoutMs, 45 * 60_000), execGrype);
}

/** Only the instance's own agents-org repos go to the auditor: its token can read every team's reports. */
const agentsOrgRepo = (r: string) =>
  /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r) && r.split("/")[0]!.toLowerCase() === env("AGENTS_ORG", "").toLowerCase();

function registryApps(): { name: string; repo: string }[] {
  const out = new Map<string, string>();
  for (const f of env("APPS_REGISTRY_FILES").split(",").filter(Boolean)) {
    try {
      for (const a of (YAML.parse(readFileSync(f, "utf8"))?.apps ?? []) as { name?: string; repo?: string }[]) if (a?.name && a.repo && agentsOrgRepo(a.repo)) out.set(a.name, a.repo);
    } catch {
      // ignore: a missing registry file just lists nothing
    }
  }
  return [...out].map(([name, repo]) => ({ name, repo }));
}

const kernelUrl = env("AIDENHQ_KERNEL_URL", "http://10.231.0.1:3130").replace(/\/$/, "");
// A manual `once` beside the daemon keeps its own outbox file: two processes never rewrite one.
const wake = scanDone({ path: join(env("EVENT_OUTBOX_DIR", "/cache"), process.argv[2] === "once" ? "event-outbox-once.json" : "event-outbox.json"), post: kernelEvents(kernelUrl, file("SECURITY_SERVICE_KEY_FILE"), "security").post, log });
let drain: ReturnType<typeof drainLoop> | undefined;
let last: LastPass;

async function pass(store: SourceStore): Promise<void> {
  const started = new Date();
  const clientId = file("AUDITOR_CF_ID_FILE");
  const clientSecret = file("AUDITOR_CF_SECRET_FILE");
  const auditorUrl = env("AUDITOR_URL", "");
  const { written, failure } = await runSecurityPass(store, {
    scan: {
      dbUpdate: async () => void (await run("grype", ["db", "update"], { env: GRYPE_ENV, timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024 })),
      readBatch,
      grype,
      log,
    },
    // Its own ingest_run rows; an auditor outage never fails the CVE pass.
    auditor: () => (auditorUrl && clientId && clientSecret
      ? auditorPass(store, auditorClient({ url: auditorUrl, clientId, clientSecret }), registryApps()).catch((err) => {
        log("app auditor pass failed", { err: String(err) });
        return 0;
      })
      : Promise.resolve(0)),
    // Its own ingest_run row (scope zerowire); a feed outage never fails the CVE pass.
    zerowire: () => zerowirePass(store).catch((err) => {
      log("zero wire pass failed", { err: String(err) });
      return 0;
    }),
  });
  last = { finished_at: new Date().toISOString(), written };
  if (written > 0) wake.announce(started.toISOString());
  if (drain) drain.kick();
  else {
    // A manual run owns its outbox file: an event the kernel did not take (now or on an earlier run) fails the command loudly.
    const r = await wake.flush().catch(() => ({ left: 1 }));
    if (r.left) { log("scan_done event not sent: the kernel's log is unreachable; run once again"); process.exitCode = 1; }
  }
  if (failure) throw failure;
  log("pass done", { written });
}

async function due(store: SourceStore): Promise<boolean> {
  const last = Date.parse((await store.scope("pass")).cursor ?? "") || 0;
  if (Date.now() - last > 23 * 3_600_000) return true;
  try {
    return statSync(join(SBOM, "targets.tsv")).mtimeMs > last; // the host just wrote a new batch
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const once = process.argv[2] === "once";
  if (!once) {
    drain = drainLoop(wake.flush, { log });
    serveStatus({ port: Number(env("PORT", "8106")), key: () => file("SECURITY_SERVICE_KEY_FILE"), kernelUrl, last: () => last });
  }
  for (;;) {
    const store = SourceStore.fromEnv("security");
    if (!store) log("no warehouse password yet (warehouse module or warehouse_src_security_password missing); idle");
    if (!store && once) process.exitCode = 1;
    if (store) {
      try {
        await store.migrate(DDL); // due() reads src_security.scope, which the first migrate creates
        if (once || (await due(store))) await pass(store);
      } catch (err) {
        log("pass failed", { err: String((err as Error).message ?? err).slice(0, 500) });
        if (once) process.exitCode = 1;
      } finally {
        // ignore: already closed or gone
        await store.pool.end().catch(() => undefined);
      }
    }
    if (once) return;
    await new Promise((r) => setTimeout(r, 3_600_000));
  }
}

void main();
