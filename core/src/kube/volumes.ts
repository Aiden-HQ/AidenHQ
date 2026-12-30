// Named volumes on Kubernetes: each is a folder of the data claim (pods.ts volumeSubPath). A script on one runs in a one-shot pod
// that mounts that folder alone and reaches no network (role `volume`: no policy of the chart allows it anything). A removal is
// the host's own.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../launcher/docker.ts";
import { podName, Problem, RuntimeFailed, type Placement, type Volumes } from "../../launcher/runtime.ts";
import type { KubeClient, Obj } from "./client.ts";
import { DATA_ROOT, OWNER, OWNER_LABEL } from "./names.ts";
import { mountingOf, scriptPod, volumeSubPath } from "./pods.ts";

const REMOVE_MS = 10 * 60_000;
// A stopped script's pod is gone within its second of grace; past this the pod itself still says the volume is held.
const GONE_MS = 30_000;
const ended = (p: Obj) => p.status?.phase === "Succeeded" || p.status?.phase === "Failed";

// The host is root with only CHOWN and FOWNER: it deletes what its own user owns, and a folder of another user's, or one with no
// write bit, only once it is its own (`find` changes a folder before it reads it).
const REMOVE = 'rm -rf -- "$1" 2>/dev/null || { find "$1" -type d -exec chown -h "$(id -u)" {} \\; -exec chmod u+rwx {} \\; ; rm -rf -- "$1"; }';

/** Removes a folder that pods wrote, whoever owns its files; no pod may still mount it. */
export async function removeTree(dir: string): Promise<void> {
  const r = await exec("sh", ["-c", REMOVE, "sh", dir], { timeoutMs: REMOVE_MS, max: 4096 });
  if (r.exitCode !== 0) throw new Error(`${dir} could not be removed: ${r.timedOut ? "it took too long" : r.stderr.trim().slice(-300)}`);
}

export function kubeVolumes(k: KubeClient, o: { placement: Placement; registry: string; dataRoot?: string; gen?: () => number; held?: () => Promise<boolean>; pollMs?: number }): Volumes & { mounting<T>(names: string[], create: () => Promise<T>): Promise<T> } {
  const root = o.dataRoot ?? DATA_ROOT;
  const folder = (name: string) => join(root, volumeSubPath(name));
  // The pod that mounts a volume; one that ended holds nothing.
  const holder = async (name: string) => (await k.list("pods", { [OWNER_LABEL]: OWNER })).find((p) => !ended(p) && mountingOf(p.spec)?.data.some((m) => m.subPath === volumeSubPath(name)))?.metadata.name;
  // Deleted with a grace period, a pod leaves the API only once its container has stopped: the volume is not let go before.
  const drop = async (pod: string) => {
    await k.delete("pods", pod, { graceSeconds: 1 });
    for (const end = Date.now() + GONE_MS; (await k.get("pods", pod)) && Date.now() < end; ) await Bun.sleep(o.pollMs ?? 500);
  };
  // A box about to mount a volume has no pod to be seen by yet: each side marks its volume before it looks at the other's mark.
  const starting = new Map<string, number>(), removing = new Set<string>();
  return {
    async mounting(names, create) {
      const going = names.find((n) => removing.has(n));
      if (going) throw new Problem(503, "busy", `${going} is being removed`);
      for (const n of names) starting.set(n, (starting.get(n) ?? 0) + 1);
      try {
        return await create();
      } finally {
        for (const n of names) starting.set(n, (starting.get(n) ?? 1) - 1);
      }
    },
    exists: async (name) => existsSync(folder(name)),
    inUse: async (name) => (await holder(name)) !== undefined,
    async remove(name) {
      if (!existsSync(folder(name))) return;
      removing.add(name);
      try {
        const pod = starting.get(name) ? "a box that is starting" : await holder(name);
        if (pod) throw new RuntimeFailed(`${name} is mounted by ${pod}`);
        await removeTree(folder(name));
      } finally {
        removing.delete(name);
      }
    },
    async running(name) {
      const p = await k.get("pods", podName(name));
      return p !== null && !ended(p);
    },
    async run(s) {
      const pod = podName(s.name);
      const end = Date.now() + s.timeoutMs;
      // One an earlier host left behind.
      await drop(pod);
      if (await o.held?.()) throw new Problem(503, "busy", "the instance is held (paused, upgrading or offboarded): its volumes wait until it resumes");
      try {
        let p: Obj | null = await k.create("pods", scriptPod(s, { pod, placement: o.placement, registry: o.registry, gen: o.gen?.() ?? 0, dataRoot: root }));
        while (p && !ended(p)) {
          if (s.signal?.aborted) return { exitCode: null, output: "stopped" };
          if (Date.now() > end) return { exitCode: null, output: `not done in ${s.timeoutMs / 1000} s (${p.status?.containerStatuses?.[0]?.state?.waiting?.reason ?? p.status?.phase ?? "no status"})` };
          await Bun.sleep(o.pollMs ?? 500);
          p = await k.get("pods", pod);
        }
        if (!p) return { exitCode: null, output: "its pod was removed before it ended" };
        if (p.status?.phase === "Succeeded") return { exitCode: 0, output: "" };
        let output = "";
        for await (const c of k.logs(pod, { tailLines: 20 })) output += c;
        return { exitCode: p.status?.containerStatuses?.[0]?.state?.terminated?.exitCode ?? null, output: output.trim() };
      } finally {
        await drop(pod);
      }
    },
  };
}
