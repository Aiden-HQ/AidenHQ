// How one scan pass settles findings: the decisions, as a pure function. It names
// what to write and why; `record.ts` writes it in one transaction. Nothing here reads a clock or a database.
import type { Finding, ScanResult } from "./result.ts";

type Retire = { target: string; replacement: string | null; reason: string; carried: string[] };
export type Plan = {
  /** Targets scanned clean: their findings are present, and every other known row of the target is resolved gone. */
  sync: { target: string; findings: Finding[]; fresh: boolean }[];
  retire: Retire[];
  /** A target the pass could not verify: its findings stay present, with the reason in the pass record. */
  unverified: { target: string; why: string }[];
  skipped: { target: string; why: string }[];
  stale: string | null;
  /** Set when the anchor check failed, or a fresh batch did not scan the host or any target: the pass is recorded failed, though what it did settle stands. */
  failure: string | null;
};

export const STALE_MS = 3 * 86_400_000;
const ABSENT = "absent from this pass's SBOM inventory: findings unverified";
const NO_REPLACEMENT = "retired: no container runs this image and no configured image names it";
const APP_NO_LONGER_ENABLED = "retired: app is no longer enabled";

export const keyOf = (r: { package: string; version: string; vuln_id: string }): string => `${r.package}|${r.version}|${r.vuln_id}`;

/** The repository an `image:` target names: the reference without its platform suffix, digest and tag. Null for a bare image id. */
export function imageRepository(target: string): string | null {
  const m = /^image:(.+)$/.exec(target);
  if (!m) return null;
  let ref = (m[1] ?? "").replace(/@.*$/, "");
  if (/^sha256:[0-9a-f]+$/.test(ref)) return null;
  const colon = ref.lastIndexOf(":");
  if (colon > ref.lastIndexOf("/")) ref = ref.slice(0, colon);
  return ref || null;
}

/** Where a target's fix goes: an image by its name, as every release gives it a new digest; anything else is itself. The `place` column (migration 0019) follows the same rule. */
export function placeOf(target: string): string {
  const repo = imageRepository(target);
  return repo ? `image:${repo}` : target;
}

export function settle(result: ScanResult, present: readonly string[], nowMs: number): Plan {
  const plan: Plan = { sync: [], retire: [], unverified: [], skipped: [], stale: null, failure: null };
  const fresh = result.finishedAt !== null && nowMs - Date.parse(result.finishedAt) < STALE_MS;
  if (!fresh) plan.stale = result.finishedAt ? `the inventory is from ${result.finishedAt}: is the SBOM step running?` : "no inventory yet";
  const anchorFailure = result.anchorError?.slice(0, 300);
  const anchorPrefix = anchorFailure ? `the anchor scan check failed: ${anchorFailure}` : null;
  const anchorWhy = anchorPrefix ? `${anchorPrefix}; findings unverified` : null;
  const clean = new Map<string, Finding[]>();
  const listed = new Set(result.targets.map((t) => t.target));

  for (const t of result.targets) {
    // A target left out of scope on purpose: its present findings retire with that reason and nothing is scanned.
    if (t.outOfScope) {
      plan.retire.push({ target: t.target, replacement: null, reason: t.outOfScope, carried: [] });
      continue;
    }
    if (t.error || !t.findings) {
      plan.skipped.push({ target: t.target, why: `host could not inventory ${t.target}: ${t.error ?? "no findings"}` });
      continue;
    }
    clean.set(t.target, t.findings);
    // A fresh clean scan is proof for every row it does not report, including one an earlier pass settled out of scope; a stale one settles only present rows.
    plan.sync.push({ target: t.target, findings: t.findings, fresh });
  }

  if (fresh) {
    const presentTargets = [...new Set(present)].sort();
    const failedImage = result.targets.some((t) => t.target.startsWith("image:") && !t.outOfScope && !clean.has(t.target));
    for (const target of presentTargets) {
      if (listed.has(target)) continue;
      const repo = imageRepository(target);
      const unverified = (why = ABSENT) => plan.unverified.push({ target, why });
      if (target.startsWith("image:")) {
        // Every image retirement needs a batch that proved it listed every image: a short one cannot be trusted to have listed the replacement.
        // An image the batch attempted but did not scan clean may be this one under another name: keep the row until a pass inventories every image it listed.
        if (anchorFailure || !result.imagesComplete || failedImage) {
          unverified(anchorWhy ?? ABSENT);
          continue;
        }
        const scoped = result.targets.find((t) => t.outOfScope && imageRepository(t.target) !== null && imageRepository(t.target) === repo)?.outOfScope;
        if (scoped) {
          plan.retire.push({ target, replacement: null, reason: scoped, carried: [] });
          continue;
        }
        const same = repo ? [...clean.keys()].filter((c) => c.startsWith("image:") && imageRepository(c) === repo) : [];
        const replacement = same.length === 1 ? (same[0] ?? null) : null;
        plan.retire.push({ target, replacement, reason: NO_REPLACEMENT, carried: replacement ? (clean.get(replacement) ?? []).map(keyOf) : [] });
      } else if (target.startsWith("app:")) {
        plan.retire.push({ target, replacement: null, reason: APP_NO_LONGER_ENABLED, carried: [] });
      } else {
        // host and repo:* stay present and unverified: a pass may simply not have scanned them.
        unverified(target === "host" && anchorWhy ? anchorWhy : ABSENT);
      }
    }
  }
  const host = plan.skipped.find((s) => s.target === "host");
  if (anchorPrefix) {
    plan.failure = `failed: ${anchorPrefix}; host and image findings are unverified`;
  } else if (fresh && clean.size === 0 && plan.skipped.length > 0) {
    plan.failure = `failed: no target scanned (${plan.skipped.length} targets: ${[...new Set(plan.skipped.map((s) => causeOf(s.why)))].slice(0, 5).join(", ")})`;
  } else if (fresh && host) {
    // Another target's clean scan says nothing of the server's own packages.
    plan.failure = `failed: the host was not scanned (${causeOf(host.why)}); its findings are unverified`;
  }
  return plan;
}

/** The cause a skipped target's reason groups on: its target prefix and grype's per-target facts (attempt, status, size; see
 *  recipe/grype-run.ts) left out, so one cause at many targets counts once. */
const PREFIX = /^(?:host could not inventory|grype on) \S+: (.+)$/s;
function causeOf(why: string): string {
  // settle wraps the recipe's own `grype on <target>:` in its `host could not inventory <target>:`: strip every such prefix.
  let rest = why;
  for (let m = PREFIX.exec(rest); m; m = PREFIX.exec(rest)) rest = m[1] ?? "";
  const parts = rest.split(" · ");
  if (!/^attempt \d+\/2$/.test(parts[0] ?? "") || !/^SBOM /.test(parts[2] ?? "")) return rest;
  // With no stderr after the facts, the exit status is the cause. A tail is trimmed from its front, so its end is what groups.
  const cause = parts.slice(3).filter((p) => !p.startsWith("retry skipped: ")).join(" · ").replace(/^stderr: /, "") || (parts[1] ?? rest);
  return cause.length > 100 ? cause.slice(-100) : cause;
}
