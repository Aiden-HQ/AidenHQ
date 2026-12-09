// The Connections door's calls on the kernel's Board API (core/src/board/connections.ts). A connection's name is its id.
import { kernel, path, type C, type In, type Of } from "./kernel";

export type Connections = Of<typeof C.Connections>;
export type ConnectionTile = Of<typeof C.ConnectionTile>;
export type ConnectStarted = Of<typeof C.ConnectStarted>;
export type PairStarted = Extract<ConnectStarted, { pair: unknown }>;
export type PairStep = Of<typeof C.PairStep>;
export type PairState = Of<typeof C.PairState>;
export type ConnectionTested = Of<typeof C.ConnectionTested>;
export type SetupFlows = Of<typeof C.ConnectionSetupFlows>;
export type SourceRow = Of<typeof C.SourceRow>;

export const connectionsApi = {
  list: () => kernel.get<Connections>("/api/connections"),
  /** The warehouse sources' scopes and how each stands. */
  sources: () => kernel.get<Of<typeof C.SourceRows>>("/api/connections/sources"),
  /** Restarts a scope behind its cursor, walks a gap, or clears a refused authorisation. */
  resync: (source: string, account: string, scope: string) => kernel.post<Of<typeof C.Ok>>(path`/api/sources/${source}/${account}/${scope}/resync`),
  banner: () => kernel.get<Of<typeof C.ReconnectBanner>>("/api/connections/banner"),
  /** `account` reconnects one account of a connection; `returnTo` is the board page the vendor's tab comes back to. */
  connect: (id: string, o: { account?: string; returnTo?: string; groups?: string[]; paste?: boolean } = {}) => kernel.post<ConnectStarted>(path`/api/connections/${id}/connect`, { returnTo: "/#/connections", ...o } satisfies In<typeof C.ConnectInput>),
  /** An adapter's pairing: `phone` links by a code typed in the vendor's app instead of a QR code. The answer is a `pair` step. */
  pairStart: (id: string, phone?: string) => kernel.post<PairStarted>(path`/api/connections/${id}/connect`, (phone ? { phone } : {}) satisfies In<typeof C.ConnectInput>),
  pairState: (id: string) => kernel.get<PairState>(path`/api/connections/${id}/pair`),
  /** The password or login code goes to this route and nowhere else. */
  pairSubmit: (id: string, value: string) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/${id}/pair/submit`, { value } satisfies In<typeof C.PairSubmit>),
  pairCancel: (id: string) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/${id}/pair/cancel`),
  /** `revoked` says whether the vendor revoked the grant too; disconnecting succeeds either way, so the page says only "Disconnected." */
  /** Makes one saved account the main one: calls naming no account (Calendar, meeting notes, writes) use it. */
  primary: (id: string, account: string) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/${id}/primary`, { account } satisfies In<typeof C.PrimaryInput>),
  disconnect: (id: string, account?: string) => kernel.post<Of<typeof C.Disconnected>>(path`/api/connections/${id}/disconnect`, (account ? { account } : {}) satisfies In<typeof C.DisconnectInput>),
  /** `account`: the one a device sign-in was started for, so its dialog reads its own attempt. */
  test: (id: string, code?: string, account?: string) => kernel.post<ConnectionTested>(path`/api/connections/${id}/test`, { ...(code ? { code } : {}), ...(account ? { account } : {}) } satisfies In<typeof C.ConnectionTestInput>),
  /** The paste-back of a sign-in that ended on a loopback page this browser can't open: the whole address it ended on (the kernel's `POST /c/:connection/auth/finish`). */
  finish: (id: string, url: string) => kernel.post<{ ok: true; account?: string }>(path`/c/${id}/auth/finish`, { url }),
  /** Choosing an organisation saves the `organisation` setting, which swaps the shared sign-in clients; `null` returns to your own apps. */
  organisation: (id: string | null) => kernel.post<Of<typeof C.OrganisationApplied>>("/api/connections/organisation", { id } satisfies In<typeof C.OrganisationChoice>),
  ingest: (id: string, on: boolean) => kernel.post(path`/api/connections/${id}/ingest`, { on } satisfies In<typeof C.IngestInput>),
  /** The owner's own pairing on an attesting connection: a code (and the link that sends it) to use from their own account, and whether it has landed. */
  ownerPairMint: (id: string) => kernel.post<Of<typeof C.PairCode>>(path`/api/connections/${id}/owner-pairing`),
  ownerPaired: (id: string) => kernel.get<Of<typeof C.OwnerPaired>>(path`/api/connections/${id}/owner-pairing`),
  /** Set a suggestion line aside for good (its `key`). */
  dismiss: (id: string, key: string) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/${id}/dismiss`, { key } satisfies In<typeof C.ConnectionDismiss>),
  /** Skip a module's setup (or take the skip back). */
  skipSetup: (module: string, skipped = true) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/setup/${module}/skip`, { skipped } satisfies In<typeof C.SetupSkip>),
  flows: (module: string) => kernel.get<SetupFlows>(path`/api/connections/setup/${module}`),
  /** `request` is this press's own id: an action sent again with it runs once. */
  step: (module: string, flow: string, step: string, input: Record<string, unknown> = {}, request?: string) => kernel.post<Of<typeof C.ConnectionSetupDone>>(path`/api/connections/setup/${module}`, { flow, step, input, ...(request ? { request } : {}) } satisfies In<typeof C.ConnectionSetupStep>),
};
