// The two typed write kinds, as the kernel calls them (executor@1, spec §3, §6): `server-manager.patch` and `server-manager.reboot`. `plan` reads the host and proposes the exact set; `execute` re-derives it and
// refuses when the record's hash no longer matches (§11.1). One connection per machine, closed in a finally; no key on a command line or in a record.
// A reboot on an "ask me first" machine raises to Tier 2 in `plan` (the owner decides, not the reviewer), bound to a pending id over boot ID, kernel and package set; `execute` re-derives it and refuses a mismatch.
// A write a run cannot finish is reported to the owner's agent as a task (§13), never retried blind.
import { readMachines, type Machine } from "./config.ts";
import { runPatch, revalidate, StalePatch, type PatchArgs, type PatchOutcome } from "./execute.ts";
import { ConsentStore, inWindow, pendingId, readRebootState, rebootAndProve, RebootLocked } from "./reboot.ts";
import { withConnection, type Keys, type SshMachine, type Transport } from "./ssh.ts";
import type { Executor, ExecuteRequest, PlanRequest, PlanResult } from "@aidenhq/sdk/executor";
import { detect, downloadEstimate, parseOsRelease, parseSimulatedUpgrade } from "./apt.ts";
import { parseDf, READ } from "./status.ts";
import * as apt from "./apt.ts";

type Dict = Record<string, unknown>;

export interface ExecutorDeps {
  machines: () => string;
  keys: () => Keys;
  transport: () => Transport;
  timeZone: () => string;
  stateDir: string;
  log: (msg: string, f?: Record<string, unknown>) => void;
  wake: (i: { machine: string; title: string; body: string; source: string }) => Promise<void>;
  file: (kind: "server-manager.patch" | "server-manager.reboot", args: Record<string, unknown>, task?: string) => Promise<{ id: string; tier: number; state: string }>;
  taskFor: (machine: string) => Promise<string>;
}

const target = (m: Machine): SshMachine => ({ name: m.name, address: m.address, port: m.port, user: m.user, key: m.key, expected_fingerprint: m.expected_fingerprint });

function machineOf(list: string, name: unknown): Machine {
  const m = readMachines(list).machines.find((x) => x.name === name);
  if (!m) throw new Error(`no machine called ${String(name)} is saved and enabled`);
  // A machine switched off after its record was filed is not touched by a queued write: off means off.
  if (!m.enabled) throw Object.assign(new Error(`${m.name} is switched off: its queued write is dropped, not run`), { code: "machine_off" });
  return m;
}

function patchCard(rec: PatchArgs): Record<string, string> {
  const n = rec.packages.length;
  return {
    target: rec.machine,
    count: String(n),
    sentence: `Installs ${n} ${rec.mode === "security" ? "security update" : "update"}${n === 1 ? "" : "s"} on ${rec.machine}, revalidated and re-derived over SSH at execution.`,
    changes: n ? rec.packages.slice(0, 12).join(", ") + (n > 12 ? `, and ${n - 12} more` : "") : "nothing: the last read found no upgrade left",
    reads: `Re-reads the upgradable set first and refuses if its hash is not ${rec.hash.slice(0, 12)}…; simulates the exact list; checks disk on / and /boot, dpkg's state, held packages, and never a release upgrade.`,
    details: `Kind server-manager.patch. Mode ${rec.mode}. Machine ${rec.machine}, pinned host key ${rec.fingerprint}. Reboot policy: ${rec.reboot_policy}. Package-set hash ${rec.hash}. The packages that actually change are in the outcome.`,
  };
}
type Planned = { name: string; version: string };

