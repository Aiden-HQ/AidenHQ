import type { RefreshRefusal } from "./telemetry.ts";

/** How the renewal of a saved sign-in ended: renewed, refused with the vendor's code, or no usable answer. */
export type RefreshResult = { ok: true } | { refused: RefreshRefusal } | "no_answer";
type RefreshSink = (connection: string, r: RefreshResult) => void;
let sink: RefreshSink | undefined;
/** Product telemetry's count of sign-in renewals (lifecycle/telemetry-health.ts); one sink at a time. */
export function onRefresh(s: RefreshSink | undefined): void {
  sink = s;
}
/** Every renewal the kernel asks a vendor for ends here (modhost/credentials.ts, the ChatGPT login's own). */
export const reportRefresh: RefreshSink = (connection, r) => sink?.(connection, r);
