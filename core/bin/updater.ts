// aidenhq-updater, compiled with `bun build --compile` into one binary per arch (release-core.yml). The host program outside the
// kernel: it installs, verifies and updates, and its service answers the kernel on a Unix socket.
//   install [--exposure m] [--domain d] [--release r] [--one-click --setup-token-hash h] [--dry-run] [--uninstall]
//   serve                                      the service (systemd runs it): socket, health loop, resume, route recovery
//   link | reset <email>                       a new setup link, or a lost authenticator reset (inside the kernel container)
//   status                                     the owner's own root verbs: what runs, the last run's phase timings
//   update <release> | --build <sha> [--force] [--detach]
//                                              update to a release, or build a product main commit here and update to it
//                                              (docs/design/dev-deploy.md); it runs in its own systemd unit and queues
//   restore-dump                               restore the one pre-upgrade dump
//   backup [--password-stdin]                  dump the database now (with its roles, release record and the owner's key wraps) into the backup folder
//   restore [--password-stdin] <folder>        restore a backup from another server, opened with the owner's password or recovery code
//   reconcile                                  hosted (Kubernetes): ask the running host for one pass to the release the platform names (exit 0 once it is settled)
//   selftest [--dir <state dir>]               parse state.json and print the manifest format this binary reads
//   cutover --legacy-root <dir> --release <core-…> [--connections <file>] [--owner <email>] [--rollback] [--dry-run]
//                                              move a legacy install onto the new core, or resume or roll back one
import { z } from "zod";
import { FORMAT, STATE_DIR, fileStore } from "../src/updater/index.ts";

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const v = args[at + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
};
const usage = "usage: aidenhq-updater install | serve | reconcile | link | reset <email> | status | update <release> | update --build <sha> | restore-dump | backup [--password-stdin] | restore [--password-stdin] <folder> | selftest [--dir <state dir>] | cutover --legacy-root <dir> --release <core-…> [--connections <file>] [--owner <email>] [--rollback] [--dry-run]";

if (cmd === "selftest") {
  await fileStore(flag("--dir") ?? STATE_DIR).read();
  console.log(`aidenhq-updater format ${FORMAT}`);
} else if (cmd === "cutover") {
  const { cutoverCli } = await import("../src/updater/index.ts");
  const root = flag("--legacy-root");
  const release = flag("--release");
  if (!root || !release) {
    console.error(usage);
    process.exit(2);
  }
  const owner = flag("--owner");
  const { isAbsolute, resolve } = await import("node:path");
  const given = flag("--connections");
  // Made absolute as written (no `..` collapsed before a symlink is followed).
  const connections = given && !isAbsolute(given) ? `${process.cwd()}/${given}` : given;
  // Its children run as legacy's owner (`runuser`), who may not enter the operator's directory (root's home): there `find` exits 1
  // and the vault listing was dropped (cutover rehearsal, 2026-12-07). Paths are resolved first, then the verb works from `/`.
  const legacyRoot = resolve(root);
  process.chdir("/");
  process.exit(await cutoverCli({ root: legacyRoot, release, ...(owner ? { owner } : {}), ...(connections ? { connections } : {}), rollback: args.includes("--rollback"), dryRun: args.includes("--dry-run") }));
} else if (cmd === "install") {
  const { install } = await import("../src/updater/install.ts");
  const { wire } = await import("../src/updater/wire.ts");
  const keyFile = process.env.AIDENHQ_SECRETS_FILE;
  const openrouterKey = keyFile ? (await Bun.file(keyFile).text()).trim() : process.env.OPENROUTER_KEY;
  const w = wire();
  const exposure = z.enum(["auto", "local", "public", "tailscale", "cloudflare"]).parse(flag("--exposure") ?? process.env.AIDENHQ_EXPOSURE ?? "auto");
  const release = flag("--release");
  const domain = flag("--domain");
  const hash = flag("--setup-token-hash");
  const email = process.env.AIDENHQ_OWNER_EMAIL;
  const ownerName = process.env.AIDENHQ_OWNER_NAME?.trim();
  const oneClick = args.includes("--one-click");
  const { Restart } = await import("../src/updater/run.ts");
  const { SelfUpdated } = await import("../src/updater/wire.ts");
  const { withLock } = await import("../src/updater/state.ts");
  const { mkdirSync } = await import("node:fs");
  const dryRun = args.includes("--dry-run");
  const run = () => install(
    w.installDeps({ ...(release ? { release } : {}), ...(openrouterKey ? { openrouterKey } : {}), tailscale: !args.includes("--no-tailscale"), ...(process.env.AIDENHQ_TS_AUTHKEY_FILE ? { tsKeyFile: process.env.AIDENHQ_TS_AUTHKEY_FILE } : {}) }),
    { exposure, ...(domain ? { domain } : {}), oneClick, ...(hash ? { setupTokenHash: hash } : {}), dryRun, ...(email ? { ownerEmail: email } : {}), ...(ownerName ? { ownerName } : {}), uninstall: args.includes("--uninstall"), ...(release ? { release } : {}) },
  );
  // The installer holds the updater's one lock for every mutation, so it never overlaps the service's own update or settings push. A
  // dry run changes nothing, so it takes no lock and leaves no state directory behind.
  if (!dryRun) mkdirSync(w.dir, { recursive: true, mode: 0o700 });
  const code = await (dryRun ? run() : withLock(w.dir, run)).catch((e: unknown) => {
    // The new updater binary is on disk and the run is recorded: it carries on from there, with the same arguments.
    if (e instanceof Restart || e instanceof SelfUpdated) return Bun.spawnSync([process.execPath, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1;
    throw e;
  });
  process.exit(code);
} else if (cmd === "reconcile") {
  const { reconcileOnce } = await import("../src/kube/index.ts");
  process.exit((await reconcileOnce(process.env)) ? 0 : 1);
} else if (cmd === "serve") {
  const { serve } = await import("../src/updater/serve.ts");
  await serve();
} else if (cmd === "link" || cmd === "reset" || cmd === "status" || cmd === "update" || cmd === "restore-dump" || cmd === "backup" || cmd === "restore") {
  const { ownerVerb } = await import("../src/updater/verbs.ts");
  process.exit(await ownerVerb(cmd, args));
} else {
  console.error(usage);
  process.exit(2);
}