async function planPatch(d: ExecutorDeps, m: Machine, mode: "security" | "full", rebootPolicy: "auto" | "ask"): Promise<{ rec: PatchArgs; list: Planned[]; reboot_needed: boolean }> {
  return withConnection(d.transport(), target(m), d.keys(), async (c, pin) => {
    const os = await c.exec([...READ.osRelease]);
    const fam = detect(parseOsRelease(os.stdout));
    if ("unsupported" in fam) throw Object.assign(new Error(`${m.name}: ${fam.unsupported}`), { code: "unsupported" });
    const sim = await c.exec([...apt.SIMULATE_UPGRADE]);
    const names = [...new Set(parseSimulatedUpgrade(sim.stdout).map((p) => p.name))].sort();
    const policy = names.length ? await c.exec(["apt-cache", "policy", ...names]) : { code: 0, stdout: "", stderr: "" };
    const holds = await c.probe([...READ.holds]);
    const dfRoot = await c.probe([...READ.diskRoot]);
    const dfBoot = await c.probe([...READ.diskBoot]);
    const boot = (await c.exec([...READ.bootId])).stdout.trim();
    const reboot = await c.probe(["test", "-f", "/var/run/reboot-required"]);
    const secStatus = await c.probe([...READ.securityStatus]);
    const fresh = revalidate({ os: os.stdout, policy: policy.stdout, simulated: sim.stdout, holds: holds.code === 0 ? holds.stdout : "", bootId: boot, rebootRequired: reboot.code === 0, freeRootGb: parseDf(dfRoot.stdout).root_free_gb, freeBootGb: parseDf(dfBoot.stdout).boot_free_gb, unattendedUpgrades: false, securityStatus: secStatus.code === 0 ? secStatus.stdout : undefined }, mode);
    if ("unsupported" in fresh) throw Object.assign(new Error(`${m.name}: ${fresh.unsupported}`), { code: "unsupported" });
    const list = fresh.list;
    // §11.3's guard runs at plan time too, so the card already says the disk is short. The estimate is the list's own from `--print-uris` (`-s` prints no `Need to get` line and judged every host against the 1 GB floor with `0`);
    // an estimate the host did not print is a refusal. It takes no lock, which keeps it inside the kernel's 30 s plan deadline: `flock` would queue the plan behind a running patch's install for up to 600 s.
    if (list.length) {
      const est = await c.exec(apt.estimateCommand(list.map(apt.word)));
      const downloaded = downloadEstimate(est.stdout);
      if (downloaded == null) throw Object.assign(new Error(`${m.name}: apt printed no download estimate for this plan, so the space the run needs is unknown`), { code: "disk_unknown" });
      const disk = apt.diskVerdict(fresh.readout.disk, downloaded);
      if (!disk.ok) throw Object.assign(new Error(`${m.name}: ${disk.reason}`), { code: "low_disk" });
    }
    const rec: PatchArgs = { machine: m.name, mode, reboot_policy: rebootPolicy, fingerprint: pin.fingerprint, packages: list.map(apt.word), hash: fresh.hash };
    return { rec, list, reboot_needed: fresh.readout.reboot_needed };
  });
}

