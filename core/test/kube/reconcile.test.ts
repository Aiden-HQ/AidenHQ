// The hosted host end to end on the fake API: a first install in the installer's order, an upgrade through the updater's own
// phases, a kill at each step resuming to the same end, holds, node moves and the private API's refusals.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { STORE_FORMAT, mutex, recordPaused } from "../../src/kube/index.ts";
import { R1, R2, call, world, Killed, type World } from "./world.ts";

let open: World[] = [];
const make = (...a: Parameters<typeof world>) => {
  const w = world(...a);
  open.push(w);
  return w;
};
afterEach(() => {
  for (const w of open) w.stop();
  open = [];
});
const status = async (w: World) => (await call(w, "GET", "/release", undefined, "ops")).status;
const cmds = (w: World) => w.log.filter((l) => !l.startsWith("secret get"));

describe("first install", () => {
  test("a double underscore in an input's key is the vault name's slash", async () => {
    const w = make({ inputs: { secrets__slack__slack_client_id: "id", ops_key: "ops" } });
    await w.rec.reconcile();
    expect(cmds(w)).toContain("secret put secrets/slack/slack_client_id");
    expect(cmds(w).some((c) => c.includes("slack__"))).toBe(false);
  });

  test("seed, Postgres, migrate, provision, named inputs, settings once, held kernel, open, ready", async () => {
    const w = make();
    expect(await status(w)).toBe(503);
    const s = await w.rec.reconcile();
    expect(s).toMatchObject({ phase: "good", origin: "install", to: { release: R1.release } });
    // The engine's own order: the (empty) database dumped, migrated, then the start provisions, imports and seeds before the held
    // kernel; the module services start again after the reopen.
    expect(cmds(w)).toEqual(["pod dump", "migrate", "provision --gate", "secret put openrouter_key", "secret put ops_key", "secret put auth_secret", "settings seed", `open --release ${R1.release}`, "provision --gate"]);
    // Postgres came up before the migration; the kernel was held until its reopen row.
    expect(w.k.writes.indexOf("create deployments/postgres")).toBeLessThan(w.k.writes.indexOf("create deployments/kernel"));
    expect(await status(w)).toBe(200);
    expect((await call(w, "GET", "/release", undefined, "updater-key")).status).toBe(401);
    // The kernel reaches the updater and launcher on the host, at the board's own origin; its database login is a Secret.
    const kernel = w.k.must("deployments", "kernel").spec.template.spec;
    const env = Object.fromEntries(kernel.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(env).toMatchObject({ AIDENHQ_UPDATER_URL: "http://host:8300", AIDENHQ_BOARD_ORIGIN: "https://example.aidenhq.example.com", AIDENHQ_APP_ORIGIN: "https://{app}.example.aidenhq.example.com", AIDENHQ_RELEASE: R1.release });
    expect(kernel.containers[0].envFrom).toEqual([{ secretRef: { name: "aidenhq-kernel-env" } }]);
    expect(kernel.runtimeClassName).toBe("gvisor");
    expect(kernel.automountServiceAccountToken).toBe(false);
    // The gate's files are its own Secret from the in-memory folder; nothing of them is in the plan's objects or the claim.
    expect(w.k.must("secrets", "gate-files").stringData).toMatchObject({ gate_secret: "gate-secret" });
    expect(JSON.stringify(w.k.must("deployments", "gate"))).not.toContain("gate-secret");
  });

  test("a failed first install replays from the start; an owner's later edit is never seeded again", async () => {
    const w = make();
    w.killAt = "phase started";
    await expect(w.rec.reconcile()).rejects.toBeInstanceOf(Killed);
    const again = w.restart();
    open.push(again);
    expect(await again.rec.reconcile()).toMatchObject({ phase: "good" });
    expect(again.log.filter((l) => l === "settings seed")).toHaveLength(1);
    const third = again.restart();
    open.push(third);
    await third.rec.reconcile();
    expect(third.log.filter((l) => l === "settings seed")).toHaveLength(1);
  });
});

describe("upgrade", () => {
  test("desired ahead: quiesce, verified dump, migrate, held checks, open; the kernel's /update is refused", async () => {
    const w = make();
    await w.rec.reconcile();
    w.log.length = 0;
    const next = w.restart({ desired: R2 });
    open.push(next);
    expect(await next.rec.reconcile()).toMatchObject({ phase: "good", to: { release: R2.release }, from: { release: R1.release }, dumped: true });
    expect(cmds(next)).toEqual(["pod dump", "migrate", "provision --gate", `open --release ${R2.release}`, "provision --gate"]);
    expect(await status(next)).toBe(200);
    const upd = await call(next, "POST", "/update", { nightly: true, review: { manifest_sha256: "9".repeat(64), verdict: "approved" } });
    expect(upd.status).toBe(409);
    expect(await upd.json()).toMatchObject({ why: expect.stringContaining("updated by its platform") });
  });

  for (const step of ["phase stopped", "phase dumped", "phase migrated", "phase started", "phase prepared", "phase reopening", "phase good"]) {
    test(`a host killed at ${step} resumes to the same end`, async () => {
      const w = make();
      await w.rec.reconcile();
      const next = w.restart({ desired: R2 });
      open.push(next);
      next.killAt = step;
      await expect(next.rec.reconcile()).rejects.toBeInstanceOf(Killed);
      expect(await status(next)).toBe(503);
      const after = next.restart();
      open.push(after);
      expect(await after.rec.reconcile()).toMatchObject({ phase: "good", to: { release: R2.release } });
      expect(await status(after)).toBe(200);
    });
  }

  test("an older host meeting a newer state acts on nothing", async () => {
    const w = make();
    await w.rec.reconcile();
    const cm = w.k.must("configmaps", "aidenhq-updater");
    w.k.objects.set("configmaps/aidenhq-updater", { ...cm, data: { ...cm.data, format: String(STORE_FORMAT + 1) } });
    const before = w.k.writes.length;
    await expect(w.restart().rec.reconcile()).rejects.toThrow("a newer host wrote it");
    expect(w.k.writes.length).toBe(before);
  });

  test("a host on another image than the desired release's changes nothing", async () => {
    const w = make();
    await w.rec.reconcile();
    const before = w.k.writes.length;
    // The platform named R2 but the host still runs R1's image.
    const wrong = w.restart({ desired: R2, selfImage: R1.images.aidenhq ?? "" });
    open.push(wrong);
    await expect(wrong.rec.reconcile()).rejects.toThrow("the platform rolls the host to the release's image first");
    expect(w.k.writes.length).toBe(before);
  });

  test("a held kernel that fails its gate rolls back: the dump is restored and the running release starts again", async () => {
    const w = make();
    await w.rec.reconcile();
    const next = w.restart({ desired: R2 });
    open.push(next);
    next.host.prepared = async () => {
      throw new Error("the held kernel failed its gate");
    };
    expect(await next.rec.reconcile()).toMatchObject({ phase: "failed", from: { release: R1.release } });
    expect(next.log).toContain("pod restore");
    expect(next.k.must("deployments", "kernel").spec.template.spec.containers[0].env).toContainEqual({ name: "AIDENHQ_RELEASE", value: R1.release });
    expect(await status(next)).toBe(503);
  });

  test("a desired release older than the running one is refused: /reconcile answers 409", async () => {
    const w = make({ desired: R2 });
    await w.rec.reconcile();
    const back = w.restart({ desired: R1 });
    open.push(back);
    const r = await call(back, "POST", "/reconcile", undefined, "ops");
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ why: expect.stringContaining("a rollback is a restore") });
  });

  test("a module rollout that fails keeps /release non-200", async () => {
    const w = make();
    await w.rec.reconcile();
    w.k.rollout = (d) => d.metadata.name !== "gate";
    await expect(w.host.applyConfig(R1)).rejects.toThrow("gate did not roll out");
    expect(await status(w)).toBe(503);
  });
});

