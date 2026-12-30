// The hosted entry: the release the platform names is reconciled by the updater's own engine (runUpgrade, resume, repair), never a
// sequence of its own. Holds: the operator's (an instance pause) and the upgrade's own are independent, each cleared by its owner
// with its revision; while the operator's is set nothing restarts, and a run that ends under it leaves everything stopped.
// Every change runs under one in-process lock (one host replica stands in for flock).
import { type CoreManifest, type UpdaterState, compareCore, runningOf, settled, Refused, repair, resume, runUpgrade, Busy } from "../updater/index.ts";
import type { KubeHost } from "./host.ts";
import type { KubeStore } from "./store.ts";
import { log } from "../kinds/index.ts";

/** One change at a time: `serial` waits its turn, `tryLock` answers null while another holds it. */
export function mutex() {
  let tail: Promise<unknown> = Promise.resolve();
  // Changes queued or running: counted when queued, so tryLock never slips in behind one that has not started yet.
  let busy = 0;
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    busy++;
    const run = async () => {
      try {
        return await fn();
      } finally {
        busy--;
      }
    };
    const p = tail.then(run, run);
    tail = p.then(() => undefined, () => undefined);
    return p;
  };
  return {
    serial,
    async tryLock(): Promise<(() => void) | null> {
      if (busy > 0) return null;
      let free!: () => void;
      const gate = new Promise<void>((r) => (free = r));
      void serial(() => gate);
      return free;
    },
  };
}

export type Desired = { manifest: CoreManifest; sha256: string };

export function hosted(o: { host: KubeHost; store: KubeStore; desired: () => Desired; lock?: ReturnType<typeof mutex> }) {
  const { host, store } = o;
  const lock = o.lock ?? mutex();
  // Why the last reconcile could not reach the desired release (a refused run), for /release.
  let refused: string | null = null;
  let stopped: Promise<void> = Promise.resolve();

  async function pass(): Promise<UpdaterState | null> {
    const { manifest: want, sha256 } = o.desired();
    // Before anything changes: this host runs the desired release's own image (the platform rolls it there first).
    host.checkImage(want);
    let s = await store.read();
    // Offboarded: everything stays stopped, Postgres too, whatever the state says.
    if ((await store.host()).offboarded) {
      await host.pause();
      await host.stopDatabase();
      return s;
    }
    // Recovery reads the database: Postgres as the interrupted run left it, up again first (a node move scaled it to 0).
    if (s && (!settled(s) || s.phase === "failed_hard")) await host.startDatabase();
    if (s && !settled(s)) s = await resume(host, store);
    if (s?.phase === "failed_hard") s = await repair(host, store);
    // An upgrade hold an earlier host process left (killed before it could clear it) stays while its run recovers, then goes:
    // this process is the only one.
    const stale = (await store.holds()).upgrade;
    if (stale) await store.unhold("upgrade", stale.rev);
    const running = s && settled(s) ? runningOf(s) : null;
    // An operator's pause wins: nothing starts or upgrades until resume, which reconciles again.
    if ((await store.holds()).operator) {
      await host.pause();
      return s;
    }
    if (running && compareCore(running.release, want.release) > 0) {
      refused = `${running.release} runs, newer than the desired ${want.release}: a rollback is a restore (docs/hosting/kubernetes.md)`;
      return s;
    }
    if (running?.release === want.release) {
      // Settled here already: the recorded release is applied again on this node (a host that moved node, or a restart),
      // Postgres first (a node move scaled it to 0) since every later step reads the database.
      await host.bootstrap(running);
      await host.up(running);
      await host.ready(180_000);
      // What a pause or a node move stopped of the apps runs again.
      for (const f of await host.resumeApps()) log("error", "host", "an app did not start again:", f);
      refused = null;
      return s;
    }
    const rev = await store.hold("upgrade", `reconciling ${want.release}`);
    try {
      // The running release's Postgres serves until the engine's own switch (a first install starts the desired one).
      await host.bootstrap(running ?? want);
      s = await runUpgrade(host, store, want, { origin: "install", manifestSha256: sha256 });
      refused = null;
    } catch (e) {
      if (!(e instanceof Refused || e instanceof Busy)) throw e;
      refused = e.message;
    } finally {
      await store.unhold("upgrade", rev);
    }
    // A pause that arrived during the run: its hold survived the upgrade's clear, and the run's reopen is stopped again.
    if ((await store.holds()).operator) await host.pause();
    return s;
  }

  return {
    lock,
    reconcile: () => lock.serial(pass),
    held: async () => Object.keys(await store.holds()).length > 0 || (await store.host()).offboarded !== null,
    /** Sets the operator's hold at once (launches and settings pushes are refused from now) and returns its revision; the work stops
     * once nothing else runs (`stopped`), so the kernel that asked gets its answer before it is stopped. */
    async pause(reason: string): Promise<number> {
      const rev = await store.hold("operator", reason);
      stopped = lock.serial(() => host.pause()).then(() => undefined, (e: unknown) => log("error", "host", "stopping for the pause failed", e));
      return rev;
    },
    /** The last pause's or offboarding's stop, done (tests). */
    paused: () => stopped,
    /** Clears the operator's hold (its revision) and starts what the pause stopped: the kernel may be down, so it is the host's to do. */
    async resume(revision: number): Promise<void> {
      await lock.serial(async () => {
        if ((await store.host()).offboarded) throw new Refused("this instance is offboarded: nothing starts again");
        await store.unhold("operator", revision);
        if ((await store.holds()).upgrade) return;
        await pass();
      });
    },
    /** Recorded at once (nothing starts again after this), then every workload is stopped: `done` is that stop, for a caller that
     * outlives it (the kernel, which it stops, does not wait). */
    async offboard(): Promise<{ done: Promise<void> }> {
      await store.setHost((h) => ({ ...h, offboarded: h.offboarded ?? new Date().toISOString() }));
      const done = lock.serial(async () => {
        await host.pause();
        await host.stopDatabase();
      });
      stopped = done.catch((e: unknown) => log("error", "host", "stopping for the offboarding failed", e));
      return { done };
    },
    /** null when the desired release is settled, open and every object reconciled; else why not. */
    async release(): Promise<string | null> {
      const want = o.desired().manifest.release;
      const h = await store.host();
      if (h.offboarded) return "offboarded";
      const holds = await store.holds();
      if (holds.operator) return `paused: ${holds.operator.reason}`;
      if (holds.upgrade) return `upgrading: ${holds.upgrade.reason}`;
      if (refused) return refused;
      const s = await store.read();
      if (!s) return "nothing is installed yet";
      if (!settled(s)) return `the run to ${s.to.release} is at ${s.phase}`;
      if (s.phase !== "good") return `the run to ${s.to.release} ended ${s.phase}: ${s.why ?? "no reason"}`;
      if (s.to.release !== want) return `${s.to.release} runs, ${want} is desired`;
      return host.reconciled(want);
    },
  };
}
export type Hosted = ReturnType<typeof hosted>;
