import type { AppRow, BuildRow } from "./data";
import type { StatusTone } from "../../ui";

// What the Apps page and the Studio show, from the apps platform's app_list (data.ts): the apps and the build records, in one place.

export const STAGES = ["plan", "design", "build", "live"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_WORD: Record<Stage, string> = { plan: "Plan", design: "Design", build: "Build", live: "Live" };

/** An app goes through all four stages; a hire shows Design and Build only when the Agent Architect used them. */
export function shownStages(kind: "app" | "teammate", b?: BuildRow): readonly Stage[] {
  if (kind === "app" || !b) return STAGES;
  return STAGES.filter((st) => (st === "design" ? b.stage === "design" || !!(b.designs?.length || b.design_task || b.picked) : st === "build" ? b.stage === "build" || !!(b.pr || b.checks) : true));
}

/** "velocity-tracker" → "Velocity tracker", for an app whose registry names no title. */
export const titleOf = (x: { name: string; title?: string }) => x.title || x.name.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** The platform's state in the board's status words, and the one line under it a card shows. */
export function appStatus(a: AppRow): { tone: StatusTone; word: string; line?: string } {
  if (a.state === "deploying")
    return a.deployed_at === undefined ? { tone: "busy", word: "Deploying its first version", line: "It opens once it answers." } : { tone: "busy", word: "Deploying a new version", line: "It opens again once the new version answers." };
  if (a.state === "building") return { tone: "busy", word: "Building a new version", line: "The running version keeps serving while it builds." };
  if (a.state === "update failed") return { tone: "needs", word: "Live · its update didn't go out", line: "The new version wasn't healthy, so the previous one serves again. The App builder is on it." };
  if (a.healthy) return { tone: "ok", word: "Live" };
  if (a.state === "unhealthy") return { tone: "failed", word: "Not running", ...(a.incident ? { line: `${a.incident.detail}. The App builder is on it.` } : {}) };
  if (a.state === "failed") return { tone: "failed", word: "Its last deploy failed", line: "Nothing is serving it. The App builder is on it." };
  // No deploy on this core yet, or its module is not loaded: waiting on the platform, never a failure.
  if (a.state === "pending") return { tone: "idle", word: "Awaiting its first deploy" };
  if (a.state === "unknown") return { tone: "idle", word: "Not ready yet" };
  if (a.state === "not deployed") return { tone: "idle", word: "Not deployed yet" };
  return { tone: "idle", word: "Checking" };
}

/** Why an app has no link yet, in a sentence; nothing once its link opens. */
export function doorWords(a: AppRow): string | undefined {
  if (a.url) return undefined;
  if (a.door?.why) return `Its address didn't open from this server: ${a.door.why}. Some routers block names that point at a private address; the App builder has been told.`;
  if (a.door?.checking) return "Its address is being checked; the link appears here once it opens (within a minute).";
  return undefined;
}

/** The owner's next step on a build, when it has one: comments on a new plan, or the design pick. */
export function needsYou(b: BuildRow): string | null {
  if (b.stage === "design" && b.designs?.length && !b.picked) return "Designs ready for you";
  if (b.stage === "plan" && b.plan_url) return "Plan ready for you";
  return null;
}

/** Where a build stands, in a few words. */
export function buildWords(b: BuildRow): string {
  if (b.stage === "plan") return b.plan_url ? "Plan written · design in progress" : "Writing the plan";
  if (b.stage === "design") return b.designs?.length ? (b.picked ? `Going with “${b.picked}”` : "Pick a design") : "Designing";
  if (b.stage === "build") return b.builder === "claude" ? "Building in Claude Code" : "Being built";
  return "Going live";
}

/** The builds the page shows: one per app (or teammate), unless it is already listed and live (a finished build is its own card). */
export function openBuilds(apps: { name: string }[], builds: BuildRow[]): BuildRow[] {
  return builds.filter((b) => !(b.stage === "live" && apps.some((a) => a.name === b.name)));
}

/** What the bar's text opens: the apps and builds whose name or title holds it, exact names and titles first (none for empty text). */
export function matching(q: string, apps: { name: string; title?: string }[], builds: BuildRow[]): { name: string; title: string }[] {
  const t = q.trim().toLowerCase();
  if (!t) return [];
  const hits = [...builds, ...apps].map((x) => ({ name: x.name, title: titleOf(x) })).filter((x) => x.name.toLowerCase().includes(t) || x.title.toLowerCase().includes(t));
  const exact = (x: { name: string; title: string }) => (x.name.toLowerCase() === t || x.title.toLowerCase() === t ? 0 : 1);
  const seen = new Set<string>();
  return hits.sort((x, y) => exact(x) - exact(y)).filter((x) => !seen.has(x.name) && (seen.add(x.name), true));
}

export type Lately = { key: string; name: string; title: string; text: string; at: number; needs: boolean };

/** Builds moving on and healthy deploys, newest first. */
export function lately(apps: AppRow[], builds: BuildRow[], max = 6): Lately[] {
  const fromBuilds = builds.map((b) => {
    const needs = !!needsYou(b);
    const text = needs ? (b.stage === "design" ? "designs are ready for you" : "plan is ready for your comments") : { plan: "plan is being written", design: "is being designed", build: "is being built", live: "is live" }[b.stage];
    return { key: `b:${b.name}`, name: b.name, title: b.title, text, at: b.updated_at, needs };
  });
  const fromDeploys = apps.flatMap((a) => {
    const healthy = (a.deploys ?? []).filter((d) => d.status === "healthy");
    return healthy.map((d, i) => ({ key: `d:${a.name}:${d.at}`, name: a.name, title: titleOf(a), text: i === healthy.length - 1 ? "is live" : "new version live", at: d.at, needs: false }));
  });
  return [...fromBuilds, ...fromDeploys].sort((x, y) => y.at - x.at).slice(0, max);
}