describe("holds", () => {
  test("a pause during the upgrade's reopen survives the upgrade's clear; resume starts everything with the kernel down", async () => {
    const w = make();
    await w.rec.reconcile();
    const next = w.restart({ desired: R2 });
    open.push(next);
    let rev = 0;
    const orig = next.host.open;
    next.host.open = async (r) => {
      rev = await next.store.hold("operator", "Platform paused it");
      return orig(r);
    };
    // The run's own pause happens under its lock at the end.
    await next.rec.reconcile();
    expect(await next.store.holds()).toEqual({ operator: expect.objectContaining({ rev }) });
    expect(next.k.must("deployments", "kernel").spec.replicas).toBe(0);
    expect(next.k.must("deployments", "postgres").spec.replicas).toBe(1);
    expect(await status(next)).toBe(503);
    // Held: a settings push is refused before it changes anything; a stale resume is refused.
    expect((await call(next, "PUT", "/config", { revision: "r1", auto_update: true, timezone: "UTC", exposure: "gateway", foreign_enabled: [] })).status).toBe(409);
    expect((await call(next, "POST", "/resume", { owner: "operator", revision: rev + 7 })).status).toBe(409);
    expect((await call(next, "POST", "/resume", { owner: "operator" })).status).toBe(200);
    expect(next.k.must("deployments", "kernel").spec.replicas).toBe(1);
    expect(await status(next)).toBe(200);
  });

  test("the platform pauses and resumes with the ops key; the record's pause clears once the record does", async () => {
    const w = make();
    await w.rec.reconcile();
    // A box, and a script on its volume.
    for (const part of ["box", "volume"]) await w.k.create("pods", { apiVersion: "v1", kind: "Pod", metadata: { name: `a-${part}`, labels: { "aidenhq.ai/owner": "host", "aidenhq.ai/part": part } } });
    const r = await call(w, "POST", "/hold", { owner: "operator", reason: "kill switch" }, "ops");
    expect(r.status).toBe(200);
    await w.rec.paused();
    expect([await w.k.get("pods", "a-box"), await w.k.get("pods", "a-volume")]).toEqual([null, null]);
    expect(w.k.must("deployments", "kernel").spec.replicas).toBe(0);
    expect((await call(w, "POST", "/resume", { owner: "operator" }, "ops")).status).toBe(200);
    expect(w.k.must("deployments", "kernel").spec.replicas).toBe(1);
    expect((await call(w, "POST", "/hold", { owner: "operator", reason: "x" }, "wrong")).status).toBe(401);
    await recordPaused(w.store, true);
    expect((await w.store.holds()).operator?.reason).toBe("the instance record is paused");
    await recordPaused(w.store, false);
    expect((await w.store.holds()).operator).toBeUndefined();
  });

  test("pause and resume through the API; offboarded refuses every restart", async () => {
    const w = make();
    await w.rec.reconcile();
    const r = await call(w, "POST", "/hold", { owner: "operator", reason: "kill switch" });
    const { revision } = (await r.json()) as { revision: number };
    await w.rec.paused();
    expect(w.k.must("deployments", "kernel").spec.replicas).toBe(0);
    expect((await call(w, "POST", "/hold", { owner: "operator", reason: "again" }).then((x) => x.json())) as unknown).toEqual({ hold: "operator", revision });
    expect((await call(w, "POST", "/offboard")).status).toBe(200);
    await w.rec.paused();
    expect((await call(w, "POST", "/resume", { owner: "operator", revision })).status).toBe(409);
    expect((await call(w, "PUT", "/config", { revision: "r1", auto_update: true, timezone: "UTC", exposure: "gateway", foreign_enabled: [] })).status).toBe(409);
    expect(w.k.must("deployments", "postgres").spec.replicas).toBe(0);
    await w.restart().rec.reconcile();
    expect(w.k.must("deployments", "kernel").spec.replicas).toBe(0);
  });
  test("a module service restart answers once its replacement rolled out, and unknown when it did not in time", async () => {
    const w = make();
    await w.rec.reconcile();
    w.k.objects.set("deployments/notes", { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "notes", labels: { "aidenhq.ai/owner": "host", "aidenhq.ai/part": "release" }, resourceVersion: "1" }, spec: { replicas: 1, template: { metadata: {}, spec: {} } }, status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, availableReplicas: 1 } });
    // The replacement never becomes available (an image that can't be pulled).
    w.k.rollout = (d) => d.spec?.template?.metadata?.annotations?.["aidenhq.ai/restarted"] === undefined;
    const stuck = await call(w, "POST", "/restart", { service: "notes" });
    expect([stuck.status, ((await stuck.json()) as { error: string }).error]).toEqual([409, "unknown"]);
    w.k.rollout = () => true;
    const done = await call(w, "POST", "/restart", { service: "notes" });
    expect([done.status, await done.json()]).toEqual([200, { restarted: "notes" }]);
  });
});

