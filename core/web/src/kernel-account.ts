// Sign-in, the owner's own sessions and Claude apps, and the consent answer, on the kernel's Board API (auth-routes.ts).
import { kernel, path, type C, type In, type Of } from "./kernel";

export type SignInOptions = Of<typeof C.SignInOptions>;
export type SessionRow = Of<typeof C.SessionRow>;
export type McpClient = Of<typeof C.McpClient>;
export type SignInBody = In<typeof C.SignInInput>;

export const accountApi = {
  /** How this board signs in: its own password and authenticator, or one company identity provider. */
  options: () => kernel.get<SignInOptions>("/api/sign-in"),
  signIn: (body: SignInBody) => kernel.post<Of<typeof C.Ok> | { ok: true }>("/api/sign-in", body),
  signOut: () => kernel.post("/api/sign-out"),
  sessions: () => kernel.get<Of<typeof C.Sessions>>("/api/sessions"),
  revokeSession: (id: string) => kernel.del(path`/api/sessions/${id}`),
  mcpClients: () => kernel.get<Of<typeof C.McpClients>>("/api/mcp-clients"),
  revokeMcpClient: (id: string) => kernel.del(path`/api/mcp-clients/${id}`),
  /** New single-use backup codes (the old ones stop working); the owner's password confirms it. */
  backupCodes: (password: string) => kernel.post<Of<typeof C.BackupCodes>>("/api/backup-codes", { password }),
  /** The answer to an MCP client's consent page; the kernel returns where to send the browser. */
  consent: (accept: boolean, oauthQuery: string) => kernel.post<unknown>("/oauth2/consent", { accept, oauth_query: oauthQuery }),
};
