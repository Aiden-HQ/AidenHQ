// The task a delegation asked to be filed under when the control plane placed it elsewhere. Paperclip limits agent-created trees to parent -> child: a grandchild is placed beside its requester (or at top level if not authorized), the create response says so (`parentAdjusted`), and later reads carry only the placed `parentId`. AidenHQ routes the delegator, parent notices and sibling grouping by the asking task, so the paperclip-events plugin records it in the new task's description when the two differ. Reads fall back to `parentId`.
// The marker goes FIRST in the description: Paperclip cuts list descriptions to 1200 characters (`ISSUE_LIST_DESCRIPTION_MAX_CHARS`, `descriptionTruncated`); a row still truncated without a marker is read whole (`requesterOfListed`).
// The marker is in the `aidenhq:` namespace, which the plugin's sanitiser and the task tools quote out of agent text, so only the plugin's own write can produce one.
// Canonical copy: byte-identical copies (scripts/sync-shared.ts) live in the task tools, dispatch and the grading service.
const MARK = /<!--\s*aidenhq:requested-parent:([A-Za-z0-9_-]{1,100})\s*-->/;
const MARK_G = new RegExp(MARK.source, "g");

export const requestedParentMarker = (id: string) => `<!-- aidenhq:requested-parent:${id} -->`;

/** The requester a task's description records, without the `parentId` fallback: undefined on a task that carries none. */
export function recordedRequesterOf(t: { description?: unknown } | undefined): string | undefined {
  return MARK.exec(String(t?.description ?? ""))?.[1] || undefined;
}

/** `text` with the requester marker `original` carried first: an edit replaces the text the marker sits in, and its routing must outlive that. A marker in `text` is stripped, so only `original`'s counts. */
export function withRequester(original: unknown, text: string): string {
  const had = recordedRequesterOf({ description: original });
  const body = String(text).replace(MARK_G, "").trim();
  return had ? `${requestedParentMarker(had)}\n\n${body}` : body;
}

/** The task a delegation was asked to be filed under: the recorded requester, else the task's `parentId`; never the task itself. */
export function requestedParentOf(t: { id?: unknown; parentId?: string | null; description?: unknown } | undefined): string | undefined {
  const asked = recordedRequesterOf(t);
  const parent = asked || (typeof t?.parentId === "string" && t.parentId ? t.parentId : undefined);
  return parent && parent !== t?.id ? parent : undefined;
}

/** The requester of a task read from a list, where Paperclip cuts descriptions to 1200 chars: a truncated row without a visible marker is read whole via `full` (a single-task read is never cut). A cut row is only a preview, so if `full` can't read the task this throws: falling back to `parentId` would route to the placed parent instead of the requester (wrong delegator, dropped notice, or a live child left out of its grading batch). */
export async function requesterOfListed(
  t: { id?: unknown; parentId?: string | null; description?: unknown; descriptionTruncated?: unknown } | undefined,
  full: (id: string) => Promise<{ description?: unknown } | undefined>,
): Promise<string | undefined> {
  if (t?.descriptionTruncated === true && typeof t.id === "string" && !recordedRequesterOf(t)) {
    const whole = await full(t.id);
    if (whole) return requestedParentOf({ ...t, description: whole.description });
  }
  return requestedParentOf(t);
}
