// The approved self-update that crosses the restart replacing the updater: the record is written before EXIT_RESTART and the
// new binary carries it on, so the kernel's reviewed request is not lost.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { settled, type CoreManifest } from "./decide.ts";
import { writeWhole } from "./durable.ts";
import { Refused, SelfUpdateRequired } from "./manifest.ts";
import type { StateStore } from "./state.ts";

export const PendingSelfUpdate = z.object({
  release: z.string(),
  manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  force: z.boolean(),
  nightly: z.boolean(),
});
export type PendingSelfUpdate = z.infer<typeof PendingSelfUpdate>;

export type PendingSelfUpdateStore = {
  read(): Promise<PendingSelfUpdate | null>;
  write(r: PendingSelfUpdate): Promise<void>;
  clear(): Promise<void>;
};

/** `self-update.json` beside state.json: durable across the process that systemd starts in its place. */
export function pendingSelfUpdateStore(dir: string): PendingSelfUpdateStore {
  const path = join(dir, "self-update.json");
  return {
    async read() {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
        throw e;
      }
      try {
        return PendingSelfUpdate.parse(JSON.parse(text));
      } catch (e) {
        // An unreadable record cannot be trusted, and it would block every start: drop it and let a check offer the release again.
        console.error("updater: the recorded self-update is unreadable, so it is dropped:", e instanceof Error ? e.message : String(e));
        rmSync(path, { force: true });
        return null;
      }
    },
    async write(r) {
      writeWhole(path, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    },
    async clear() {
      rmSync(path, { force: true });
    },
  };
}

type ResumePendingDeps = {
  store: StateStore;
  pending: PendingSelfUpdateStore;
  /** The exact release and reviewed digest, read by the binary that now runs. */
  verify(release: string, sha256: string): Promise<{ manifest: CoreManifest; sha256: string }>;
  upgrade(m: CoreManifest, o: { sha256: string; force: boolean; nightly: boolean }): Promise<unknown>;
  /** Replaces an updater that did not complete its replacement before this start; never returns (it restarts the service). */
  selfUpdate(release: string, updaterSha256: string): Promise<never>;
};

/** Carries an approved self-update across the restart that replaced the updater: the run it became owns state.json, so a
 *  startup after that clears the record, and one before it verifies the reviewed manifest and starts the run. */
export async function resumePending(d: ResumePendingDeps): Promise<void> {
  const p = await d.pending.read();
  if (!p) return;
  const s = await d.store.read();
  // This request already has its run (unfinished: resume carries it; settled: it is the outcome): state owns it now.
  if (s && s.to.release === p.release && s.manifestSha256 === p.manifest_sha256) {
    await d.pending.clear();
    return;
  }
  // Another run is unfinished: its resume settles first, and the next start carries this request on.
  if (s && !settled(s)) return;
  let target: { manifest: CoreManifest; sha256: string };
  try {
    target = await d.verify(p.release, p.manifest_sha256);
  } catch (e) {
    if (e instanceof SelfUpdateRequired) {
      await d.selfUpdate(e.release, e.updater);
      return;
    }
    // The review no longer names this manifest (a cut changed) or the release is no longer acceptable: the check offers it again.
    if (e instanceof Refused) await d.pending.clear();
    throw e;
  }
  if (target.sha256 !== p.manifest_sha256) {
    await d.pending.clear();
    throw new Refused(`${p.release}'s manifest changed since its review: the update stays pending`);
  }
  try {
    await d.upgrade(target.manifest, { sha256: target.sha256, force: p.force, nightly: p.nightly });
    await d.pending.clear();
  } catch (e) {
    // A failed step leaves the record for the next start; a run it recorded owns the request through state.json.
    if (e instanceof Refused) await d.pending.clear();
    throw e;
  }
}
