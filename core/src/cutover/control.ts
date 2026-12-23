import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { recordNotice } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import { connectionDir, legacySignedOut, reportStatus, type SigninCheck } from "../modhost/index.ts";
import { connectionsFor, legacyRelease } from "./check.ts";
import { readConnections } from "./connections.ts";
import { AppHost, appsPlan, legacyApps, loadedApps, type AppPlan } from "./apps.ts";
import { carriedStates, type CarriedState } from "./credentials.ts";
import { checkRelease } from "./decide.ts";
import { importLegacy } from "./import.ts";
import { reimportModuleWarehouse } from "./modules.ts";
import { postReport } from "./finish.ts";
import { CI_RUNNERS } from "./settings.ts";
import { LEGACY_RELEASE } from "./map.ts";
import { ArchiveOut } from "./archive.ts";
import type { CredentialsPort, ImportReport, LocalPins, ModuleImports } from "./step.ts";

// The held kernel's cutover control: `aidenhq import --stage …` and `aidenhq signin-check`, run beside the kernel in its own
// container, ask the kernel process over a Unix socket in its private run directory, because only that process holds the
// engine, the writes and the module workers an import stage needs. Stages run one at a time, in arrival order: a resumed
// cutover's repeat of a stage waits for the one still running, then runs again (every stage is idempotent).

const CONTROL_SOCKET = "cutover.sock";
/** The one folder of the new vault the cutover copies legacy's vault into: the only one a stage ever removes. */
const LEGACY_VAULT_COPY = "cutover-legacy";
/** The kernel's run directory (its own default when the release topology names none) and the control socket in it. */
export const kernelRunDir = (env: Record<string, string | undefined>) => env.AIDENHQ_RUN_DIR ?? join(tmpdir(), "aidenhq-run");
export const controlSocket = (env: Record<string, string | undefined>) => join(kernelRunDir(env), CONTROL_SOCKET);

const Left = z.array(z.object({ ref: z.string(), why: z.string() }));
/** What the cutover verb could not copy, as it hands it to the tail (updater/decide-cutover.ts `LEFT_ENV`). */
export const leftOf = (env: Record<string, string | undefined>) => (env.AIDENHQ_MOVE_LEFT ? Left.parse(JSON.parse(env.AIDENHQ_MOVE_LEFT)) : undefined);

export const ImportRequest = z.object({
  stage: z.enum(["pre", "final", "tail"]),
  from: z.string().min(1),
  pcSchema: z.string().default("cutover_pc"),
  // Null: legacy has no warehouse (the cutover passed `--no-warehouse`).
  warehouseUrl: z.string().min(1).nullable(),
  ddl: z.string().optional(),
  runnerLogs: z.string().optional(),
  connections: z.string().optional(),
  legacyVault: z.string().optional(),
  owner: z.string().optional(),
  appHost: AppHost.optional(),
  // Legacy's CI runners per org (`org:count …`), counted by the cutover verb from the runner units legacy had enabled.
  ciRunners: z.string().regex(CI_RUNNERS).optional(),
  // The list of what the cutover verb archived (`import --archive`'s answer), which the tail reports.
  archived: z.string().optional(),
  // What the cutover verb itself could not copy, which the tail lists as left behind.
  left: Left.optional(),
});
export type ImportRequest = z.infer<typeof ImportRequest>;
/** `/apps`: each legacy app of the staged root and what carries into the apps the held kernel loaded. */
export const AppsRequest = z.object({ from: z.string().min(1), appHost: AppHost.default({ secrets: [], volumes: [] }) });

/** `/reimport`: one module's import of its declared legacy warehouse tables, again, from a copy of legacy's warehouse (`reimportModuleWarehouse`). */
export const ReimportRequest = z.object({ module: z.string().min(1), warehouseUrl: z.string().min(1), pcSchema: z.string().default("cutover_pc") });

/** The held kernel's apps plan: the one the tail writes by and the cutover verb copies volumes by. */
export async function heldAppsPlan(d: Pick<ControlDeps, "ws" | "store">, r: z.infer<typeof AppsRequest>): Promise<AppPlan[]> {
  return appsPlan(await loadedApps(d.store, d.ws), legacyApps(r.from), r.appHost);
}

