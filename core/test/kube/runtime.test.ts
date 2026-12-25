// Boxes as pods: placement on the host's node under gVisor, only the binds' subPaths of the data claim, no token or secret volume,
// the owner and generation labels, interactive exec, Pending past its deadline failing as recoverable, and the kinds not started as plain pods.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kubeRuntime, PENDING_MS, podName, type LaunchInputs } from "../../src/kube/index.ts";

// The pod names Kubernetes gets for the two boxes (a launcher name with `_` gets a hash).
const POD = podName("aidenhq-sbx-T_42-g3");
const JOB = podName("aidenhq-sbx-J_1-g1");
import { fakeApi } from "./fake-api.ts";

const root = mkdtempSync(join(tmpdir(), "kube-rt-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const placement = (node = "n") => ({ class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node });

function session(o: Partial<LaunchInputs> = {}): LaunchInputs {
  return {
    name: "aidenhq-sbx-T_42-g3", image: "ghcr.io/aiden-hq/computer@sha256:" + "c".repeat(64), env: { HOME: "/workspace/.aidenhq/home" },
    binds: [{ source: "/var/lib/aidenhq/launcher/runs/T_42/out/g3", target: "/aidenhq-out", readOnly: false }, { source: "/var/lib/aidenhq/launcher/runs/T_42/in", target: "/aidenhq-in", readOnly: true }],
    volumes: [{ name: "aidenhq-ws-T_42", target: "/workspace", readOnly: false }], tmpfs: [], network: "aidenhq-boxes", hosts: [],
    labels: { "aidenhq.sandbox": "T_42", "aidenhq.gen": "3", "aidenhq.kind": "session" }, user: "10001:10001", readOnly: false,
    command: [], entrypoint: null, resources: { memoryMb: 4096, cpus: 2, pids: 1024, shm: false }, runtimeClass: "runsc", workdir: "/workspace",
    securityOpts: ["no-new-privileges"], capDrop: ["ALL"], capAdd: [], ...o,
  };
}

describe("kubeRuntime", () => {
  test("a session pod: the host's node, gVisor, binds as subPaths, no token, owner and gen labels", async () => {
    const k = fakeApi();
    let t = 0;
    const rt = kubeRuntime(k, { placement: placement("gke-node-7"), registry: "europe-docker.pkg.dev/p/aidenhq", gen: () => 5, dataRoot: root, now: () => t });
    await rt.start(session());
    const pod = k.must("pods", POD);
    expect(pod.spec.runtimeClassName).toBe("gvisor");
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.nodeSelector).toEqual({ "cloud.google.com/compute-class": "aiden-sandbox" });
    expect(pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0]).toEqual({ key: "kubernetes.io/hostname", operator: "In", values: ["gke-node-7"] });
    expect(pod.spec.volumes).toEqual([{ name: "data", persistentVolumeClaim: { claimName: "data" } }]);
    expect(pod.spec.containers[0].volumeMounts).toEqual([
      { name: "data", mountPath: "/aidenhq-out", subPath: "launcher/runs/T_42/out/g3", readOnly: false },
      { name: "data", mountPath: "/aidenhq-in", subPath: "launcher/runs/T_42/in", readOnly: true },
      { name: "data", mountPath: "/workspace", subPath: "volumes/aidenhq-ws-t-42", readOnly: false },
    ]);
    expect(pod.spec.containers[0].image).toBe("europe-docker.pkg.dev/p/aidenhq/aiden-hq/computer@sha256:" + "c".repeat(64));
    expect(pod.metadata.labels).toMatchObject({ "aidenhq.ai/owner": "host", "aidenhq.ai/gen": "5", "aidenhq.ai/part": "box", "aidenhq.kind": "session" });
    expect(pod.metadata.annotations?.["aidenhq.ai/run"]).toBe("aidenhq-sbx-T_42-g3");
    expect(existsSync(join(root, "volumes/aidenhq-ws-t-42"))).toBe(true);
    expect(await rt.list("T_42")).toEqual([expect.objectContaining({ name: "aidenhq-sbx-T_42-g3", id: "T_42", gen: 3, kind: "session", state: "running", memoryMb: 4096 })]);
  });

  test("a pod's memory limit reads back in MiB, in Mi or Gi, and is null when it declares none", async () => {
    const k = fakeApi();
    const rt = kubeRuntime(k, { placement: placement(), registry: "", dataRoot: root });
    await rt.start(session());
    const pod = k.must("pods", POD);
    pod.spec.containers[0].resources.limits.memory = "8Gi";
    await k.replace("pods", pod);
    expect((await rt.list("T_42"))[0]?.memoryMb).toBe(8192);
    const bare = k.must("pods", POD);
    delete bare.spec.containers[0].resources.limits;
    await k.replace("pods", bare);
    expect((await rt.list("T_42"))[0]?.memoryMb).toBeNull();
  });

  test("stop ends a box but keeps its pod for its result; a Pending pod reads as a launch in progress", async () => {
    const k = fakeApi();
    k.podPhase = () => ({ phase: "Pending" });
    const rt = kubeRuntime(k, { placement: placement(), registry: "", dataRoot: root, graceS: 10 });
    await rt.start(session());
    expect((await rt.list("T_42"))[0]?.state).toBe("running");
    k.setPod(POD, "Running");
    await rt.stop("aidenhq-sbx-T_42-g3", 10_000);
    const pod = k.must("pods", POD);
    expect(pod.spec.activeDeadlineSeconds).toBeGreaterThanOrEqual(1);
    // The launcher's grace, set when the pod was made (a stop changes only the deadline).
    expect(pod.spec.terminationGracePeriodSeconds).toBe(10);
  });

  test("while the instance is held no box starts", async () => {
    const rt = kubeRuntime(fakeApi(), { placement: placement(), registry: "", dataRoot: root, held: async () => true });
    await expect(rt.start(session())).rejects.toThrow("the instance is held");
  });

  test("a bind outside the data claim is refused, as are the kinds the host runs its own way (apps, builds, runners)", async () => {
    const rt = kubeRuntime(fakeApi(), { placement: placement(), registry: "", dataRoot: root });
    await expect(rt.start(session({ binds: [{ source: "/etc", target: "/x", readOnly: true }] }))).rejects.toThrow("outside the install's data");
    for (const kind of ["build", "app", "runner"]) await expect(rt.start(session({ labels: { "aidenhq.kind": kind } }))).rejects.toThrow("is not started as a pod");
  });

  test("run-scoped credentials become the pod's own Secret, gone with the pod", async () => {
    const k = fakeApi();
    const file = join(root, "env");
    writeFileSync(file, "AIDENHQ_SANDBOX_TOKEN=t0k\n");
    const rt = kubeRuntime(k, { placement: placement(), registry: "", dataRoot: root });
    await rt.start(session({ envFile: file }));
    expect(k.must("secrets", `${POD}-env`).stringData).toEqual({ AIDENHQ_SANDBOX_TOKEN: "t0k" });
    expect(k.must("pods", POD).spec.containers[0].envFrom).toEqual([{ secretRef: { name: `${POD}-env` } }]);
    expect(JSON.stringify(k.must("pods", POD))).not.toContain("t0k");
    await rt.remove("aidenhq-sbx-T_42-g3");
    expect(await k.get("secrets", `${POD}-env`)).toBeNull();
  });

  test("ended() carries gen and exit code; a pod Pending past the deadline is deleted and ends with no code", async () => {
    const k = fakeApi();
    let t = Date.now();
    const rt = kubeRuntime(k, { placement: placement(), registry: "", dataRoot: root, pollMs: 1, now: () => t });
    await rt.start(session());
    k.podPhase = () => ({ phase: "Pending" });
    await rt.start(session({ name: "aidenhq-sbx-J_1-g1", labels: { "aidenhq.sandbox": "J_1", "aidenhq.gen": "1", "aidenhq.kind": "job" } }));
    k.setPod(POD, "Failed", 2);
    const it = rt.ended()[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ name: "aidenhq-sbx-T_42-g3", id: "T_42", gen: 3, kind: "session", exitCode: 2 });
    t += PENDING_MS + 60_000;
    expect((await it.next()).value).toEqual({ name: "aidenhq-sbx-J_1-g1", id: "J_1", gen: 1, kind: "job", exitCode: null });
    expect(await k.get("pods", JOB)).toBeNull();
  });

  test("exec streams both ways", async () => {
    const k = fakeApi();
    k.onExec = () => ({ echo: true });
    const rt = kubeRuntime(k, { placement: placement(), registry: "", dataRoot: root });
    await rt.start(session({ labels: { "aidenhq.sandbox": "C", "aidenhq.gen": "1", "aidenhq.kind": "claude" }, name: "claude-box" }));
    const s = await rt.exec("claude-box", ["sh"], { stdin: true, tty: true });
    s.stdin.end("hello");
    let out = "";
    for await (const c of s.stdout) out += String(c);
    expect(out).toBe("hello");
    expect(await s.exit).toBe(0);
  });
});
