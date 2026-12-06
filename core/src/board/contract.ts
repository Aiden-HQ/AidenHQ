// The Board's one typed contract: a Zod schema per route input and output, plus the row types the web renders. The web
// imports this file only, type-only (dependency-cruiser `web-contract-only`). Names follow the web's own types, so the
// port keeps component props. Ids are strings on the wire.
import { z } from "zod";

export { RefusalBody } from "./route.ts";

// --- Session and sign-in (Task 6) ---

export const Login = z.enum(["password", "oidc"]);
export const SignInOptions = z.object({ login: Login, issuer: z.string().nullable() });
const Credentials = z.object({ email: z.string().max(320), password: z.string().max(1024) });
// The second step: the authenticator's code, or one of the owner's single-use backup codes.
export const SignInInput = z.union([Credentials.extend({ totp: z.string().regex(/^\d{6}$/) }), Credentials.extend({ backupCode: z.string().min(1).max(64) })]);
export const SessionView = z.object({ user: z.string(), name: z.string(), role: z.enum(["owner", "member"]), ready: z.boolean(), login: Login });
export const SessionRow = z.object({ id: z.string(), created: z.string(), seen: z.string(), expires: z.string(), agent: z.string().nullable() });
export const Sessions = z.object({ sessions: z.array(SessionRow) });
export const McpClient = z.object({ id: z.string(), client: z.string(), name: z.string(), lastUsed: z.string().nullable() });
export const McpClients = z.object({ clients: z.array(McpClient) });
export const BackupCodesInput = z.object({ password: z.string().max(1024) });
export const BackupCodes = z.object({ codes: z.array(z.string()) });
export const DeviceDecision = z.object({ digest: z.string(), decision: z.enum(["approve", "reject"]), reason: z.string().max(2000).optional() });
export const Decided = z.object({ id: z.string(), state: z.enum(["approved", "rejected"]) });
export const ConsentInput = z.object({ accept: z.boolean(), oauth_query: z.string() });


// --- Task search (Task 5) ---

export const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean() });

export const Ok = z.object({ ok: z.literal(true) });

// --- Modules and the Library (Task 7) ---

export const SettingsSaved = z.object({ revision: z.string(), rev: z.record(z.string(), z.number()) });
export type SettingsSaved = z.infer<typeof SettingsSaved>;
const ModuleName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const ModuleSource = z.union([
  z.object({ marketplace: z.string(), sha: z.string() }),
  z.object({ repo: z.string(), path: z.string(), sha: z.string(), digest: z.string() }),
]);
/** One module as Agents › Modules shows it: on/off is the `module` setting (`rev` is its base), `running` whether the host loaded it now. */
export const ModuleRow = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  tier: z.enum(["official", "local", "third-party"]),
  on: z.boolean(),
  running: z.boolean(),
  why: z.string().nullable(),
  source: ModuleSource.nullable(),
  rev: z.number(),
});
export type ModuleRow = z.infer<typeof ModuleRow>;
/** A module a marketplace lists at its pin that isn't installed (the Library). */
const LibraryListing = z.object({ name: z.string(), marketplace: z.string(), title: z.string(), description: z.string(), sha: z.string() });
export const ModulesList = z.object({ modules: z.array(ModuleRow), library: z.array(LibraryListing), problems: z.array(z.string()) });
export type ModulesList = z.infer<typeof ModulesList>;
/** `base`: the `module` setting's revision the web showed; absent, the current one. */
export const ModuleToggle = z.object({ on: z.boolean(), base: z.number().int().min(0).optional() });
export const LibraryInstall = z.object({ marketplace: ModuleName, name: ModuleName });

// --- Connections (Task 9) ---

const ConnState = z.enum(["connected", "not_connected", "needs_reconnect", "problem", "needs_setup", "disabled"]);
const ConnectionAction = z.object({ kind: z.enum(["connect", "reconnect", "setup", "link"]), label: z.string(), href: z.string().optional() });
/** What a connection means for the owner, derived once on the server (`connectionView`). */
export const ConnectionStateView = z.object({ state: ConnState, label: z.string(), why: z.string().optional(), action: ConnectionAction.optional(), since: z.string().optional() });
export type ConnectionStateView = z.infer<typeof ConnectionStateView>;
const ConnLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional() });
const ConnAccount = z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), state: z.enum(["ok", "expired", "unknown"]), primary: z.boolean().optional() });
export const ConnectionTile = z.object({
  name: z.string(),
  module: z.string(),
  title: z.string(),
  kind: z.enum(["connection", "service"]),
  view: ConnectionStateView,
  account: z.string().nullable(),
  lines: z.array(ConnLine).nullable(),
  accounts: z.array(ConnAccount).nullable(),
  connectedAt: z.string().nullable(),
  lastOkAt: z.string().nullable(),
  signin: z.object({ id: z.string(), mode: z.enum(["redirect", "device", "qr", "none"]), offer: z.boolean() }).nullable(),
  setup: z.object({ flow: z.string(), done: z.boolean() }).nullable(),
  /** The "Ingest everything" toggle (phase 4 reads it). */
  bulkIngest: z.boolean(),
});
export type ConnectionTile = z.infer<typeof ConnectionTile>;
const ProviderTile = z.object({ id: z.enum(["openrouter", "chatgpt", "claude"]), label: z.string(), terms: z.string(), connection: z.string(), view: ConnectionStateView, account: z.string().nullable() });
export const Connections = z.object({
  tiles: z.array(ConnectionTile),
  /** Connections the owner added themself. */
  added: z.array(ConnectionTile),
  organisations: z.array(z.object({ id: z.string(), name: z.string() })),
  model: z.object({ active: z.string(), providers: z.array(ProviderTile) }),
});
export const ConnectInput = z.object({ account: z.string().max(200).optional(), returnTo: z.string().max(500).default("/") });
export const ConnectStarted = z.union([
  z.object({ url: z.string(), paste: z.literal("code").optional() }),
  z.object({ device: z.object({ code: z.string(), verifyUrl: z.string(), expiresAt: z.number().optional() }) }),
  z.object({ qr: z.string() }),
]);
/** `code`: what the vendor showed after sign-in (Claude's paste-back). */
export const ConnectionTestInput = z.object({ code: z.string().max(4096).optional() });
export const ConnectionTested = z.object({ state: z.enum(["pending", "connected", "checked"]), status: z.string().optional(), account: z.string().optional(), problem: z.string().nullable().optional() });
export const ConnectionSetupFlows = z.object({
  module: z.string(),
  flows: z.array(z.object({ id: z.string(), label: z.string(), steps: z.array(z.object({ id: z.string(), kind: z.enum(["paste", "choose", "action", "wait"]), secret: z.string().optional(), values: z.array(z.string()).optional() })) })),
});
export const ConnectionSetupStep = z.object({ flow: z.string().max(80), step: z.string().max(80), input: z.record(z.string(), z.unknown()).default({}) });
export const ConnectionSetupDone = z.object({ result: z.unknown() });
export const SecretSave = z.object({ module: z.string().max(80), secret: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/), value: z.string().min(1).max(65536) });
export const ReconnectBanner = z.object({ rows: z.array(z.object({ connection: z.string(), name: z.string() })) });
export const IngestInput = z.object({ on: z.boolean() });
export const SigninRoutes = z.object({
  routes: z.array(z.object({ id: z.string(), connection: z.string(), label: z.string(), callback_path: z.string(), route: z.object({ via: z.enum(["callback", "loopback", "none"]), origin: z.string().optional(), why: z.string() }) })),
});

