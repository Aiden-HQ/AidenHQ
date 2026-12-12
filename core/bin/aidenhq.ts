// `aidenhq`, the release image's entry point (ENTRYPOINT in core/Dockerfile). The updater runs these entries beside or instead of
// the kernel; the kernel itself is `aidenhq kernel`.
//   kernel                      the kernel: held until its release's reopen row exists, drains on SIGTERM; runs as `kernel --child`
//                               under a watchdog that restarts it when its event loop blocks
//   migrate                     apply the packaged migrations in one transaction (and make the install's workspace row)
//   schema --packaged           print how many migrations this image packages (no database)
//   schema --modules            print the fingerprint of the official modules' migrations this image packages (no database)
//   secret get <name> [--out <file>] | put <name>   one vault secret: printed or written to a root-only file (exit 3 when unset), or set from stdin (empty unsets it)
//   key-wraps --out <file> [--dump <sha256>] [--enrol]   the owner's portable key wraps for a backup, as JSON in a root-only file (--enrol:
//                               the owner's password from stdin wraps the data key first when none is bound); --server: a restored database's
//                               server wrap replaced by the one on stdin, made under this server's master key; --open <file> --dump <sha256>
//                               --out <file>: restore's unwrap, with no database: the secret on stdin opens the backup's wraps file, and the
//                               answer is the data key wrapped under this server's master key ({} when it does not open)
//   prepared                    exit 0 when the held kernel passed its gate (asks the listener)
//   open --release <r>          insert core_meta.reopened for <r> (idempotent) and wake the held kernel
//   ready                       exit 0 when the kernel is open and ready
//   sandbox-args official [-- <cmd...>]   print, as JSON, the bwrap argv the bundled worker's sandbox builds for <cmd>
//   provision [--gate] [--generate f,..] [--empty f,..] [--shared f,..] [--identity-keys] [--prune] [<adapter>...]   make the secrets a container needs
//                               (the kernel's keys, adapter bearers, the send key, the gate's secret and key, module services' keys) and write each
//                               mounted file from the vault; --prune removes the folder's other files the vault holds
//   setup-link [--hash h] [--email e] [--name n]   a one-time /setup?token= path (--hash stores the caller's own token hash instead)
//   reset <email>               end the account's sessions, devices and MCP grants, clear its authenticator, print a setup link bound to its email
//   verify --from <legacy root> [--pc-schema s] [--warehouse-url u | --no-warehouse]   check the imported core against the frozen legacy stores
//                               (the warehouse URL defaults to AIDENHQ_LEGACY_WAREHOUSE_URL); prints the report JSON,
//                               writes it to cutover.report, exits 0 only when every check passes
//   import --check --from <legacy root> [--connections <file>] [--owner e]   the importer's verdict on a legacy install, read only
//   import --stage-copy --from <legacy root> --to <dir> [--runner-logs <dir> --logs-to <dir>] [--notes-from <notes vault>] [--instance-sha <sha>]
//                               copy what the import reads, the local modules as the instance commit holds them (run as legacy's own user)
//   import --local-modules --from <legacy root> [--to <dir>]   port each local module of legacy's instance checkout into a scratch copy
//                               (<dir>/modules/<name>/manifest.yaml; a temporary one without --to) and say which port clean, as JSON
//   import --stage pre|final|tail --from <staged root> [--pc-schema s] [--ddl d] [--runner-logs d] [--connections f] [--ci-runners "org:n …"]
//          [--owner e] [--legacy-vault d] [--archived f]   one import stage, run by the held kernel (asked over its cutover socket)
//   import --module <name> [--pc-schema s]   run one official module's import of its declared legacy warehouse tables again, on an
//                               open install, from a copy of legacy's warehouse (asked of the kernel; counts and notes as JSON)
//   import --connections-plan --from <legacy root>   what carries of each connection (read only; names from AIDENHQ_LEGACY_CONNECTIONS), as JSON
//   import --apps [--held] --from <legacy root>   each legacy app and what carries into it, as JSON (read only: the release's
//                               own manifests and the local modules that port clean, or with --held the held kernel's loaded apps; the host's facts in AIDENHQ_LEGACY_APP_HOST)
//   import --archive --from <legacy root> --to <dir>   what no official module owns, copied untouched (owner, mode, times) into
//                               <dir>; run by the cutover verb as root once legacy is stopped; the list as JSON
//   import --report --post      the import report to the owner channel, once; ends the move (the held kernel closes the gate tasks wait on)
//   accounts --live             every imported source account live (the cutover's commit point)
//   signin-check                each connection's live sign-in check, run by the kernel; failures are named to the owner
//   (the legacy warehouse URL of `import` and `verify` is AIDENHQ_LEGACY_WAREHOUSE_URL, never argv; `--no-warehouse` instead
//   says legacy has none (no warehouse container or data): the warehouse steps then carry nothing and say so in the report)
//   launcher                    the sandbox launcher (the compose service `launcher`)
//   settings seed               a hosted install's first settings from stdin (JSON {key: value}), each saved once: an owner's later edit is kept
//   host                        the hosted install's host (Kubernetes): the updater's engine, its private API and the launcher (docs/hosting/kubernetes.md)
import { z } from "zod";
import { closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "@aidenhq/core-sdk";
import { bundledManifests, kernelRunDir, migrationsDir, modulesDir, moduleMigrations, packagedSchema, probeReady, recordOpen, runKernel, runKeyWraps, runMigrate, runOpenWraps, runProvision, runReset, runServerRewrap, runSetupLink, watchKernel, withVault } from "../src/lifecycle/index.ts";
import { accountsLive, appHostOf, archiveLegacy, appsPlan, askKernel, connectionHostOf, connectionsPlan, AppsAnswer, legacyApps, manifestApps, planLine, CarriedStates, checkLegacy, controlSocket, ImportRequest, instanceAtHead, instanceDir, localLine, localManifests, portLocalModules, type LocalModule, readConnections, stageCopy, verifyImport, writeVerifyReport } from "../src/cutover/index.ts";
import { bwrapSandbox } from "../src/modhost/index.ts";
import { pingParent } from "../src/proc/index.ts";
import { openStore } from "../src/store/index.ts";

const [cmd, ...args] = process.argv.slice(2);

/** Legacy's local modules ported into `to` (a temporary folder when absent, removed again): each module's state and the manifests that load. */
function portedLocal(from: string, to?: string): { modules: LocalModule[]; manifests: Manifest[] } {
  const instance = instanceDir(from);
  if (!instance) return { modules: [], manifests: [] };
  const scratch = to ?? mkdtempSync(join(tmpdir(), "local-port-"));
  const head = mkdtempSync(join(tmpdir(), "local-head-"));
  try {
    const modules = portLocalModules(instanceAtHead(instance, head), scratch, modulesDir(process.env));
    return { modules, manifests: localManifests(scratch, modules) };
  } finally {
    rmSync(head, { recursive: true, force: true });
    if (!to) rmSync(scratch, { recursive: true, force: true });
  }
}
const usage = "usage: aidenhq kernel | migrate | schema --packaged | schema --modules | secret get|put <name> [--out <file>] | prepared | open --release <r> | ready | provision | sandbox-args official [-- <cmd...>] | setup-link [--hash h] [--email e] [--name n] | reset <email> | verify --from <legacy root> [--pc-schema s] [--warehouse-url u | --no-warehouse] | import (--check | --apps | --connections-plan | --local-modules | --stage-copy | --archive | --stage <s> | --module <m> | --report --post) … | accounts --live | signin-check | launcher | settings seed | host";
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
/** The legacy warehouse a verb reads: its URL, or null for `--no-warehouse` (legacy has none). Exactly one: a missing URL is never read as none. */
const warehouseUrlOf = (verb: string, url: string | undefined): string | null => {
  if (args.includes("--no-warehouse")) {
    if (url) throw new Error(`${verb} takes a warehouse URL or --no-warehouse, not both\n${usage}`);
    return null;
  }
  if (!url) throw new Error(`${verb} needs AIDENHQ_LEGACY_WAREHOUSE_URL, or --no-warehouse when legacy has no warehouse\n${usage}`);
  return url;
};
const listener = () => `http://127.0.0.1:${process.env.AIDENHQ_PORT ?? "3000"}`;

switch (cmd) {
  case "kernel":
    if (args[0] !== "--child") {
      watchKernel([process.execPath, import.meta.path, "kernel", "--child"]);
      break;
    }
    pingParent();
    await runKernel(process.env);
    break;
  case "migrate": {
    const applied = await runMigrate(process.env);
    console.log(applied.length ? `applied ${applied.join(", ")}` : "no migrations to apply");
    break;
  }
  case "schema":
    if (args.includes("--modules")) console.log(moduleMigrations(modulesDir(process.env)));
    else if (args.includes("--packaged")) console.log(packagedSchema(migrationsDir(process.env)));
    else throw new Error(usage);
    break;
  case "secret": {
    const [verb, name] = args;
    if (!name || (verb !== "get" && verb !== "put")) throw new Error(usage);
    // The value goes only to stdout (get) or comes only from stdin (put): never argv, never a log line.
    if (verb === "put") {
      const value = await Bun.stdin.text();
      await withVault(process.env, (v) => v.put(name, value));
      break;
    }
    const value = await withVault(process.env, (v) => v.get(name));
    if (value === undefined) process.exit(3);
    // `--out`: a root-owned file on a mounted folder, so a container's log (the updater's one-offs log to the journal) never holds it.
    const out = flag("--out");
    if (out) {
      const fd = openSync(out, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
      try {
        writeSync(fd, value);
      } finally {
        closeSync(fd);
      }
    } else process.stdout.write(value);
    break;
  }
  case "key-wraps": {
    // The password and the wraps never reach argv, stdout or a log line: stdin in, a root-only file out.
    // ignoreBOM: a password may begin with U+FEFF, as the board accepts it.
    const secretIn = async () => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await Bun.stdin.arrayBuffer());
    if (args.includes("--server")) {
      await runServerRewrap(process.env, await Bun.stdin.text());
      break;
    }
    const out = flag("--out");
    if (!out) throw new Error(usage);
    const dump = flag("--dump");
    const wrapsPath = flag("--open");
    const answer = wrapsPath
      ? { wrap: await runOpenWraps(process.env, { file: readFileSync(wrapsPath, "utf8"), dump: dump ?? "", secret: await secretIn() }) }
      : await runKeyWraps(process.env, { ...(dump ? { dump } : {}), ...(args.includes("--enrol") ? { enrol: secretIn } : {}) });
    const fd = openSync(out, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      writeSync(fd, JSON.stringify(answer));
    } finally {
      closeSync(fd);
    }
    break;
  }
  case "prepared":
  case "ready":
    process.exit((await probeReady(listener(), cmd)) ? 0 : 1);
    break;
  case "open": {
    const release = flag("--release");
    if (!release) throw new Error(usage);
    const owner = openStore(process.env.DATABASE_URL ?? "", { role: "owner" });
    try {
      await recordOpen(owner, release);
    } finally {
      await owner.close();
    }
    console.log(`opened ${release}`);
    break;
  }
  case "sandbox-args": {
    if (args[0] !== "official") throw new Error(usage);
    const rest = args.slice(args.indexOf("--") + 1);
    const run = args.includes("--") ? rest : ["/bun", "--version"];
    const bun = { from: process.execPath, to: "/bun" };
    console.log(JSON.stringify(bwrapSandbox().spawnArgs({ env: {}, argv: run, ro: [bun], rw: [], memoryBytes: 2 * 1024 ** 3 }).argv));
    break;
  }
  case "setup-link": {
    const value = (name: string) => {
      if (!args.includes(name)) return undefined;
      const v = flag(name);
      if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
      return v;
    };
    const hash = value("--hash");
    const email = value("--email");
    const name = value("--name");
    const out = await runSetupLink(process.env, { ...(hash ? { hash } : {}), ...(email ? { email } : {}), ...(name ? { name } : {}) });
    console.log(out);
    break;
  }
  case "reset": {
    const who = args[0];
    if (!who) throw new Error(usage);
    console.log(await runReset(process.env, who));
    break;
  }
  case "provision": {
    // `--generate a,b` and `--empty a,b` take a value; every other bare word is an adapter spec.
    const valued = new Set(["--generate", "--empty", "--shared"]);
    const list = (f: string) => (args[args.indexOf(f) + 1] ?? "").split(",").filter(Boolean);
    const adapters = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1] ?? ""));
    const made = await runProvision(process.env, { gate: args.includes("--gate"), adapters, generate: args.includes("--generate") ? list("--generate") : [], empty: args.includes("--empty") ? list("--empty") : [], shared: args.includes("--shared") ? list("--shared") : [], identityKeys: args.includes("--identity-keys"), prune: args.includes("--prune") });
    console.log(made.length ? `provisioned ${made.join(", ")}` : "nothing to provision");
    break;
  }
  case "verify": {
    const root = flag("--from");
    if (!root) throw new Error(`verify needs --from\n${usage}`);
    const warehouseUrl = warehouseUrlOf("verify", flag("--warehouse-url") ?? process.env.AIDENHQ_LEGACY_WAREHOUSE_URL);
    const owner = openStore(process.env.DATABASE_URL ?? "", { role: "owner" });
    try {
      // The carried sign-ins are checked by the held kernel, which holds the module host they are bound through.
      const carried = async () => CarriedStates.parse(await askKernel(controlSocket(kernelRunDir(process.env)), "/credentials", {})).carried;
      const report = await withVault(process.env, (vault) => verifyImport(owner, { root, pcSchema: flag("--pc-schema") ?? "cutover_pc", warehouseUrl }, { vault, carried }));
      await writeVerifyReport(owner, report);
      console.log(JSON.stringify(report));
      // The last line names what failed: the updater's alert quotes the end of this output.
      if (!report.ok) console.log(`failed: ${report.checks.filter((k) => !k.ok).map((k) => `${k.name}: ${k.detail.slice(0, 150)}`).join("; ")}`);
      process.exitCode = report.ok ? 0 : 1;
    } finally {
      await owner.close();
    }
    break;
  }
  case "import": {
    const from = flag("--from");
    const warehouseUrl = process.env.AIDENHQ_LEGACY_WAREHOUSE_URL;
    if (args.includes("--report")) {
      if (!args.includes("--post")) throw new Error(usage);
      // Through the kernel: closing the move's gate wakes the tasks blocked on it, which only its engine can start.
      console.log(z.object({ text: z.string() }).parse(await askKernel(controlSocket(kernelRunDir(process.env)), "/report", {})).text);
    } else if (args.includes("--module")) {
      const module = flag("--module");
      if (!module || !warehouseUrl) throw new Error(`import --module needs a module name and AIDENHQ_LEGACY_WAREHOUSE_URL\n${usage}`);
      console.log(JSON.stringify(await askKernel(controlSocket(kernelRunDir(process.env)), "/reimport", { module, warehouseUrl, pcSchema: flag("--pc-schema") ?? "cutover_pc" })));
    } else if (args.includes("--apps")) {
      if (!from) throw new Error(`import --apps needs --from\n${usage}`);
      // `--held`: the held kernel's own apps (the ones the tail writes to); else the release's own manifests (the dry run).
      const plans = args.includes("--held")
        ? AppsAnswer.parse(await askKernel(controlSocket(kernelRunDir(process.env)), "/apps", { from, appHost: appHostOf(process.env) })).apps
        : appsPlan(manifestApps([...bundledManifests(modulesDir(process.env)).manifests.values(), ...portedLocal(from).manifests]), legacyApps(from), appHostOf(process.env));
      console.log(JSON.stringify({ apps: plans.map((p) => ({ ...p, line: planLine(p) })) }));
    } else if (args.includes("--local-modules")) {
      if (!from) throw new Error(`import --local-modules needs --from\n${usage}`);
      const to = flag("--to");
      console.log(JSON.stringify({ modules: portedLocal(from, to).modules.map((m) => ({ ...m, line: localLine(m) })) }));
    } else if (args.includes("--connections-plan")) {
      if (!from) throw new Error(`import --connections-plan needs --from\n${usage}`);
      console.log(JSON.stringify({ connections: connectionsPlan(bundledManifests(modulesDir(process.env)).manifests, connectionHostOf(process.env)) }));
    } else if (args.includes("--check")) {
      const connections = flag("--connections");
      if (!from) throw new Error(`import --check needs --from\n${usage}`);
      const owner = flag("--owner");
      const bundled = bundledManifests(modulesDir(process.env));
      const problems = [
        ...bundled.refused.map((r) => `manifest: ${r}`),
        ...(await checkLegacy({ root: from, pcSchema: "cutover_pc", warehouseUrl: warehouseUrlOf("import --check", warehouseUrl) }, { manifests: bundled.manifests, now: new Date(), ...(connections ? { connections: readConnections(connections) } : {}), ...(owner ? { owner } : {}) })),
      ];
      for (const p of problems) console.error(p);
      console.log(JSON.stringify({ ok: problems.length === 0, problems }));
      process.exitCode = problems.length ? 1 : 0;
    } else if (args.includes("--archive")) {
      const to = flag("--to");
      if (!from || !to) throw new Error(`import --archive needs --from and --to\n${usage}`);
      console.log(JSON.stringify({ archived: archiveLegacy(from, to) }));
    } else if (args.includes("--stage-copy")) {
      const to = flag("--to");
      if (!from || !to) throw new Error(usage);
      const logsFrom = flag("--runner-logs");
      const logsTo = flag("--logs-to");
      const notesFrom = flag("--notes-from");
      const instanceSha = flag("--instance-sha");
      console.log(JSON.stringify(await stageCopy({ from, to, now: new Date(), ...(logsFrom && logsTo ? { logsFrom, logsTo } : {}), ...(notesFrom ? { notesFrom } : {}), ...(instanceSha ? { instanceSha } : {}) })));
    } else {
      const opt = (name: string) => flag(name);
      const req = ImportRequest.parse({
        stage: flag("--stage"), from, warehouseUrl: warehouseUrlOf("import --stage", warehouseUrl), pcSchema: opt("--pc-schema") ?? "cutover_pc",
        ddl: opt("--ddl"), runnerLogs: opt("--runner-logs"), connections: opt("--connections"), legacyVault: opt("--legacy-vault"), owner: opt("--owner"), ciRunners: opt("--ci-runners"), archived: opt("--archived"),
        appHost: appHostOf(process.env),
      });
      const out = await askKernel(controlSocket(kernelRunDir(process.env)), "/import", req);
      console.log(JSON.stringify(out));
    }
    break;
  }
  case "accounts": {
    if (!args.includes("--live")) throw new Error(usage);
    const owner = openStore(process.env.DATABASE_URL ?? "", { role: "owner" });
    try {
      console.log(`${await accountsLive(owner)} accounts live`);
    } finally {
      await owner.close();
    }
    break;
  }
  case "signin-check":
    console.log(JSON.stringify(await askKernel(controlSocket(kernelRunDir(process.env)), "/signin-check", {})));
    break;
  case "launcher":
    await import("../launcher/main.ts");
    break;
  case "settings": {
    if (args[0] !== "seed") throw new Error(usage);
    const { seedSettings } = await import("../src/lifecycle/index.ts");
    const values = z.record(z.string(), z.unknown()).parse(JSON.parse(await Bun.stdin.text()));
    console.log(JSON.stringify(await seedSettings(process.env, values)));
    break;
  }
  case "host": {
    const { hostMain } = await import("../src/kube/index.ts");
    await hostMain(process.env);
    break;
  }
  default:
    console.error(usage);
    process.exit(2);
}
