// The Connections door's calls on the kernel's Board API (core/src/board/connections.ts). A connection's name is its id.
import { api, postOutside, type C, type Of, type Output } from "./kernel";

export type Connections = Of<typeof C.Connections>;
export type ConnectionTile = Of<typeof C.ConnectionTile>;
export type ConnectStarted = Of<typeof C.ConnectStarted>;
export type PairStarted = Extract<ConnectStarted, { pair: unknown }>;
export type PairStep = Of<typeof C.PairStep>;
export type PairState = Output<"GET /api/connections/:id/pair">;
export type ConnectionTested = Output<"POST /api/connections/:id/test">;
export type SetupFlows = Of<typeof C.ConnectionSetupFlows>;
export type SourceRow = Of<typeof C.SourceRow>;
export type SourceCoverage = Of<typeof C.SourceCoverage>;

export const connectionsApi = {
  list: () => api("GET /api/connections"),
  /** The warehouse sources' scopes and how each stands. */
  sources: () => api("GET /api/connections/sources"),
  /** Restarts a scope behind its cursor, walks a gap, or clears a refused authorisation. */
  resync: (source: string, account: string, scope: string) => api("POST /api/sources/:source/:account/:scope/resync", { params: { source, account, scope } }),
  banner: () => api("GET /api/connections/banner"),
  /** `account` reconnects one account of a connection; `returnTo` is the board page the vendor's tab comes back to. An adapter's pairing starts here too (`T` is its `PairStarted` answer): `phone` links by a code typed in the vendor's app instead of a QR code. */
  connect: (id: string, o: { account?: string; returnTo?: string; groups?: string[]; paste?: boolean; phone?: string } = {}) => api("POST /api/connections/:id/connect", { params: { id }, input: { returnTo: "/#/connections", ...o } }),
  /** An adapter's pairing starts as a connect: its QR code, or with `phone` a code typed in the vendor's app. */
  pair: (id: string, o: { phone?: string } = {}): Promise<PairStarted> => connectionsApi.connect(id, o).then((r) => ("pair" in r ? r : Promise.reject(new Error("This connection doesn't pair: reload the page.")))),
  pairState: (id: string) => api("GET /api/connections/:id/pair", { params: { id } }),
  /** The password or login code goes to this route and nowhere else. */
  pairSubmit: (id: string, value: string) => api("POST /api/connections/:id/pair/submit", { params: { id }, input: { value } }),
  pairCancel: (id: string) => api("POST /api/connections/:id/pair/cancel", { params: { id } }),
  /** `revoked` says whether the vendor revoked the grant too; disconnecting succeeds either way, so the page says only "Disconnected." */
  /** Makes one saved account the main one: calls naming no account (Calendar, meeting notes, writes) use it. */
  primary: (id: string, account: string) => api("POST /api/connections/:id/primary", { params: { id }, input: { account } }),
  disconnect: (id: string, account?: string) => api("POST /api/connections/:id/disconnect", { params: { id }, input: (account ? { account } : {}) }),
  /** `account`: the one a device sign-in was started for, so its dialog reads its own attempt. */
  test: (id: string, code?: string, account?: string) => api("POST /api/connections/:id/test", { params: { id }, input: { ...(code ? { code } : {}), ...(account ? { account } : {}) } }),
  /** The paste-back of a sign-in that ended on a loopback page this browser can't open: the whole address it ended on (the kernel's `POST /c/:connection/auth/finish`). */
  finish: (id: string, url: string) => postOutside<{ ok: true; account?: string }>(`/c/${encodeURIComponent(id)}/auth/finish`, { url }),
  /** Choosing an organisation saves the `organisation` setting, which swaps the shared sign-in clients; `null` returns to your own apps. */
  organisation: (id: string | null) => api("POST /api/connections/organisation", { input: { id } }),
  ingest: (id: string, on: boolean) => api("POST /api/connections/:id/ingest", { params: { id }, input: { on } }),
  /** The owner's own pairing on an attesting connection: a code (and the link that sends it) to use from their own account, and whether it has landed. */
  ownerPairMint: (id: string) => api("POST /api/connections/:id/owner-pairing", { params: { id } }),
  ownerPaired: (id: string) => api("GET /api/connections/:id/owner-pairing", { params: { id } }),
  /** Set a suggestion line aside for good (its `key`). */
  dismiss: (id: string, key: string) => api("POST /api/connections/:id/dismiss", { params: { id }, input: { key } }),
  /** Skip a module's setup (or take the skip back). */
  skipSetup: (module: string, skipped = true) => api("POST /api/connections/setup/:module/skip", { params: { module }, input: { skipped } }),
  flows: (module: string) => api("GET /api/connections/setup/:module", { params: { module } }),
  /** `request` is this press's own id: an action sent again with it runs once. */
  step: (module: string, flow: string, step: string, input: Record<string, unknown> = {}, request?: string) => api("POST /api/connections/setup/:module", { params: { module }, input: { flow, step, input, ...(request ? { request } : {}) } }),
};
