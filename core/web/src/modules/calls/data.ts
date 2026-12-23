// What the Calls page reads and writes: the calls module's owner tools, through its page (`POST /api/pages/calls/tools/<tool>`).
import { modulesApi } from "../../kernel-modules";
import { settingsApi } from "../../kernel-settings";
import { uuid } from "../../kernel-chat";

export const CALLS_PAGE = "calls";
/** The meeting service's screen (its manifest's `services.meet.sockets.screen`), relayed by the kernel. */
export const screenUrl = (viewer: string) => `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/sockets/calls/meet/screen?viewer=${encodeURIComponent(viewer)}`;

export interface Current { title: string; url: string; phase: string; since: string | null; by_link: boolean }
export interface Next {
  event_id: string;
  repeats: boolean;
  title: string;
  start: string;
  organizer: string | null;
  coming: boolean;
  /** Somebody else put the assistant on it and the owner has not answered. */
  asks: boolean;
  by_link: boolean;
  /** The call it is in now. */
  now: boolean;
}
export interface Past { id: string; title: string; at: string; outcome: string; recap: string | null }
export interface CallsState {
  name: string;
  address: string | null;
  calendar: boolean | null;
  service: { state: string; signed_in: boolean | null } | null;
  paused: boolean;
  /** It has been in a call with others. */
  used: boolean;
  current: Current | null;
  /** The last call turned it away and is still on: the owner may do Google's check in its browser. */
  check: boolean;
  next: Next[];
  past: Past[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A tool's answer, whether it came plain or inside an MCP result. */
const body = (v: unknown) => (isObj(v) && isObj(v.structuredContent) ? v.structuredContent : v);
const isState = (v: unknown): v is CallsState => isObj(v) && typeof v.name === "string" && Array.isArray(v.next) && Array.isArray(v.past);

export type Action = "calls_join" | "calls_skip" | "calls_leave" | "calls_resume" | "calls_signin" | "calls_signin_done" | "calls_try";

export const callsApi = {
  state: async () => {
    const v = body((await modulesApi.tool(CALLS_PAGE, "calls_state", {})).result);
    if (!isState(v)) throw new Error("the Calls add-on answered nothing this page understands");
    return v;
  },
  /** One press, one request id. */
  act: async (action: Action, args: Record<string, unknown> = {}) => {
    const v = body((await modulesApi.tool(CALLS_PAGE, action, args, uuid())).result);
    return isObj(v) && typeof v.note === "string" ? v.note : "";
  },
  /** The address, typed where the service could not read it. */
  saveAddress: async (address: string) => {
    const row = (await settingsApi.read(CALLS_PAGE)).rows.find((r) => r.subject.kind === "setting" && r.subject.key === "calls_address");
    if (!row) throw new Error("the address can't be saved here");
    await settingsApi.save([{ subject: row.subject, value: address, base: row.rev }]);
  },
};
