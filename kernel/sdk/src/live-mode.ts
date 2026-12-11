// What a run may do to a live app it looks at (an app's `live_mode` is the most a pass may do), the one rule the UI review's
// browser guard and the gate's test listener both enforce. Node built-ins only.
//   read:       GET and HEAD only, no socket.
//   test-write: the test account may change its own data, except DELETE and paths that name a destructive word (best effort:
//               the guarantee is the owner's choice of test-write for a test account). A feedback or intake path may carry
//               `send`, and only `send`: the canary submits an app's feedback form, whose route may name its verb.
//   any:        everything (a local throwaway build).
export type LiveMode = "read" | "test-write" | "any";
export const LIVE_MODES: LiveMode[] = ["read", "test-write", "any"];

export const DESTRUCTIVE_PATH = /(delete|destroy|remove|purge|archive|cancel|refund|pay|checkout|billing|invite|send|transfer|publish|deploy)/i;
const FEEDBACK_PATH = /feedback|intake/i;

/** Whether a session in `mode` may make this request (`path`: the URL's path; `upgrade`: it opens a WebSocket). */
export function allowedIn(mode: LiveMode, method: string, path: string, upgrade = false): boolean {
  if (mode === "any") return true;
  const m = method.toUpperCase();
  // Reads (pages, assets) always pass: the list is about writes, and `/assets/payload.js` is not a payment.
  if (!upgrade && (m === "GET" || m === "HEAD")) return true;
  if (mode !== "test-write") return false;
  if (!upgrade && m === "OPTIONS") return true;
  if (m === "DELETE") return false;
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { return false; }
  const hits = (decoded.match(new RegExp(DESTRUCTIVE_PATH.source, "gi")) ?? []).map((w) => w.toLowerCase());
  return hits.every((w) => w === "send") && (!hits.length || FEEDBACK_PATH.test(decoded));
}
