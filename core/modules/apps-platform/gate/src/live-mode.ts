// The live-app write rule: what a session in an app's live mode may do. The apps gate's test door (core/modules/apps-platform/gate)
// and the ui-review guard (core/image/ui-review) both read it (scripts/sync-shared.ts copies it into each build context), so
// neither has a second word list.

/** Words a test-write session never writes to: a best-effort extra on top of DELETE (an app can hide an action in a body). */
export const WRITE_WORDS = ["delete", "destroy", "remove", "purge", "archive", "cancel", "refund", "pay", "checkout", "billing", "invite", "send", "transfer", "publish", "deploy"];
const WRITE_PATH = new RegExp(`(${WRITE_WORDS.join("|")})`, "gi");
/**
 * The canary's exemption (`canary: true`, the gate's test door only): app_page_canary's feedback submission is the one write its
 * test-write session makes, and an app's feedback route may name its verb (`POST /api/feedback/send`). A path naming feedback or
 * intake may carry `send`, and only `send`: any other listed word on it (`/api/feedback/1/delete`) is still refused. A UI review
 * of an app in test-write mode has no such exemption: its sends stay blocked.
 */
const FEEDBACK_PATH = /feedback|intake/i;
type LiveMode = "read" | "test-write";

/** Whether a session in `mode` may make this request (or, `upgrade`, open this WebSocket). Anything unknown reads. */
export function allowedIn(mode: LiveMode, method: string, path: string, upgrade = false, canary = false): boolean {
  if (mode === "test-write") {
    // Reads (pages, assets) always pass: the list is about writes, and `/assets/payload.js` is not a payment.
    if (!upgrade && (method === "GET" || method === "HEAD")) return true;
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return false;
    }
    if (method === "DELETE") return false;
    const hits = (decoded.match(WRITE_PATH) ?? []).map((w) => w.toLowerCase());
    return hits.every((w) => canary && w === "send") && (!hits.length || FEEDBACK_PATH.test(decoded));
  }
  return !upgrade && (method === "GET" || method === "HEAD");
}
