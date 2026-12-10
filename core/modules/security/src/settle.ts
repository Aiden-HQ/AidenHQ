// How one scan pass settles findings: the decisions of the legacy scanner's `scanBatch`, as a pure function. It names
// what to write and why; `record.ts` writes it in one transaction. Nothing here reads a clock or a database.
import type { Finding, ScanResult } from "./result.ts";

/** A row the module already holds for the grype tool: present, or settled out of scope (a fresh clean scan can revive it). */
export type Known = { target: string; package: string; version: string; vuln_id: string; present: boolean; outOfScope: boolean };

export type Retire = { target: string; replacement: string | null; reason: string; carried: string[] };
export type Plan = {
  /** Targets scanned clean: their findings are present, and every other known row of the target is resolved gone. */
  sync: { target: string; findings: Finding[]; fresh: boolean }[];
  retire: Retire[];
  /** A target the pass could not verify: its findings stay present, with the reason in the pass record. */
  unverified: { target: string; why: string }[];
  skipped: { target: string; why: string }[];
  stale: string | null;
  /** Set when a fresh batch listed targets and scanned none: the pass is recorded failed, though its retirements stand. */
  failure: string | null;
};

export const STALE_MS = 3 * 86_400_000;
export const ABSENT = "absent from this pass's SBOM inventory: findings unverified";
const NO_REPLACEMENT = "retired: no container runs this image and no configured image names it";
const APP_NO_LONGER_ENABLED = "retired: app is no longer enabled";

/** Retired image targets and the live target that replaced them (cross-repository renames only; a tag renamed in one repository needs no entry). */
export const RETIRED_TARGETS: Readonly<Record<string, string>> = {
  "image:aidenhq/channel-slack-slack:local": "image:aidenhq/slack-live:local",
  "image:aidenhq/codehost-github-codehost-github:local": "image:aidenhq/github-github:local",
  "image:aidenhq/github-codehost-github:local": "image:aidenhq/github-github:local",
  "image:aidenhq/github-mcp:local": "image:aidenhq/github-github:local",
  "image:aidenhq/computer-engineer:793c5d759a52": "image:aidenhq/computer-engineer:4e7b73eb627d",
  "image:aidenhq/computer-agent-base:e22cc951334c": "image:aidenhq/computer-agent-base:cb94c7b36572",
  "image:app-roadmap-keeper-app": "image:app-roadmap-keeper/app",
  "image:sha256:1beb013da1202abe6cf6e05c8083c28b9dfbc6018db2013b2f5e8f480467c843": "image:aidenhq/github-github:local",
  "image:sha256:c0639aab7ed2094796afcfc54dbc44112078e713391a75bd4df0c4be19d2cdee": "image:aidenhq/github-github:local",
};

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

export function settle(result: ScanResult, known: Known[], nowMs: number): Plan {
  const plan: Plan = { sync: [], retire: [], unverified: [], skipped: [], stale: null, failure: null };
  const fresh = result.finishedAt !== null && nowMs - Date.parse(result.finishedAt) < STALE_MS;
  if (!fresh) plan.stale = result.finishedAt ? `the inventory is from ${result.finishedAt}: is the SBOM step running?` : "no inventory yet";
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
    const presentTargets = [...new Set(known.filter((k) => k.present).map((k) => k.target))].sort();
    const failedImage = result.targets.some((t) => t.target.startsWith("image:") && !t.outOfScope && !clean.has(t.target));
    for (const target of presentTargets) {
      if (listed.has(target)) continue;
      const mapped = RETIRED_TARGETS[target];
      const repo = imageRepository(target);
      const scoped = target.startsWith("image:")
        ? result.targets.find((t) => t.outOfScope && (t.target === mapped || (imageRepository(t.target) !== null && imageRepository(t.target) === repo)))?.outOfScope
        : undefined;
      const unverified = () => plan.unverified.push({ target, why: ABSENT });
      // A mapped rename this batch lists but did not scan clean is no replacement yet: retiring against it would close findings nothing verified.
      if (mapped && !clean.has(mapped) && !scoped && (result.targets.some((t) => t.target === mapped) || !target.startsWith("image:"))) {
        unverified();
        continue;
      }
      let replacement: string | null = mapped && clean.has(mapped) ? mapped : null;
      // Every image retirement needs a batch that proved it listed every image: a short one cannot be trusted to have listed the replacement.
      if (target.startsWith("image:") && !result.imagesComplete) {
        unverified();
        continue;
      }
      if (!replacement && target.startsWith("image:")) {
        // An image the batch attempted but did not scan clean may be this one under another name: keep the row until a pass inventories every image it listed.
        if (failedImage) {
          unverified();
          continue;
        }
        if (scoped) {
          plan.retire.push({ target, replacement: null, reason: scoped, carried: [] });
          continue;
        }
        const same = repo ? [...clean.keys()].filter((c) => c.startsWith("image:") && imageRepository(c) === repo) : [];
        if (same.length === 1) replacement = same[0] ?? null;
      }
      if (target.startsWith("image:") || replacement) {
        plan.retire.push({ target, replacement, reason: NO_REPLACEMENT, carried: replacement ? (clean.get(replacement) ?? []).map(keyOf) : [] });
      } else if (target.startsWith("app:")) {
        plan.retire.push({ target, replacement: null, reason: APP_NO_LONGER_ENABLED, carried: [] });
      } else {
        // host and repo:* stay present and unverified: a pass may simply not have scanned them.
        unverified();
      }
    }
  }
  if (fresh && clean.size === 0 && plan.skipped.length > 0) plan.failure = `failed: no target scanned (${plan.skipped.length} targets: ${[...new Set(plan.skipped.map((s) => causeOf(s.why)))].slice(0, 5).join(", ")})`;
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