describe("node moves and restarts", () => {
  test("a settled tenant whose host moved node reconciles its recorded release onto the new node", async () => {
    const w = make();
    await w.rec.reconcile();
    // The provisioner's rescue scaled every host-owned Deployment to 0, Postgres included, before the host moved.
    for (const d of ["postgres", "kernel", "gate"]) {
      const o = w.k.objects.get(`deployments/${d}`);
      if (o) w.k.objects.set(`deployments/${d}`, { ...o, spec: { ...o.spec, replicas: 0 } });
    }
    // An upgrade hold the old host left (killed before it cleared it) does not outlive it.
    await w.store.hold("upgrade", "left by a killed host");
    const moved = w.restart({ node: "node-b" });
    open.push(moved);
    await moved.rec.reconcile();
    for (const d of ["postgres", "kernel", "gate"]) {
      const terms = moved.k.must("deployments", d).spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
      expect(terms[0].matchExpressions[0].values).toEqual(["node-b"]);
    }
    expect(moved.log.filter((l) => l.startsWith("migrate"))).toHaveLength(1);
    expect(await moved.store.holds()).toEqual({});
    expect(await status(moved)).toBe(200);
  });

  test("an upgrade interrupted by a node move starts Postgres again before it resumes", async () => {
    const w = make();
    await w.rec.reconcile();
    const next = w.restart({ desired: R2 });
    open.push(next);
    next.killAt = "phase migrated";
    await expect(next.rec.reconcile()).rejects.toBeInstanceOf(Killed);
    for (const d of ["postgres", "kernel", "gate"]) {
      const o = next.k.objects.get(`deployments/${d}`);
      if (o) next.k.objects.set(`deployments/${d}`, { ...o, spec: { ...o.spec, replicas: 0 } });
    }
    const moved = next.restart({ node: "node-b" });
    open.push(moved);
    expect(await moved.rec.reconcile()).toMatchObject({ phase: "good", to: { release: R2.release } });
    expect(await status(moved)).toBe(200);
  });

  test("a settings push never slips in while a reconcile waits its turn", async () => {
    const lock = mutex();
    let release!: () => void;
    const first = lock.serial(() => new Promise<void>((r) => (release = r)));
    void lock.serial(async () => undefined);
    expect(await lock.tryLock()).toBeNull();
    release();
    await first;
  });

  test("the last settings push and its result survive a host restart", async () => {
    const w = make();
    await w.rec.reconcile();
    const r = await call(w, "PUT", "/config", { revision: "r7", auto_update: true, timezone: "UTC", exposure: "gateway", foreign_enabled: [] });
    expect(await r.json()).toEqual({ revision: "r7", state: "applied" });
    const again = w.restart();
    open.push(again);
    expect(await (await call(again, "GET", "/status")).json()).toMatchObject({ config: { revision: "r7", state: "applied" } });
  });
});

