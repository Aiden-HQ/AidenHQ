// The build record: one row per app (or new teammate) being built or changed, the Studio's single source of stages (docs/superpowers/specs/2026-12-04-apps-studio-design.md).
// Agents and the owner's Claude write it with app_build_update (a merge); app_list and the board read it.
import { z } from "zod";

export const STAGES = ["plan", "design", "build", "live"] as const;
/** A finished build stays listed this long after its last update. */
export const LIVE_KEPT_MS = 7 * 24 * 3600_000;

export type BuildKind = "app" | "teammate";

export interface BuildRow {
  kind: BuildKind; name: string; title: string; does?: string; task: string; builder: "fleet" | "claude"; stage: (typeof STAGES)[number];
  plan_url?: string; designs?: { name: string; does: string; image: string }[]; design_task?: string; picked?: string; pr?: string;
  checks?: { code: boolean; review: boolean; setup: boolean; live: boolean }; updated_at: number;
}

const link = z.string().max(500).regex(/^https?:\/\//, "a link starts with http:// or https://");
export const BuildUpdate = z.object({
  kind: z.enum(["app", "teammate"]).optional().describe("app (the default) or teammate: a new agent the Agent Architect designs, whose plan is its design review document and whose live stage is the agent existing"),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe("the app's name (kebab, starts with a letter, up to 31 characters) or the teammate's agent key, the same on every update"),
  title: z.string().min(1).max(80).optional().describe("what people see, e.g. Velocity tracker (required on the first update)"),
  does: z.string().max(200).optional().describe("one line on what it does"),
  task: z.string().min(1).max(64).optional().describe("the App builder's request task identifier, e.g. WOR-123 (required on the first update)"),
  builder: z.enum(["fleet", "claude"]).optional().describe("who builds: the fleet's App builder, or the owner's Claude (required on the first update)"),
  stage: z.enum(STAGES).optional().describe("plan, design, build or live (a new build starts at plan)"),
  plan_url: link.optional().describe("the published plan (Primer)"),
  designs: z.array(z.object({ name: z.string().min(1).max(60), does: z.string().max(200), image: z.string().max(500) })).max(6).optional().describe("the designer's options, each with a task attachment image the board can serve; replaces the list"),
  design_task: z.string().max(64).optional().describe("the UI designer's task, where the owner's pick is posted"),
  picked: z.string().max(60).optional().describe("the chosen design's name"),
  pr: link.optional().describe("the build's pull request"),
  checks: z.object({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).partial().optional().describe("which checklist rows are done; merged into the earlier ones"),
}).strict();
export type BuildUpdate = z.infer<typeof BuildUpdate>;

/** The record after a merge-update; refuses a second builder on one name and a pick that is not one of the designs. */
export function mergeBuild(prev: BuildRow | undefined, raw: unknown, now = Date.now()): BuildRow {
  const u = BuildUpdate.parse(raw);
  u.kind ??= "app";
  if (u.kind === "app" && !/^[a-z][a-z0-9-]{1,30}$/.test(u.name)) throw new Error(`${u.name} is not an app name: kebab, starts with a letter, 2 to 31 characters`);
  // A finished build is history, and one untouched for a week is abandoned: a request under another task starts a new record,
  // while the same task resumes its own (a design review can wait longer than a week).
  if (prev && now - prev.updated_at > LIVE_KEPT_MS && (prev.stage === "live" || (u.task && u.task !== prev.task))) prev = undefined;
  if (prev?.stage === "live" && u.task && u.task !== prev.task) prev = undefined;
  if (prev && prev.stage !== "live" && u.task && u.task !== prev.task) throw new Error(`${u.name} is already being built under ${prev.task}: one active build per app`);
  if (prev?.builder && u.builder && u.builder !== prev.builder) throw new Error(`${u.name} is already being built by ${prev.builder === "claude" ? "the owner's Claude" : "the fleet"}: one builder per app`);
  const next = { ...prev, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)), ...(u.checks || prev?.checks ? { checks: { code: false, review: false, setup: false, live: false, ...prev?.checks, ...u.checks } } : {}), updated_at: now } as Partial<BuildRow> & { name: string };
  for (const k of ["title", "task", "builder"] as const) if (!next[k]) throw new Error(`${k} is required on the first update of ${u.name}`);
  next.stage ??= "plan";
  next.kind = u.kind;
  if (next.picked && !next.designs?.some((d) => d.name === next.picked)) throw new Error(`picked ${next.picked} is not one of the designs`);
  return next as BuildRow;
}
