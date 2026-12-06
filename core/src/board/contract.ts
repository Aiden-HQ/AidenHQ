// The Board's one typed contract: a Zod schema per route input and output, plus the row types the web renders. The web
// imports this file only, type-only (dependency-cruiser `web-contract-only`). Names follow the web's own types, so the
// port keeps component props. Ids are strings on the wire.
import { z } from "zod";

export { RefusalBody } from "./route.ts";

// --- Session and sign-in (Task 6) ---

export const Login = z.enum(["password", "oidc"]);
export const SignInOptions = z.object({ login: Login, issuer: z.string().nullable() });
export const SignInInput = z.object({ email: z.string().max(320), password: z.string().max(1024), totp: z.string().regex(/^\d{6}$/) });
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
export const SigninStartInput = z.object({ account: z.string().optional(), returnTo: z.string().default("/") });
export const SigninStarted = z.union([z.object({ url: z.string() }), z.object({ device: z.object({ code: z.string(), verifyUrl: z.string() }) }), z.object({ qr: z.string() })]);
export const SigninStatus = z.object({ status: z.string(), problem: z.string().nullable().optional() });

// --- Tasks: fields, search (Task 5) and the board (Task 7) ---

export const Bucket = z.enum(["triage", "today", "tomorrow", "later", "backlog"]);
export const Priority = z.enum(["none", "low", "medium", "high", "urgent"]);
export const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean() });

// --- Home (Task 7) ---

// --- Agents, decisions, costs, flow, trace (Task 7) ---

// --- Settings (Task 7) ---

// --- Modules and the Library (Task 7) ---

// --- Connections (Task 9) ---

// --- Module pages (Task 10) ---

// `request`: the client's id for one press, so a retried write applies once.
export const PageToolInput = z.object({ arguments: z.record(z.string(), z.unknown()).default({}), request: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() });
// `proposal`: the tool's settings change, shown on the bar outside the frame and saved only by the owner's click.
export const PageToolAnswer = z.object({ result: z.unknown(), proposal: z.array(z.unknown()).optional() });
const SecretField = z.object({ name: z.string(), label: z.string(), kind: z.enum(["text", "password", "key", "totp"]), maxLength: z.number().int().positive().optional() });
export const SecretMaps = z.object({
  maps: z.array(z.object({ secret: z.string(), fields: z.array(SecretField), keys: z.array(z.object({ key: z.string(), set: z.boolean(), listed: z.boolean() })) })),
});
// `values` null clears the key; otherwise it is the whole entry (Set and Replace are the same write).
export const SecretMapInput = z.object({
  secret: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  values: z.record(z.string().max(64), z.string().max(65536)).nullable(),
});

export const Ok = z.object({ ok: z.literal(true) });