// The dump pod's own script, run under sh with psql, pg_dump, pg_restore and pg_dumpall stubbed: the role set it reads moves once
// during the first pg_dump (`moves`), or on every read.
async function dumpScript(moves: "once" | "always") {
  const w = make();
  const bin = mkdtempSync(join(tmpdir(), "kube-dump-bin-"));
  const stub = (name: string, body: string) => (writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`), chmodSync(join(bin, name), 0o755));
  const reads = join(bin, "reads");
  writeFileSync(reads, "");
  stub("psql", moves === "once" ? `echo x >> ${reads}; [ "$(wc -l < ${reads})" -ge 2 ] && echo '["app","new"]' || echo '["app"]'` : `echo x >> ${reads}; echo "[\"app$(wc -l < ${reads} | tr -d ' ')\"]"`);
  stub("pg_isready", "true");
  stub("pg_dump", "echo dump");
  stub("pg_restore", "test -s \"$2\"");
  stub("pg_dumpall", "echo 'CREATE ROLE app;'");
  const dumps = join(w.root, "dumps");
  mkdirSync(dumps, { recursive: true });
  // The fake API reads a pod's phase on every get: the script runs once, at the first.
  let ran: { phase: string } | undefined;
  w.k.podPhase = (pod) => {
    if (ran) return ran;
    const [container] = z.array(z.object({ command: z.tuple([z.literal("sh"), z.literal("-c"), z.string()]) })).parse(pod.spec?.containers);
    const script = (container?.command[2] ?? "").replaceAll("/dumps", dumps);
    const r = Bun.spawnSync(["sh", "-c", script], { stdin: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, PGDATABASE: "aidenhq" } });
    w.k.podLogs.set(pod.metadata.name, r.stderr.toString());
    return (ran = { phase: r.exitCode === 0 ? "Succeeded" : "Failed" });
  };
  return { w, dumps, reads: () => readFileSync(reads, "utf8").split("\n").filter(Boolean).length };
}

describe("the dump", () => {
  test("a role set that moved while pg_dump ran is dumped again, and the roles kept are the settled ones", async () => {
    const d = await dumpScript("once");
    await d.w.host.dump(R1);
    expect(d.reads()).toBe(4);
    expect(readFileSync(join(d.dumps, "pre-upgrade.dump"), "utf8")).toBe("dump\n");
  });

  test("a role set that never settles fails the dump and keeps no partial", async () => {
    const d = await dumpScript("always");
    await expect(d.w.host.dump(R1)).rejects.toThrow("the roles the database names changed while it was dumped");
    expect(d.reads()).toBe(6);
    expect(readdirSync(d.dumps)).toEqual([]);
  });
});
