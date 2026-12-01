// `docker exec` for a hosted instance (AIDENHQ_RUNTIME=kubernetes): every place the kernel runs `docker exec` into a service's
// container runs this instead, so the callers keep a real ChildProcess.
//   node exec.ts [-i] [-e K=V]... <component> <argv...>
// picks a Ready pod of this instance labelled with that component, runs argv there with that env, pipes stdio (stdin only
// with -i) and exits with the command's code. The component is the compose key / Deployment name (paperclip, claude-box).
import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { kubeClient } from "./client.ts";

const SA_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
type Pod = { metadata: { name: string; deletionTimestamp?: string }; spec?: { containers?: { name: string }[] }; status?: { phase?: string; conditions?: { type: string; status: string }[] } };

export async function main(args: string[], env = process.env): Promise<number> {
  const vars: string[] = [];
  let stdin = false, i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    if (args[i] === "-i") stdin = true;
    else if (args[i] === "-e") vars.push(args[++i] ?? "");
    else { console.error(`exec: unknown option ${args[i]}`); return 2; }
  }
  const [component, ...argv] = args.slice(i);
  if (!component || !argv.length) { console.error("usage: exec [-i] [-e K=V]... <component> <command...>"); return 2; }
  const ns = env.AIDENHQ_NAMESPACE, instance = env.AIDENHQ_INSTANCE;
  if (!ns || !instance) { console.error("exec: AIDENHQ_NAMESPACE and AIDENHQ_INSTANCE are the chart's"); return 2; }
  const kube = kubeClient();
  const sel = encodeURIComponent(`app.kubernetes.io/instance=${instance},app.kubernetes.io/component=${component}`);
  const list = await kube.request<{ items?: Pod[] }>("GET", `/api/v1/namespaces/${ns}/pods?labelSelector=${sel}`);
  if (list.status !== 200) { console.error(`exec: listing ${component}'s pods: ${list.status}`); return 1; }
  const pod = (list.json.items ?? []).find((p) => p.status?.phase === "Running" && !p.metadata.deletionTimestamp && p.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"));
  if (!pod) { console.error(`Error: No such container: ${component} (no Ready pod)`); return 1; }
  const code = await kube.exec(ns, pod.metadata.name, pod.spec?.containers?.[0]?.name ?? component, vars.length ? ["env", ...vars, ...argv] : argv, {
    ...(stdin ? { stdin: process.stdin } : {}), out: (b) => void process.stdout.write(b), err: (b) => void process.stderr.write(b),
  }).catch((e: Error) => (console.error(`exec: ${e.message}`), 1));
  return code;
}

const toolEnv = () => ({ ...process.env, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? (existsSync(SA_CA) ? SA_CA : "") });
const tool = (args: string[]) => [process.execPath, [import.meta.filename, ...args.slice(args[0] === "exec" ? 1 : 0)]] as const;
/** `spawn("docker", ["exec", …])` for a hosted kernel: the same arguments, this tool run instead (the command is ignored). */
export const kubeRun = ((_cmd: string, args: string[], o: SpawnOptions = {}) => { const [c, a] = tool(args); return spawn(c, a, { ...o, env: toolEnv() }); }) as typeof spawn;
export const kubeRunSync = ((_cmd: string, args: string[], o: SpawnSyncOptions = {}) => { const [c, a] = tool(args); return spawnSync(c, a, { ...o, env: toolEnv() }); }) as typeof spawnSync;

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
