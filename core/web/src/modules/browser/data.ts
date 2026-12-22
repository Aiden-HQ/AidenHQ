// What the Browser page reads and writes: the browser module's owner tools, through its page
// (`POST /api/pages/browser/tools/<tool>`).
import { modulesApi } from "../../kernel-modules";
import { uuid } from "../../kernel-chat";

export const BROWSER_PAGE = "browser";
/** The service's socket (its manifest's `services.browser.sockets.screen`), relayed by the kernel. */
export const screenUrl = (viewer: string) => `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/sockets/browser/browser/screen?viewer=${encodeURIComponent(viewer)}`;

export interface BrowserState {
  generation: number;
  holder: "free" | "agent" | "owner";
  taskId?: string;
  handoffId?: string;
  reason?: { kind: string; text: string };
  /** Until when the browser is kept for what the owner was asked. */
  expiresAt?: string;
  browser: "starting" | "up" | "down";
  profile: "new" | "ok" | "damaged" | "held";
  controllerId?: string;
  taking?: boolean;
  uncertain?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A tool's answer, whether it came plain or inside an MCP result. */
const body = (v: unknown) => (isObj(v) && isObj(v.structuredContent) ? v.structuredContent : v);
const isState = (v: unknown): v is BrowserState => isObj(v) && typeof v.generation === "number" && typeof v.holder === "string" && typeof v.browser === "string";

export function readState(result: unknown): BrowserState {
  const v = body(result);
  if (!isState(v)) throw new Error("the browser answered nothing this page understands");
  return v;
}

let viewer: string | undefined;

/**
 * Random, and the same for as long as the tab lives (a reload too): it is how the module knows which tab has control.
 * Stored only between a page unloading and the next one reading it, so a duplicated tab, which copies the storage, gets its own.
 * A tab the system threw away is a new viewer: it takes control again.
 */
export function viewerId(): string {
  if (viewer) return viewer;
  const KEY = "aidenhq.browser-viewer";
  const store = (run: () => void) => {
    try {
      run();
    // ignore: no storage: a reload is then a new viewer, which takes control again
    } catch {}
  };
  let held: string | null = null;
  store(() => (held = sessionStorage.getItem(KEY)));
  const id: string = (viewer = held ?? uuid());
  const keep = () => store(() => sessionStorage.setItem(KEY, id));
  const drop = () => store(() => sessionStorage.removeItem(KEY));
  drop();
  addEventListener("pagehide", keep);
  // Restored from the back-forward cache: the same page again, so nothing stays for a duplicate to copy.
  addEventListener("pageshow", drop);
  return id;
}

export type Action = "browser_take" | "browser_done" | "browser_skip" | "browser_reset";

export const browserApi = {
  state: (viewer: string) => modulesApi.tool(BROWSER_PAGE, "browser_state", { viewer }).then((r) => readState(r.result)),
  /** One press, one request id. `applied` false (a stale tab, a second press) comes with why and the state as it is now. */
  act: async (action: Action, args: Record<string, unknown>) => {
    const v = body((await modulesApi.tool(BROWSER_PAGE, action, args, uuid())).result);
    if (!isObj(v)) throw new Error("the browser answered nothing this page understands");
    return { applied: v.applied === true, why: typeof v.why === "string" ? v.why : "", state: readState(v.state) };
  },
};