export function createExecutor(d: ExecutorDeps): Executor {
  const consent = new ConsentStore(d.stateDir);
  // When a run's `apt-get update` moves the set, this side files the replacement record (§11.1): the kernel's re-plan ran before the refresh. It is held until it answers so the outcome can name it, one per machine and mode
  // so a moving index can't chain, and never *awaited* from the run: the replacement's execute queues behind the run that filed it, so waiting would deadlock.
  const filing = new Map<string, Promise<{ ok: true; id: string } | { ok: false; why: string }>>();
  // One write per machine at a time in this process: a patch and a reboot on one host must not overlap (dpkg lock, boot ID race). A second write waits, then re-derives everything.
  const queues = new Map<string, Promise<unknown>>();
  const oneAtATime = <T>(machine: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(machine) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // The queue's tail never rejects, so one failed write doesn't poison the next; the entry is dropped once drained, so a long-lived service doesn't keep a promise per machine.
    const tail: Promise<unknown> = next.then(() => undefined, () => undefined);
    queues.set(machine, tail);
    void tail.then(() => { if (queues.get(machine) === tail) queues.delete(machine); });
    return next;
  };
  const log = d.log;

  return {
    async plan(req: PlanRequest): Promise<PlanResult> {
      const a = (req.args ?? {}) as Dict;
      if (req.requester?.kind !== "module" || req.requester.module !== "server-manager") throw Object.assign(new Error("only the server-manager service files these kinds"), { code: "filed_by" });
      if (req.kind === "server-manager.patch") {
        const m = machineOf(d.machines(), a.machine);
        const mode = a.mode === "full" ? "full" : a.mode === "security" ? "security" : undefined;
        if (!mode) throw new Error("mode is security or full");
        const { rec } = await planPatch(d, m, mode, m.reboot_policy);
        return { args: rec, targets: { machine: { name: m.name, fingerprint: rec.fingerprint } }, card: patchCard(rec) };
      }
      if (req.kind === "server-manager.reboot") {
        const m = machineOf(d.machines(), a.machine);
        // §6: consent is bound to what the host needs now, and the id is what an approval authorises.
        const st = await withConnection(d.transport(), target(m), d.keys(), (c, pin) => readRebootState(c).then((s) => ({ s, pin })));
        const id = pendingId(st.s);
        // Consent is *not* written here (§6): only the kernel's decision that a record runs (`execute`, below) is a consent the scheduler may act on; an unanswered or rejected card leaves none.
        const args = { machine: m.name, fingerprint: st.pin.fingerprint, pending_id: id, quiet_window: { start: m.quiet_start, end: m.quiet_end }, reboot_policy: m.reboot_policy };
        const card = {
          target: m.name,
          sentence: `Reboots ${m.name} inside its quiet window ${m.quiet_start}–${m.quiet_end}.`,
          changes: `Restarts ${m.name}. A reboot is done only when its boot ID changes, checked within 900 s.`,
          details: `Kind server-manager.reboot. Machine ${m.name}, pinned host key ${st.pin.fingerprint}. Pending reboot ${id.slice(0, 12)}… over boot ID ${st.s.boot_id.slice(0, 8)}…, running kernel ${st.s.kernel}${st.s.kernel_awaiting ? `, awaiting boot ${st.s.kernel_awaiting}` : ""}. ${st.s.reboot_pkgs.length ? `Packages that asked: ${st.s.reboot_pkgs.slice(0, 8).map((p) => `${p.name}=${p.version}`).join(", ")}.` : ""}`,
        };
        // "Ask me first": the owner decides, never the AI reviewer (§6). A window not yet open still raises (execute rechecks it at reboot, §11.12); a decision already on record for this pending id and pin is that approval, so the refile resumes it.
        const live = consent.decided(m.name, id, st.pin.fingerprint);
        return m.reboot_policy === "ask" && !live
          ? { args, targets: { machine: { name: m.name, pending_id: id } }, card, raise: { tier: 2, reason: `${m.name} is set to ask before it reboots: the owner decides this one`, rule: "reboot-consent" } }
          : { args, targets: { machine: { name: m.name, pending_id: id } }, card };
      }
      throw new Error(`not a server-manager kind: ${req.kind}`);
    },

    async execute(rec: ExecuteRequest): Promise<{ ok: boolean; text: string }> {
      const a = rec.args as Dict;
      if (rec.kind === "server-manager.patch") {
        const m = machineOf(d.machines(), a.machine);
        const args = a as unknown as PatchArgs;
        // A record is for one reboot policy: a machine switched to "ask me first" since is not one it may reboot on its own, and one switched to "auto" is not one an approval can still be riding.
        if (args.reboot_policy !== m.reboot_policy) return { ok: false, text: `${m.name}: its reboot policy changed since this record was filed, so nothing was installed. File a new record.` };
        try {
          // One run per machine across both kinds (§12): taken before the connection, so a second write waits and re-derives against the state the first left.
          const out = await oneAtATime(m.name, () => withConnection(d.transport(), target(m), d.keys(), async (c, pin) => {
            // §10: a pin that changed since the record was filed is a different identity; an older approval never patches the host behind a new key (a re-pin is what allows a new record).
            if (pin.fingerprint !== args.fingerprint) {
              await d.wake({ machine: m.name, title: `Server Manager: ${m.name} presented a different host key`, body: `${m.name}: this patch's record named ${args.fingerprint}, and the host presented ${pin.fingerprint}. Nothing ran.`, source: `server-manager:host-key:${m.name}` }).catch(() => undefined);
              return { ok: false, machine: m.name, mode: args.mode, fingerprint: pin.fingerprint, hash: args.hash, installed: [], held: [], before: [], after: [], stopped: [], restarted: [], boot_id_before: "", boot_id_after: "", reboot_needed: false, unattended_upgrades: false, disk: { root_free_gb: null, boot_free_gb: null }, needed_gb: 1, refused: "host-key-changed", detail: `the host key changed since this record was filed (filed ${args.fingerprint}, presented ${pin.fingerprint}): nothing ran. Only the owner's re-pin gets past it.` };
            }
            return runPatch(c, m, args);
          }));
          if (out.ok) {
            const text = patchText(out);
            // §6, §11.11: a reboot the run needed files its own record now (Tier 0 inside the window on an "auto" machine, the owner's Tier 2 card on "ask me first"), from the boot ID this run left, so its pending id is derived against a patched, unrebooted host.
            if (out.reboot_needed) {
              const task = await d.taskFor(m.name).catch(() => "");
              await d.file("server-manager.reboot", { machine: m.name }, task || undefined)
                .catch((e: Error) => log("the reboot record did not file", { machine: m.name, err: e.message.slice(0, 200) }));
            }
            if (out.stopped.length) {
              await d.wake({ machine: m.name, title: `Server Manager: a service stopped on ${m.name}`, body: `${m.name}'s patch left a service stopped, and it was not restarted: ${out.stopped.join(", ")}. Read the record and report; a service restart is not this module's to do.`, source: `server-manager:service-stopped:${m.name}:${out.hash.slice(0, 12)}` }).catch((e: Error) => log("wake failed", { err: e.message.slice(0, 200) }));
            }
            return { ok: true, text };
          }
          // A refused run (simulation mismatch, release jump, low disk, broken dpkg) is a failure the agent reports with the numbers, never a silent skip. A changed host key already woke it above.
          if (out.refused !== "host-key-changed") await d.wake({ machine: m.name, title: `Server Manager: a patch run stopped on ${m.name}`, body: `${m.name}: ${out.detail ?? "the run stopped"}`, source: `server-manager:patch-failed:${m.name}:${(out.refused ?? "failed")}:${args.hash.slice(0, 12)}` }).catch((e: Error) => log("wake failed", { err: e.message.slice(0, 200) }));
          return { ok: false, text: patchText(out) };
        } catch (e) {
          if (e instanceof StalePatch) {
            // §11.1: stop and file a new record for what the last read showed. The kernel's re-plan reads the index as it was; only this run's `apt-get update` sees the new version, so the replacement is filed from here on the machine's holder task.
            const key = `${m.name}:${args.mode}`;
            let filed = filing.get(key);
            if (!filed) {
              // The filing runs off this run's guard (a kernel round trip, not a host command): started here, awaited below with a bound, so the outcome names the record if the kernel answers quickly and still finishes if not.
              filed = (async () => {
                try {
                  const task = await d.taskFor(m.name).catch(() => "");
                  const r = await d.file("server-manager.patch", { machine: m.name, mode: args.mode }, task || undefined);
                  log("a stale patch was refiled", { machine: m.name, mode: args.mode, id: r.id, tier: r.tier });
                  return { ok: true as const, id: r.id };
                } catch (err) {
                  const why = String((err as Error).message ?? err).slice(0, 200);
                  log("a stale patch could not be refiled", { machine: m.name, mode: args.mode, err: why });
                  // The wake lives here: a filing slower than the outcome's 5 s bound fails after the outcome was written, and the owner must still be told no replacement exists.
                  await d.wake({ machine: m.name, title: `Server Manager: a stale patch could not be refiled on ${m.name}`, body: `${m.name}: the ${args.mode} patch found the set had moved and stopped before installing; its replacement record could not be filed (${why}). The next scheduled run follows the set.`, source: `server-manager:refile-failed:${m.name}:${args.mode}:${e.actual.slice(0, 12)}` }).catch(() => undefined);
                  return { ok: false as const, why };
                }
              })();
              filing.set(key, filed);
              // A filed one is remembered five minutes so a moving index can't chain records; a failed one is dropped at once so the next stale run retries.
              void filed.then((r) => {
                if (!r.ok) { if (filing.get(key) === filed) filing.delete(key); return; }
                setTimeout(() => { if (filing.get(key) === filed) filing.delete(key); }, 5 * 60_000).unref?.();
              });
            }
            const done = await Promise.race([filed, new Promise<undefined>((ok) => setTimeout(() => ok(undefined), 5_000))]);
            if (done && done.ok) return { ok: false, text: `${e.message} (hash ${e.actual.slice(0, 12)}…). Filed again as ${done.id} for the set this read showed.` };
            if (done && !done.ok) {
              return { ok: false, text: `${e.message} (hash ${e.actual.slice(0, 12)}…): nothing was installed, and the replacement record could not be filed, so the agent was woken to file it.` };
            }
            // The kernel has not answered yet: the record is on its way, and the outcome says so rather than claiming an id it has not.
            return { ok: false, text: `${e.message} (hash ${e.actual.slice(0, 12)}…): nothing was installed, and a replacement record is being filed for the set this read showed.` };
          }
          throw e;
        }
      }
      if (rec.kind === "server-manager.reboot") {
        const m = machineOf(d.machines(), a.machine);
        const args = a as unknown as { machine: string; fingerprint: string; pending_id: string; quiet_window: { start: string; end: string }; reboot_policy: "auto" | "ask" };
        if (args.reboot_policy !== m.reboot_policy) return { ok: false, text: `${m.name}: its reboot policy changed since this record was filed (${args.reboot_policy} → ${m.reboot_policy}), so nothing was rebooted. File a new record.` };
        // §6: the kernel's decision authorises this reboot, so consent is written here once the record is decided and claimed, not by `plan`. On an "ask me first" machine only a Tier 2 record is that decision; a lower tier may resume one already on record for this pending id and pin (the window refile), never make one.
        const live = consent.decided(m.name, args.pending_id, args.fingerprint);
        if (m.reboot_policy === "ask" && rec.tier !== 2 && !live) {
          return { ok: false, text: `${m.name}: this machine asks before it reboots, and no owner decision for this reboot is on record, so nothing was rebooted.` };
        }
        consent.decide(m.name, args.pending_id, args.fingerprint, new Date(), live);
        // §10: a changed host key refuses the run first. Both kinds share the machine's queue (§12), so a reboot never starts while a patch on the host is installing.
        return oneAtATime(m.name, () => withConnection(d.transport(), target(m), d.keys(), async (c, pin) => {
          if (args.fingerprint !== pin.fingerprint) {
            await d.wake({ machine: m.name, title: `Server Manager: ${m.name} presented a different host key`, body: `${m.name}: this reboot's record named ${args.fingerprint}, and the host presented ${pin.fingerprint}. Nothing ran.`, source: `server-manager:host-key:${m.name}` }).catch(() => undefined);
            return { ok: false, text: `${m.name}: the host key changed since the record was filed (filed ${args.fingerprint}, presented ${pin.fingerprint}): nothing ran. Only the owner's re-pin gets past it.` };
          }
          // §11.12: state is read first and the clock sampled after, so consent, window and reboot are judged by a time taken once the reads are done. The final read takes the dpkg lock non-blocking: an active package writer is a refusal.
          let st: Awaited<ReturnType<typeof readRebootState>>;
          try {
            st = await readRebootState(c, { lock: true });
          } catch (e) {
            if (!(e instanceof RebootLocked)) throw e;
            await d.wake({ machine: m.name, title: `Server Manager: a reboot waited on the package manager on ${m.name}`, body: `${m.name}: ${e.message}; nothing was rebooted.`, source: `server-manager:reboot-locked:${m.name}:${args.pending_id.slice(0, 12)}` }).catch(() => undefined);
            return { ok: false, text: `${m.name}: ${e.message}: nothing was rebooted.` };
          }
          const now = new Date();
          const id = pendingId(st);
          if (id !== args.pending_id) {
            await d.wake({ machine: m.name, title: `Server Manager: a reboot approval no longer matches on ${m.name}`, body: `${m.name}: this approval was for another reboot (what the host needs now hashes to ${id.slice(0, 12)}…, the record to ${args.pending_id.slice(0, 12)}…), so nothing was rebooted.`, source: `server-manager:consent-mismatch:${m.name}:${args.pending_id.slice(0, 12)}` }).catch(() => undefined);
            return { ok: false, text: `${m.name}: this approval was for another reboot (what the host needs now hashes to ${id.slice(0, 12)}…, the record to ${args.pending_id.slice(0, 12)}…): nothing was rebooted.` };
          }
          // §6: consent expires 12 h after the decision (not the plan); recheck before the reboot, for the machine the decision was for.
          const granted = consent.check(m.name, args.pending_id, now, args.fingerprint);
          if (!granted.ok) {
            await d.wake({ machine: m.name, title: `Server Manager: a reboot consent was dropped on ${m.name}`, body: `${m.name}: ${granted.reason}`, source: `server-manager:consent-expired:${m.name}:${args.pending_id.slice(0, 12)}` }).catch(() => undefined);
            return { ok: false, text: `${m.name}: ${granted.reason}` };
          }
          // §11.12: the window is rechecked just before the reboot. Outside it the approval is neither spent nor failed: it stays live (12 h at most) and the scheduler files a fresh record when the window opens (§6).
          if (!inWindow(args.quiet_window.start, args.quiet_window.end, now, d.timeZone())) {
            // Not `markFiled` (the scheduler's "already filed for this pending id" guard): marking here would stop the very refile this deferral is for. The decision alone bounds it. `rearm` clears the
            // once-per-window mark, else `rebootDue` would refuse every later window and the approved reboot would never be filed.
            consent.rearm(m.name, args.pending_id);
            return { ok: false, text: `${m.name}: outside its quiet window ${args.quiet_window.start}–${args.quiet_window.end} (${d.timeZone()}): the reboot is deferred to the next window, and nothing on the host was touched.` };
          }
          const r = await rebootAndProve(c, { before: st.boot_id, window: args.quiet_window, timeZone: d.timeZone(), at: now });
          if (!r.ok) {
            const locked = /held the dpkg lock/.test(r.reason);
            await d.wake({ machine: m.name, title: locked ? `Server Manager: a reboot waited on the package manager on ${m.name}` : `Server Manager: a reboot was not proven on ${m.name}`, body: `${m.name}: ${r.reason}`, source: locked ? `server-manager:reboot-locked:${m.name}:${args.pending_id.slice(0, 12)}` : `server-manager:reboot-failed:${m.name}:${args.pending_id.slice(0, 12)}` }).catch(() => undefined);
            return { ok: false, text: `${m.name}: ${r.reason}` };
          }
          consent.drop(m.name);
          return { ok: true, text: `${m.name} rebooted inside its quiet window ${args.quiet_window.start}–${args.quiet_window.end}: the boot ID changed from ${st.boot_id.slice(0, 8)}… to ${r.boot_id_after.slice(0, 8)}…, which is the proof.` };
        }));
      }
      return { ok: false, text: `not a server-manager kind: ${rec.kind}` };
    },
  };
}

function patchText(o: PatchOutcome): string {
  const lines = [`${o.machine}: ${o.detail ?? "the patch run stopped"}`];
  lines.push(`Pinned host key ${o.fingerprint}. Mode ${o.mode}; package-set hash ${o.hash.slice(0, 12)}…`);
  if (o.stopped.length) lines.push(`STOPPED, not restarted: ${o.stopped.join(", ")}`);
  if (o.restarted.length) lines.push(`Restarted by a maintainer script: ${o.restarted.join(", ")}`);
  if (o.held.length) lines.push(`Held, not upgraded: ${o.held.join(", ")}`);
  if (o.ok) lines.push(`Reboot needed: ${o.reboot_needed ? "yes" : "no"}${o.reboot_needed ? " (a reboot record follows)" : ""}. Boot ID ${o.boot_id_before.slice(0, 8)}… → ${o.boot_id_after.slice(0, 8)}….`);
  return lines.join("\n");
}
