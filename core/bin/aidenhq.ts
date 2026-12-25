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
//   launcher                    the sandbox launcher (the compose service `launcher`)
//   settings seed               a hosted install's first settings from stdin (JSON {key: value}), each saved once: an owner's later edit is kept
//   host                        the hosted install's host (Kubernetes): the updater's engine, its private API and the launcher (docs/hosting/kubernetes.md)
import { z } from "zod";
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";
import { migrationsDir, modulesDir, moduleMigrations, packagedSchema, probeReady, recordOpen, runKernel, runKeyWraps, runMigrate, runOpenWraps, runProvision, runReset, runServerRewrap, runSetupLink, watchKernel, withVault } from "../src/lifecycle/index.ts";
import { bwrapSandbox } from "../src/modhost/index.ts";
import { pingParent } from "../src/proc/index.ts";
import { openStore } from "../src/store/index.ts";

const [cmd, ...args] = process.argv.slice(2);

const usage = "usage: aidenhq kernel | migrate | schema --packaged | schema --modules | secret get|put <name> [--out <file>] | prepared | open --release <r> | ready | provision | sandbox-args official [-- <cmd...>] | setup-link [--hash h] [--email e] [--name n] | reset <email> | launcher | settings seed | host";
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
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
