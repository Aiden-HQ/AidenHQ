// `aidenhq`, the release image's entry point (ENTRYPOINT in core/Dockerfile). The updater runs these entries beside or instead of
// the kernel; the kernel itself is `aidenhq kernel`.
//   kernel                      the kernel: held until its release's reopen row exists, drains on SIGTERM
//   migrate                     apply the packaged migrations in one transaction (and make the install's workspace row)
//   schema --packaged           print how many migrations this image packages (no database)
//   prepared                    exit 0 when the held kernel passed its gate (asks the listener)
//   open --release <r>          insert core_meta.reopened for <r> (idempotent) and wake the held kernel
//   ready                       exit 0 when the kernel is open and ready
//   sandbox-args official [-- <cmd...>]   print, as JSON, the bwrap argv the bundled worker's sandbox builds for <cmd>
//   provision [--gate] [<adapter>...]   create the vault files a container mounts (adapter bearers, the send key, the gate's secret and key)
//   setup-link [--hash h] [--email e]   a one-time /setup?token= path (--hash stores the caller's own token hash instead)
//   reset <email>               end the account's sessions, clear its authenticator, print a setup link bound to its email
//   verify --from <legacy root> [--pc-schema s] [--warehouse-url u]   check the imported core against the frozen legacy stores
//                               (the warehouse URL defaults to AIDENHQ_LEGACY_WAREHOUSE_URL); prints the report JSON,
//                               writes it to cutover.report, exits 0 only when every check passes
//   launcher                    the sandbox launcher (the compose service `launcher`)
import { loadConfig } from "../src/config/index.ts";
import { migrationsDir, packagedSchema, probeReady, recordOpen, runKernel, runMigrate, runProvision, runReset, runSetupLink } from "../src/lifecycle/index.ts";
import { verifyImport, writeVerifyReport } from "../src/cutover/index.ts";
import { bwrapSandbox, fileVault } from "../src/modhost/index.ts";
import { openStore } from "../src/store/index.ts";

const [cmd, ...args] = process.argv.slice(2);
const usage = "usage: aidenhq kernel | migrate | schema --packaged | prepared | open --release <r> | ready | provision | sandbox-args official [-- <cmd...>] | setup-link [--hash h] [--email e] | reset <email> | verify --from <legacy root> [--pc-schema s] [--warehouse-url u] | launcher";
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const listener = () => `http://127.0.0.1:${process.env.AIDENHQ_PORT ?? "3000"}`;

switch (cmd) {
  case "kernel":
    await runKernel(process.env);
    break;
  case "migrate": {
    const applied = await runMigrate(process.env);
    console.log(applied.length ? `applied ${applied.join(", ")}` : "no migrations to apply");
    break;
  }
  case "schema":
    if (!args.includes("--packaged")) throw new Error(usage);
    console.log(packagedSchema(migrationsDir(process.env)));
    break;
  case "prepared":
  case "ready":
    process.exit((await probeReady(listener(), cmd)) ? 0 : 1);
    break;
  case "open": {
    const release = flag("--release");
    if (!release) throw new Error(usage);
    const owner = openStore(loadConfig(process.env), { role: "owner" });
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
    const out = await runSetupLink(process.env, { ...(hash ? { hash } : {}), ...(email ? { email } : {}) });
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
    const made = runProvision(process.env, { gate: args.includes("--gate"), adapters: args.filter((a) => !a.startsWith("--")) });
    console.log(made.length ? `provisioned ${made.join(", ")}` : "nothing to provision");
    break;
  }
  case "verify": {
    const root = flag("--from");
    const warehouseUrl = flag("--warehouse-url") ?? process.env.AIDENHQ_LEGACY_WAREHOUSE_URL;
    if (!root || !warehouseUrl) throw new Error(`verify needs --from and a warehouse URL (--warehouse-url or AIDENHQ_LEGACY_WAREHOUSE_URL)\n${usage}`);
    const owner = openStore(loadConfig(process.env), { role: "owner" });
    try {
      const report = await verifyImport(owner, { root, pcSchema: flag("--pc-schema") ?? "cutover_pc", warehouseUrl }, { vault: fileVault(process.env.AIDENHQ_SECRETS ?? "/var/lib/aidenhq/secrets") });
      await writeVerifyReport(owner, report);
      console.log(JSON.stringify(report));
      process.exitCode = report.ok ? 0 : 1;
    } finally {
      await owner.close();
    }
    break;
  }
  case "launcher":
    await import("../launcher/main.ts");
    break;
  default:
    console.error(usage);
    process.exit(2);
}
