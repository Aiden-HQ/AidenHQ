// A hosted instance's first start (docs/design/hosted.md), what ops/setup.sh does on a self-hosted host, run by the kernel
// in the background until the vault holds `bootstrap_done`: the starting secrets (scripts/bootstrap.sh, the same list),
// Paperclip's owner password, the instance repo seeded on the kernel's volume (codehost-local's `local/aidenhq-instance`) from
// the chart's bootstrap settings, then the first apply (scripts/hosted-apply.ts), each write awaited into the runtime Secret.
// /readyz answers 200 only once this is done and a generation is good.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import YAML from "yaml";

const repoRoot = resolve(import.meta.dirname, "../../..");
/** Modules a hosted instance doesn't run: they need the host (its sessions box, metrics, CI runners, the server itself). */
export const HOST_ONLY = ["sessions", "monitoring", "ci", "server-manager"];

const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => new Promise<void>((ok, no) => {
  const c = spawn(cmd, args, { cwd: repoRoot, env, stdio: "inherit" });
  c.on("error", no);
  c.on("close", (code) => (code === 0 ? ok() : no(new Error(`${cmd} ${args.slice(0, 2).join(" ")} exited ${code}`))));
});

export async function bootstrap({ secretsDir, instanceDir, instanceRemote, dataDir, sync, restart, log, env = process.env }: {
  /** Rolls a Deployment (kube/apply.ts kubeRestart): Paperclip, so its sign-up closes once the owner exists. */
  restart: (services: string[]) => Promise<unknown>;
  secretsDir: string; instanceDir: string; instanceRemote: string; dataDir: string;
  /** The vault into the runtime Secret, awaited (secrets.ts syncRuntime). */
  sync: () => Promise<unknown>;
  log: (msg: string, f?: Record<string, unknown>) => void; env?: NodeJS.ProcessEnv;
}) {
  const apply = (args: string[]) => run("flock", [join(dataDir, "apply.lock"), process.execPath, "scripts/hosted-apply.ts", ...args], { ...env, PAPERCLIP_EMAIL: String(JSON.parse(env.AIDENHQ_BOOTSTRAP_SETTINGS || "{}").owner_email ?? "") });
  // A later start (a new product image or release images, a moved chart): one apply, a no-op when its generation already runs.
  if (existsSync(join(secretsDir, "bootstrap_done"))) return void (await apply(["--unit", `start-${Date.now()}`]));
  log("hosted bootstrap: starting");
  await run("bash", ["scripts/bootstrap.sh"], env);
  const pw = join(secretsDir, "paperclip_owner_password");
  if (!existsSync(pw) || !readFileSync(pw, "utf8").trim()) writeFileSync(pw, randomBytes(18).toString("base64url"), { mode: 0o600 });
  await sync();
  // Seeded until its main exists (a start cut off mid-seed starts it again).
  if (spawnSync("git", ["--git-dir", instanceRemote, "rev-parse", "--verify", "--quiet", "main"]).status !== 0) {
    // The chart's seed settings (owner, provider, quiet start, exposure…) and the default bundle without the host's modules.
    const settings = JSON.parse(env.AIDENHQ_BOOTSTRAP_SETTINGS || "{}") as Record<string, unknown>;
    const bundle = (JSON.parse(readFileSync(join(repoRoot, "modules/marketplace.json"), "utf8")).bundle as string[]).filter((m) => !HOST_ONLY.includes(m));
    const git = (...a: string[]) => execFileSync("git", a, { stdio: ["ignore", "ignore", "inherit"] });
    if (!existsSync(join(instanceRemote, "HEAD"))) git("init", "--quiet", "--bare", "-b", "main", instanceRemote);
    git("-C", instanceRemote, "config", "receive.denyNonFastForwards", "true");
    rmSync(instanceDir, { recursive: true, force: true });
    git("clone", "--quiet", instanceRemote, instanceDir);
    // ops/setup.sh's defaults where the chart gives none; anything else the bundle requires is the chart's to set.
    const seeded = { channels: ["web"], quiet_start: "on", autonomy: "full", owner_name: "Owner", timezone: "UTC", product_repo: "Aiden-HQ/AidenHQ", ...settings };
    writeFileSync(join(instanceDir, "instance.yaml"), `# A hosted AidenHQ. Changed through the Engineer and your approval; see docs/USAGE.md.\n${YAML.stringify({ product: env.AIDENHQ_PRODUCT_SHA, modules: bundle, settings: seeded }, { lineWidth: 0 })}`);
    writeFileSync(join(instanceDir, "apps.yaml"), "apps: []\n");
    mkdirSync(join(instanceDir, "agents"), { recursive: true });
    // Compiled (staged: it writes nothing live) before it reaches main: a seed the bundle refuses is never the instance, and the
    // next try seeds again from the chart's values as they are then.
    await run(process.execPath, ["scripts/compile.ts", "--stage"], env);
    git("-C", instanceDir, "add", "-A");
    git("-C", instanceDir, "-c", "user.name=setup", "-c", "user.email=setup@aidenhq.invalid", "commit", "--quiet", "-m", "instance");
    git("-C", instanceDir, "push", "--quiet", "origin", "main");
    log("hosted bootstrap: instance repo seeded");
  }
  mkdirSync(dataDir, { recursive: true });
  // Each try is a fresh attempt (--force): a failed one is never held while the first start is retried.
  await apply(["--unit", "bootstrap", "--force"]);
  writeFileSync(join(secretsDir, "bootstrap_done"), `${new Date().toISOString()}\n`, { mode: 0o600 });
  await sync();
  await restart(["paperclip"]);
  log("hosted bootstrap: done");
}
