// Sign-in, the owner's own sessions and Claude apps, and the consent answer, on the kernel's Board API (auth-routes.ts).
import { kernel, path, type C, type In, type Of } from "./kernel";

export type SignInOptions = Of<typeof C.SignInOptions>;
export type SessionRow = Of<typeof C.SessionRow>;
export type McpClient = Of<typeof C.McpClient>;
export type SignInBody = In<typeof C.SignInInput>;
export type Person = Of<typeof C.Person>;
type NewPerson = In<typeof C.PersonAdd>;

export const accountApi = {
  /** How this board signs in: its own password and authenticator, or one company identity provider. */
  options: () => kernel.get<SignInOptions>("/api/sign-in"),
  signIn: (body: SignInBody) => kernel.post<Of<typeof C.Ok> | { ok: true }>("/api/sign-in", body),
  /** A member's first authenticator: the otpauth URI to scan. Answers 401 for a wrong password and for an account that already has one. */
  enroll: (body: In<typeof C.EnrollInput>) => kernel.post<Of<typeof C.Enrolled>>("/api/sign-in/enroll", body),
  signOut: () => kernel.post("/api/sign-out"),
  sessions: () => kernel.get<Of<typeof C.Sessions>>("/api/sessions"),
  revokeSession: (id: string) => kernel.del(path`/api/sessions/${id}`),
  mcpClients: () => kernel.get<Of<typeof C.McpClients>>("/api/mcp-clients"),
  revokeMcpClient: (id: string) => kernel.del(path`/api/mcp-clients/${id}`),
  /** Everyone with an account on this board, the owner first. */
  people: () => kernel.get<Of<typeof C.People>>("/api/people"),
  /** Adds a member who signs in with this password and an authenticator they enrol; refused under a company sign-in. */
  addPerson: (body: NewPerson) => kernel.post<Of<typeof C.PersonAdded>>("/api/people", body),
  /** Turns a member off (their sessions end) or back on; refused for the owner. */
  /** A link for a member who lost their password: it works once and replaces an older one. */
  resetLink: (id: string) => kernel.post<Of<typeof C.Invite>>(path`/api/people/${id}/link`),
  /** The member's own page, with no session. Answers 422 `invalid_invite` (wrong, used or expired) or `weak_password`. */
  resetPassword: (body: In<typeof C.PasswordReset>) => kernel.post<Of<typeof C.Ok>>("/api/password/reset", body),
  /** A member's lost authenticator: their sessions end and the authenticator goes; they enrol again at the sign-in page. */
  resetAuthenticator: (id: string) => kernel.post<Of<typeof C.Ok>>(path`/api/people/${id}/reset`),
  setDisabled: (id: string, disabled: boolean) => kernel.post<Of<typeof C.Ok>>(path`/api/people/${id}`, { disabled } satisfies In<typeof C.PersonChange>),
  /** A link for one address: they open it, choose their name and password, and enrol an authenticator. */
  invite: (email: string) => kernel.post<Of<typeof C.Invite>>("/api/invites", { email } satisfies In<typeof C.InviteCreate>),
  /** The invited person's page, with no session. Answers 422 `invalid_invite` or `email_taken`, 400 `weak_password`. */
  acceptInvite: (body: In<typeof C.InviteAccept>) => kernel.post<Of<typeof C.PersonAdded>>("/api/invites/accept", body),
  /** The signed-in person's own password, on the current one; the kernel ends their other sessions. A wrong current password answers 422 `wrong_password`. */
  changePassword: (body: In<typeof C.PasswordChange>) => kernel.post<Of<typeof C.Ok>>("/api/password", body),
  /** A new recovery code for the owner, shown once; it opens backups only once confirmed. */
  recoveryCode: () => kernel.post<Of<typeof C.RecoveryCode>>("/api/recovery-code"),
  /** The code typed back. Answers 422 `wrong_code` when it is not the one shown last. */
  confirmRecoveryCode: (code: string) => kernel.post<Of<typeof C.Ok>>("/api/recovery-code/confirm", { code } satisfies In<typeof C.RecoveryConfirm>),
  /** New single-use backup codes (the old ones stop working); the owner's password confirms it. */
  backupCodes: (password: string) => kernel.post<Of<typeof C.BackupCodes>>("/api/backup-codes", { password }),
  /** The name an MCP client registered under (its own claim), or null; resolved by the kernel from the signed authorize query's client id. */
  clientName: (clientId: string) => kernel.get<Of<typeof C.ConsentClient>>(`/api/consent-client?client_id=${encodeURIComponent(clientId)}`),
  /** The answer to an MCP client's consent page; the kernel returns where to send the browser. */
  consent: (accept: boolean, oauthQuery: string) => kernel.post<unknown>("/oauth2/consent", { accept, oauth_query: oauthQuery }),
};