export type ControlDeps = {
  ws: WorkspaceId;
  store: Store;
  owner: Store;
  settings: Settings;
  work: WorkDeps;
  writes: Writes;
  modules: ModuleImports;
  vault: { get(name: string): string | undefined; put(name: string, value: string): void };
  /** The new vault's folder: the copy of legacy's vault the cutover hands the tail lives in it, and only such a copy is removed. */
  vaultDir: string;
  /** The legacy release this importer reads (`LEGACY_RELEASE`; a test names its own). */
  release?: { name?: string; sha: string };
  isOpen(): boolean;
  /** The module host's entries that carry legacy's sign-ins and keys, and probe them for verification. */
  credentials: CredentialsPort;
  /** The module host's pin store, where the import places each local module it pins. */
  localPins?: LocalPins;
  /** A loaded module's connection's live check; `serves` tells it apart from the kernel's own rows (the model providers). */
  /** `ownService`: the connection's address is its module's own mcp service (self-hosted Primer), which starts once the new core is open. */
  signin: { check(connection: string): Promise<SigninCheck>; serves(connection: string): boolean; ownService(connection: string): boolean };
  /** The model providers' own check (the Connections door's Test): it records the provider's status, as a key saved on that door does. */
  providers?: { ids: readonly string[]; test(id: string): Promise<{ ok: true } | { ok: false; problem: string }> };
  now(): Date;
};

/** One import stage as the kernel runs it; the copy of legacy's vault is removed whatever the stage's outcome. */
export async function runStage(d: ControlDeps, r: ImportRequest): Promise<ImportReport> {
  // Only a copy inside the new vault is ever removed: never legacy's own vault, whatever the caller names.
  const copy = r.legacyVault ? resolve(r.legacyVault) : undefined;
  if (copy && copy !== join(resolve(d.vaultDir), LEGACY_VAULT_COPY)) throw new Error(`--legacy-vault ${r.legacyVault} is not the new vault's ${LEGACY_VAULT_COPY} folder`);
  try {
    if (d.isOpen()) throw new Error("the kernel is open: an import runs only while the new core is held");
    if (r.stage === "tail" && !r.legacyVault) throw new Error("the tail stage needs --legacy-vault");
    // The staged copy is of the one legacy release this importer reads, checked before anything is written.
    const release = checkRelease(legacyRelease(r.from), d.release ?? LEGACY_RELEASE);
    if (release) throw new Error(release.why);
    const ddl = r.ddl;
    return await importLegacy(d.store, d.owner, { root: r.from, pcSchema: r.pcSchema, warehouseUrl: r.warehouseUrl }, r.stage, {
      now: d.now,
      settings: d.settings,
      // The DDL of each legacy app schema, dumped by the cutover verb with the legacy warehouse's own pg_dump.
      dumpSchema: async (_url, schema) => {
        const file = ddl ? join(ddl, `${schema}.sql`) : undefined;
        if (!file || !existsSync(file)) throw new Error(`no DDL dump of legacy schema ${schema} was given to the import`);
        return readFileSync(file, "utf8");
      },
      ...(r.owner ? { ownerEmail: r.owner } : {}),
      work: d.work,
      writes: d.writes,
      modules: d.modules,
      connections: await stageConnections(d, r),
      ...(r.runnerLogs ? { runnerLogs: r.runnerLogs } : {}),
      ...(r.legacyVault ? { legacyVault: r.legacyVault } : {}),
      vault: d.vault,
      credentials: d.credentials,
      ...(r.appHost ? { appHost: r.appHost } : {}),
      ...(r.ciRunners ? { ciRunners: r.ciRunners } : {}),
      ...(r.archived ? { archived: ArchiveOut.parse(JSON.parse(readFileSync(r.archived, "utf8"))).archived } : {}),
      ...(d.localPins ? { localPins: d.localPins } : {}),
      ...(r.left ? { left: r.left } : {}),
    });
  } finally {
    if (copy) rmSync(copy, { recursive: true, force: true });
  }
}

