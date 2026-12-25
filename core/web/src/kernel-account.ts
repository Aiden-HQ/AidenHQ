// Sign-in, the owner's own sessions and Claude apps, and the consent answer, on the kernel's Board API (auth-routes.ts).
import { api, postOutside, type C, type In, type Of } from "./kernel";

export type SignInOptions = Of<typeof C.SignInOptions>;
export type SessionRow = Of<typeof C.SessionRow>;
export type McpClient = Of<typeof C.McpClient>;
export type SignInBody = In<typeof C.SignInInput>;
export type Person = Of<typeof C.Person>;
type NewPerson = In<typeof C.PersonAdd>;

export const accountApi = {
  /** How this board signs in: its own password and authenticator, or one company identity provider. */
  options: () => api("GET /api/sign-in"),
  signIn: (body: SignInBody) => api("POST /api/sign-in", { input: body }),
  /** A member's first authenticator: the otpauth URI to scan. Answers 401 for a wrong password and for an account that already has one. */
  enroll: (body: In<typeof C.EnrollInput>) => api("POST /api/sign-in/enroll", { input: body }),
  signOut: () => api("POST /api/sign-out"),
  sessions: () => api("GET /api/sessions"),
  revokeSession: (id: string) => api("DELETE /api/sessions/:id", { params: { id } }),
  mcpClients: () => api("GET /api/mcp-clients"),
  revokeMcpClient: (id: string) => api("DELETE /api/mcp-clients/:id", { params: { id } }),
  /** Everyone with an account on this board, the owner first. */
  people: () => api("GET /api/people"),
  /** Adds a member who signs in with this password and an authenticator they enrol; refused under a company sign-in. */
  addPerson: (body: NewPerson) => api("POST /api/people", { input: body }),
  /** Turns a member off (their sessions end) or back on; refused for the owner. */
  /** A link for a member who lost their password: it works once and replaces an older one. */
  resetLink: (id: string) => api("POST /api/people/:id/link", { params: { id } }),
  /** The member's own page, with no session. Answers 422 `invalid_invite` (wrong, used or expired) or `weak_password`. */
  resetPassword: (body: In<typeof C.PasswordReset>) => api("POST /api/password/reset", { input: body }),
  /** A member's lost authenticator: their sessions end and the authenticator goes; they enrol again at the sign-in page. */
  resetAuthenticator: (id: string) => api("POST /api/people/:id/reset", { params: { id } }),
  setDisabled: (id: string, disabled: boolean) => api("POST /api/people/:id", { params: { id }, input: { disabled } }),
  /** A link for one address: they open it, choose their name and password, and enrol an authenticator. */
  invite: (email: string) => api("POST /api/invites", { input: { email } }),
  /** The invited person's page, with no session. Answers 422 `invalid_invite` or `email_taken`, 400 `weak_password`. */
  acceptInvite: (body: In<typeof C.InviteAccept>) => api("POST /api/invites/accept", { input: body }),
  /** The signed-in person's own password, on the current one; the kernel ends their other sessions. A wrong current password answers 422 `wrong_password`. */
  changePassword: (body: In<typeof C.PasswordChange>) => api("POST /api/password", { input: body }),
  /** A new recovery code for the owner, shown once; it opens backups only once confirmed. */
  recoveryCode: () => api("POST /api/recovery-code"),
  /** The code typed back. Answers 422 `wrong_code` when it is not the one shown last. */
  confirmRecoveryCode: (code: string) => api("POST /api/recovery-code/confirm", { input: { code } }),
  /** New single-use backup codes (the old ones stop working); the owner's password confirms it. */
  backupCodes: (password: string) => api("POST /api/backup-codes", { input: { password } }),
  /** The name an MCP client registered under (its own claim), or null; resolved by the kernel from the signed authorize query's client id. */
  clientName: (clientId: string) => api("GET /api/consent-client", { input: { client_id: clientId } }),
  /** The answer to an MCP client's consent page; the kernel returns where to send the browser. */
  consent: (accept: boolean, oauthQuery: string) => postOutside<unknown>("/oauth2/consent", { accept, oauth_query: oauthQuery }),
};
