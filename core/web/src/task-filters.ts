// The Tasks page's filters as one pure function over the cards every view draws. Chips AND together, the values inside one chip OR.
// Values are stable ids: an agent's id ("me" for You, "none" for unassigned), a label's name, a project's id, a priority, a state.
import { isWork, type Board, type Card, type Lane } from "./kernel-tasks";
import { filerOf } from "./own-tasks";
import { SOURCE_NAMES, todayIn } from "./util";

export type FilterKey = "agent" | "state" | "label" | "priority" | "project" | "updated";
export type Updated = "today" | "7d" | "30d";
const UPDATED: readonly Updated[] = ["today", "7d", "30d"];
/** `updated` holds one value; every other chip holds a list. */
export type Filters = { agent?: string[]; state?: string[]; label?: string[]; priority?: string[]; project?: string[]; updated?: Updated };

export const FILTER_KEYS: readonly FilterKey[] = ["agent", "state", "label", "priority", "project", "updated"];
export const FILTER_NAMES: Record<FilterKey, string> = { agent: "Agent", state: "State", label: "Label", priority: "Priority", project: "Project", updated: "Updated" };
export const UPDATED_NAMES: Record<Updated, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
export const LANE_NAMES: Record<Lane, string> = { needs_you: "Needs you", working: "Working", blocked: "Blocked", queued: "Queued", done_today: "Done today" };
export const PRIORITY_NAMES: Record<string, string> = { urgent: "Urgent", high: "High", medium: "Normal", low: "Low", none: "No priority" };

/** A label as a person reads it: a source's own name ("Email") or the label itself. */
export const labelName = (name: string) => (Object.hasOwn(SOURCE_NAMES, name) ? SOURCE_NAMES[name] : undefined) ?? (name === "waiting-on" ? "Waiting on others" : name);

/** The values a chip holds, as a list. */
export const chosen = (f: Filters, k: FilterKey): string[] => (k === "updated" ? (f.updated ? [f.updated] : []) : f[k] ?? []);
/** How many chips are set. */
export const chipCount = (f: Filters) => FILTER_KEYS.filter((k) => chosen(f, k).length > 0).length;

/** `lane`: the state of a card the board holds in a lane (an agent's task); other cards have none. */
const laneOf = (c: Card): Lane | undefined => (isWork(c) ? c.lane : undefined);

/** Whether an activity instant is inside the window; "Today" is the board's calendar day, as the Today column reads it. */
const recent = (u: Updated, at: string, now: number, zone?: string) =>
  u === "today" ? todayIn(zone, new Date(at)) === todayIn(zone, new Date(now)) : Date.parse(at) >= now - (u === "7d" ? 7 : 30) * 864e5;

export function matches(c: Card, f: Filters, assignees: Board["assignees"], now = Date.now(), zone?: string): boolean {
  const any = (vals: string[] | undefined, test: (v: string) => boolean) => !vals?.length || vals.some(test);
  return (
    // An agent's tasks are the ones it holds or filed; "me" is the owner's own, "none" no one's.
    any(f.agent, (a) => (a === "none" ? c.assignee === null : c.assignee === a || filerOf(assignees, c.filedBy)?.key === a)) &&
    any(f.state, (s) => laneOf(c) === s) &&
    any(f.label, (l) => c.labels.some((x) => x.name === l)) &&
    any(f.priority, (p) => c.priority === p) &&
    any(f.project, (p) => (p === "none" ? c.projectId === null : c.projectId === p)) &&
    (!f.updated || recent(f.updated, c.activityAt, now, zone))
  );
}

/** Sets one chip; an empty list or null removes it, so a cleared chip is never a stale `[]`. */
export function withChip(f: Filters, k: FilterKey, vals: string[]): Filters {
  const next: Filters = { ...f };
  delete next[k];
  if (!vals.length) return next;
  if (k !== "updated") return { ...next, [k]: vals };
  const updated = UPDATED.find((u) => u === vals[0]);
  return updated ? { ...next, updated } : next;
}