/** The connections map a stage uses: derived from the loaded manifests, the operator's file (when given) overriding an entry. */
async function stageConnections(d: ControlDeps, r: ImportRequest) {
  return (await connectionsFor(r.from, d.credentials.manifests(), r.connections ? readConnections(r.connections) : {})).map;
}

/** Each carried sign-in as the held kernel holds it, for verification: never refreshed, probed only while its token is good. */
export async function credentialsCheck(d: Pick<ControlDeps, "ws" | "store" | "vault" | "credentials" | "now">): Promise<CarriedState[]> {
  return carriedStates({ store: d.store, ws: d.ws, vault: d.vault, port: d.credentials, tokenPath: (c, a) => `${connectionDir(d.ws, c)}/${a}.json`, now: d.now });
}

const OWN_WAIT_MS = 5 * 60_000;
/** Every connection's live sign-in check; each failure is marked by the check itself and named to the owner in one notice. */
export async function signinCheck(d: Pick<ControlDeps, "ws" | "store" | "signin" | "providers" | "settings">, o: { ownWaitMs?: number; pollMs?: number } = {}): Promise<{ connection: string; problem: string; waiting?: true }[]> {
  // Only a connection that is connected or holds a sign-in is checked: one this install never connected (a connection new in the
  // core, or one legacy never had) has nothing to verify and nothing to tell the owner.
  const { rows } = await d.store.pool.query(
    `select c.name from core.connections c where c.workspace_id = $1
       and (c.status = 'connected' or exists (select 1 from core.connection_accounts a where a.workspace_id = c.workspace_id and a.connection = c.name))
     order by c.name`,
    [d.ws],
  );
  const failed: { connection: string; problem: string; waiting?: true }[] = [];
  const end = Date.now() + (o.ownWaitMs ?? OWN_WAIT_MS);
  // A connection whose main account legacy itself had signed out is not asked again: it needs connecting, as the report says.
  const signedOut = await legacySignedOut(d.store.pool, d.ws);
  const mains = new Set((await d.store.pool.query("select connection, account from core.connection_accounts where workspace_id = $1 and is_default", [d.ws])).rows.map((r) => `${String(r.connection)}/${String(r.account)}`));
  for (const name of rows.map((r) => String(r.name)).filter((n) => d.signin.serves(n))) {
    const out = [...signedOut].find((ref) => ref.startsWith(`${name}/`) && mains.has(ref));
    if (out) {
      const problem = "legacy itself had it signed out: connect it again";
      // Asked again as the status is written: the owner may have connected it again while earlier checks ran.
      const still = await d.store.tx(async (tx) => {
        // The connection row first, as a sign-in's save takes it: a reconnect either committed before this read or waits for the write.
        await tx.query("select 1 from core.connections where workspace_id = $1 and name = $2 for update", [d.ws, name]);
        if (!(await legacySignedOut(tx, d.ws)).has(out)) return false;
        await reportStatus(tx, d.ws, name, { status: "needs_connect", problem });
        return true;
      });
      if (still) {
        failed.push({ connection: name, problem });
        continue;
      }
    }
    let r = await d.signin.check(name);
    // A waiting check (a reconnecting adapter, or a module's own mcp service the updater places after open) is asked again; a definite failure is named at once.
    for (; !r.ok && (r.waiting === true || d.signin.ownService(name)) && Date.now() < end; ) {
      await Bun.sleep(o.pollMs ?? 10_000);
      r = await d.signin.check(name);
    }
    if (!r.ok) failed.push({ connection: name, problem: r.problem, ...(r.waiting === true ? { waiting: true as const } : {}) });
  }
  // The model providers are the kernel's own rows: a carried key or sign-in is connected only once its check passes, as a key
  // pasted on the Connections door is. Only the provider that runs the agents is named when it fails.
  if (d.providers) {
    const active = z.string().catch("openrouter").parse((await d.settings.read(d.ws, [{ kind: "setting", key: "model_provider" }]))[0]?.value);
    // A provider already connected (a key the owner saved since open) is not checked again: its own save checked it.
    const connected = new Set((await d.store.pool.query("select name from core.connections where workspace_id = $1 and status = 'connected'", [d.ws])).rows.map((r) => String(r.name)));
    for (const id of d.providers.ids) {
      if (connected.has(id)) continue;
      const r = await d.providers.test(id);
      if (r.ok || id !== active) continue;
      // A key the owner saved while this check ran is that save's to report: the carried key's failure is no longer theirs.
      const now = await d.store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = 'connected'", [d.ws, id]);
      if (!now.rowCount) failed.push({ connection: id, problem: r.problem });
    }
  }
  if (failed.length)
    await d.store.tx((tx) => {
      const needs = failed.filter((f) => f.waiting !== true);
      const slow = failed.filter((f) => f.waiting === true);
      const parts = [
        needs.length ? `${needs.length === 1 ? "one connection needs" : `${needs.length} connections need`} connecting again in Settings → Connections: ${needs.map((f) => f.connection).join(", ")}` : "",
        slow.length ? `${slow.length === 1 ? "one connection" : `${slow.length} connections`} could not be verified yet: ${slow.map((f) => `${f.connection} (${f.problem})`).join(", ")}` : "",
      ].filter(Boolean);
      return recordNotice(tx, d.ws, {
        source: "import",
        key: "signin-check",
        actor: { kind: "system" },
        notice: { kind: "alert", text: `After the move to the new core, ${parts.join("; ")}.` },
      });
    });
  return failed;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Serves the control on `path` (a socket only the kernel's own user reaches). */
export function serveCutover(path: string, d: ControlDeps): { stop(): void } {
  rmSync(path, { force: true });
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const next = chain.then(f, f);
    chain = next.catch(() => undefined);
    return next;
  };
  // A stage runs for minutes with nothing said on the connection: no idle timeout (Bun applies its 10 s one to a Unix socket
  // too, though its types offer the option only for TCP).
  const options = {
    unix: path,
    idleTimeout: 0,
    async fetch(req: Request) {
      const url = new URL(req.url);
      if (req.method !== "POST") return json(405, { error: "POST only" });
      try {
        if (url.pathname === "/import") {
          const r = ImportRequest.parse(await req.json());
          return json(200, { ok: true, report: await serial(() => runStage(d, r)) });
        }
        // Unlike a stage, it runs on an open kernel too: it writes only the module's own store, through its own op.
        if (url.pathname === "/reimport") {
          const r = ReimportRequest.parse(await req.json());
          return json(200, { ok: true, ...(await serial(() => reimportModuleWarehouse({ owner: d.owner, ws: d.ws, src: { pcSchema: r.pcSchema }, modules: d.modules, warehouseUrl: r.warehouseUrl }, r.module))) });
        }
        if (url.pathname === "/signin-check") return json(200, { ok: true, failed: await serial(() => signinCheck(d)) });
        // The report ends the move (it closes the gate agents wait on, which wakes them): only the kernel's own engine may do that.
        if (url.pathname === "/report") return json(200, { ok: true, text: await serial(() => postReport(d.store, d.work)) });
        if (url.pathname === "/credentials") return json(200, { ok: true, carried: await serial(() => credentialsCheck(d)) });
        if (url.pathname === "/apps") {
          const r = AppsRequest.parse(await req.json());
          return json(200, { ok: true, apps: await serial(() => heldAppsPlan(d, r)) });
        }
        return json(404, { error: "no such control" });
      } catch (e) {
        return json(500, { ok: false, error: why(e) });
      }
    },
  };
  // as: the same options, with the idle timeout Bun reads on a Unix socket though its types omit it.
  const server = Bun.serve(options as unknown as Parameters<typeof Bun.serve>[0]);
  return { stop: () => void server.stop(true) };
}

/** The CLI's side: one control request to the held kernel, waiting as long as the stage takes. */
export async function askKernel(path: string, control: "/import" | "/reimport" | "/signin-check" | "/credentials" | "/apps" | "/report", body: unknown): Promise<unknown> {
  // as: Bun's own fetch options (a Unix socket, no timeout), which the DOM type does not name.
  const res = await fetch(`http://kernel${control}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, unix: path, timeout: false } as RequestInit);
  const out = z.object({ ok: z.boolean().optional(), error: z.string().optional() }).loose().parse(await res.json());
  if (!res.ok || out.ok !== true) throw new Error(out.error ?? `the kernel answered ${res.status}`);
  return out;
}
