// The kernel's hosted runtime (AIDENHQ_RUNTIME=kubernetes, set by deploy/helm/aidenhq): main.ts reads the switch once and
// takes these in place of the self-hosted launcher, box gateway and host apply. Self-hosted never constructs any of it.
import { join } from "node:path";
import type { Whoami } from "../identity.ts";
import type { SandboxConfig } from "../sandbox.ts";
import { kubeClient } from "./client.ts";
import { kubeComputers } from "./computers.ts";
import { createFiles } from "./files.ts";
import { clusterFromEnv } from "./job.ts";
import { kubeRestart, kubeRuntime } from "./apply.ts";
import type { SecretStore } from "../module-secrets.ts";
import { bootstrap } from "./bootstrap.ts";
import { kubeSecretStore, syncRuntime } from "./secrets.ts";

export const hostedRuntime = (env: (k: string) => string | undefined) => env("AIDENHQ_RUNTIME") === "kubernetes";

export function createHosted({ env, sandbox, secret, whoami, privileged, log }: {
  env: (k: string) => string | undefined; sandbox: SandboxConfig; secret: (name: string) => string; whoami: Whoami;
  /** A module's compiled `privileged` list (config/kernel/modules.json). */
  privileged: (module: string) => string[];
  log: (msg: string, f?: Record<string, unknown>) => void;
}) {
  const cluster = clusterFromEnv(env);
  const kube = kubeClient();
  const computers = kubeComputers({ cluster, kube, cfg: sandbox, secret, log, claudeLoginDir: join(env("AIDENHQ_STATE_DIR") ?? "/data/state", "claude", "login") /* the claude box's CLAUDE_CONFIG_DIR (templates/claude-box.yaml) */ });
  const files = createFiles({ secret: () => secret("gateway_job_secret"), runsDir: join(sandbox.boxDir, "runs"), tasksDir: join(sandbox.workDir, "tasks"), whoami, mayReadBundles: (m) => privileged(m).includes("git-credential"), log });
  const sync = () => syncRuntime({ kube, namespace: cluster.namespace, name: env("AIDENHQ_RUNTIME_SECRET") ?? "", dir: sandbox.secretsDir, staticKeys: JSON.parse(env("AIDENHQ_STATIC_KEYS") || "[]") as string[] });
  const restart = kubeRestart({ kube, namespace: cluster.namespace, sync });
  const restartServing = kubeRestart({ kube, namespace: cluster.namespace, sync, serving: true });
  return {
    cluster, kube, computers, files, sync,
    /** ops.ts's pause: the module services scaled to 0, their CronJobs suspended. */
    runtime: kubeRuntime({ kube, namespace: cluster.namespace }),
    /** The Kubernetes Secret backend (secrets.ts kubeSecretStore) over the vault view. */
    store: (vault: SecretStore): SecretStore => kubeSecretStore({ kube, namespace: cluster.namespace, runtimeSecret: env("AIDENHQ_RUNTIME_SECRET") ?? "", staticKeys: JSON.parse(env("AIDENHQ_STATIC_KEYS") || "[]") as string[], secretsDir: sandbox.secretsDir, vault }),
    /** fleet-ops `recreate`: the saved secret into the runtime Secret, then the Deployments rolled. */
    restart,
    /** module-secrets.ts `recreate`: the same, done once their new pods serve (a saved value is in use then). */
    restartServing,
    /** The first start's setup (bootstrap.ts), in the background; tried again a minute after a failure. */
    bootstrap: (dataDir: string) => {
      const go = (): void => void bootstrap({ secretsDir: sandbox.secretsDir, instanceDir: sandbox.instanceDir ?? "", instanceRemote: env("AIDENHQ_INSTANCE_REMOTE") ?? "", dataDir, sync, restart: (s) => restart(s), log }).catch((e: Error) => { log("hosted start apply failed; tried again in a minute", { err: e.message.slice(0, 300) }); setTimeout(go, 60_000).unref(); });
      go();
    },
  };
}
export type Hosted = ReturnType<typeof createHosted>;
