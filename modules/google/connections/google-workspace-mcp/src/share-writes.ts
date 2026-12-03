import { type GoogleClient, GoogleApiError, GoogleAuthError } from "./google.js";

export type ShareRole = "reader" | "commenter" | "writer";
export type ShareType = "user" | "group" | "domain" | "anyone";

/** A share: grant access to a file the app created, or remove a grant. Removal is `op: "remove"` (or role "none" at the tool, which maps here). */
export type ShareOp =
  | { op: "grant"; file: string; type: "user" | "group"; role: ShareRole; emails: string[] }
  | { op: "grant"; file: string; type: "domain"; role: ShareRole; domain: string }
  | { op: "grant"; file: string; type: "anyone"; role: ShareRole }
  | { op: "remove"; file: string; emails?: string[]; domain?: string; type?: ShareType };

/** What the tool receives before `op` and role "none" are settled (write-tools.ts `sheets_share`). */
export interface ShareInput {
  file: string;
  op?: "grant" | "remove";
  role?: ShareRole | "none";
  type?: ShareType;
  emails?: string[];
  domain?: string;
}

const FILES = "https://www.googleapis.com/drive/v3/files";

/** A Drive, Docs or Sheets link's file id (`/d/<id>`), a `?id=` link's, or the id itself. */
export function fileIdFrom(input: string): string {
  return /\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? /[?&#]id=([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();
}

export const fileUrl = (id: string) => `https://drive.google.com/file/d/${id}/view`;

/** The tool's input (already checked by the tool's schema) as an operation: role "none" or op "remove" is a removal, anything else a grant. */
export function shareOpOf(s: ShareInput): ShareOp {
  const { file } = s;
  if (s.op === "remove" || s.role === "none") {
    return { op: "remove", file, ...(s.emails?.length ? { emails: s.emails } : {}), ...(s.domain ? { domain: s.domain } : {}), ...(s.type ? { type: s.type } : {}) };
  }
  const role = s.role as ShareRole;
  if (s.type === "user" || s.type === "group") return { op: "grant", file, type: s.type, role, emails: s.emails! };
  if (s.type === "domain") return { op: "grant", file, type: "domain", role, domain: s.domain! };
  return { op: "grant", file, type: "anyone", role };
}

type Permission = { id: string; role?: string; type?: string; emailAddress?: string; domain?: string };
type Granted = { email?: string; domain?: string; role: string; permission_id: string };

/** Every permission on the file, all pages: a file moved to a shared drive can hold more than 100. */
async function listPermissions(g: GoogleClient, id: string): Promise<Permission[]> {
  const all: Permission[] = [];
  for (let token: string | undefined; ; ) {
    const page = await g.request<{ permissions?: Permission[]; nextPageToken?: string }>("GET", `${FILES}/${encodeURIComponent(id)}/permissions`, {
      fields: "nextPageToken,permissions(id,emailAddress,role,type,domain)",
      supportsAllDrives: true,
      pageToken: token,
    });
    all.push(...(page.permissions ?? []));
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
  }
  return all;
}

/**
 * A share stopped by Google: a 403/404 (Drive raises 403 as a GoogleAuthError) on a file the app didn't create is the
 * drive.file limit in words, not a stack trace. A dead sign-in (401) keeps its type for the reconnect answer. What landed
 * before the failure leads the message (toolFailure keeps 300 characters), so the caller can see and undo it.
 */
function refusal(e: unknown, id: string, done: Granted[] = [], kind: "grant" | "remove" = "grant", target?: string): unknown {
  const isRefusal = (e instanceof GoogleAuthError && !e.expired) || (e instanceof GoogleApiError && (e.status === 403 || e.status === 404));
  const who = done.map((p) => p.email ?? p.domain ?? "anyone").join(", ");
  const named = who.length > 80 ? `${who.slice(0, 77)}… (${done.length} in all)` : who;
  // No answer at all (a timeout) may still have changed access: say so rather than "Nothing was shared".
  const unanswered = target !== undefined && !(e instanceof GoogleApiError) && !(e instanceof GoogleAuthError);
  const partial = done.length
    ? `${kind === "grant" ? `Granted before it stopped (undo with sheets_share remove)` : "Removed before it stopped"}: ${named}. `
    : unanswered ? "" : kind === "grant" ? "Nothing was shared. " : "Nothing was removed. ";
  const said = `${partial}${unanswered ? `The request got no answer from Google, so the change for ${target} may have landed: check the file's permissions before retrying. ` : ""}${(e as Error).message}`;
  // A dead sign-in keeps its type (and its partial detail): the kernel turns it into the owner's reconnect request.
  if (e instanceof GoogleAuthError && e.expired) return new GoogleAuthError(said, true);
  if (!isRefusal) return new Error(said, { cause: e });
  return new Error(
    `${partial}Google refused this ${kind === "grant" ? "share" : "removal"} of ${fileUrl(id)}: the app's drive.file access covers only files it created, so a file the owner already had cannot be ${kind === "grant" ? "shared" : "changed"} (or this account can't manage the file's permissions). (Google said: ${(e as Error).message})`,
    { cause: e },
  );
}

export async function shareFile(g: GoogleClient, o: ShareOp): Promise<Record<string, unknown>> {
  const id = fileIdFrom(o.file);
  if (!id) throw new Error(`no file id in ${o.file}`);
  const out = { id, url: fileUrl(id) };
  if (o.op === "remove") return { ...out, ...(await remove(g, id, o)) };

  const targets: { type: ShareType; emailAddress?: string; domain?: string }[] =
    o.type === "user" || o.type === "group"
      ? o.emails.map((emailAddress) => ({ type: o.type, emailAddress }))
      : o.type === "domain"
        ? [{ type: "domain", domain: o.domain }]
        : [{ type: "anyone" }];
  const granted: Granted[] = [];
  for (const t of targets) {
    // sendNotificationEmail=false: the fleet reports the link itself; a surprise mail from an agent is worse than a quiet share.
    // Drive accepts it only for user and group permissions (it is "not allowed for other requests").
    const quiet = t.type === "user" || t.type === "group" ? { sendNotificationEmail: false } : {};
    try {
      const p = await g.request<Permission>("POST", `${FILES}/${encodeURIComponent(id)}/permissions`, { supportsAllDrives: true, ...quiet }, { role: o.role, ...t });
      granted.push({ ...(t.emailAddress ? { email: t.emailAddress } : {}), ...(t.domain ? { domain: t.domain } : {}), role: p.role ?? o.role, permission_id: p.id });
    } catch (e) {
      throw refusal(e, id, granted, "grant", t.emailAddress ?? t.domain ?? "anyone");
    }
  }
  return { ...out, permissions: granted };
}

async function remove(g: GoogleClient, id: string, o: Extract<ShareOp, { op: "remove" }>): Promise<Record<string, unknown>> {
  let everyone: Permission[];
  try {
    everyone = await listPermissions(g, id);
  } catch (e) {
    throw refusal(e, id, [], "remove");
  }
  const all = everyone.filter((p) => p.type !== "owner");
  const emailOf = (p: Permission) => p.emailAddress?.toLowerCase();
  const domainOf = (p: Permission) => p.domain?.toLowerCase();
  const wanted = o.emails?.length ? o.emails.map((e) => e.trim().toLowerCase()) : undefined;
  const matches = all.filter((p) =>
    wanted ? wanted.includes(emailOf(p) ?? "") : o.domain ? domainOf(p) === o.domain.trim().toLowerCase() : p.type === "anyone",
  );

  const removed: Granted[] = [];
  const missing = wanted ? wanted.filter((e) => !matches.some((p) => emailOf(p) === e)) : o.domain && !matches.length ? [o.domain] : [];
  for (const p of matches) {
    try {
      await g.request("DELETE", `${FILES}/${encodeURIComponent(id)}/permissions/${encodeURIComponent(p.id)}`, { supportsAllDrives: true });
    } catch (e) {
      throw refusal(e, id, removed, "remove", p.emailAddress ?? p.domain ?? "anyone");
    }
    removed.push({ ...(p.emailAddress ? { email: p.emailAddress } : {}), ...(p.domain ? { domain: p.domain } : {}), role: p.role ?? "", permission_id: p.id });
  }
  if (!removed.length) {
    const who = wanted?.join(", ") ?? o.domain ?? "anyone";
    throw new Error(`no permission on ${fileUrl(id)} grants ${who}: nothing was removed (a permission can only be removed here for a file the account can manage, which drive.file limits to files the app created)`);
  }
  return { removed, ...(missing.length ? { not_found: missing } : {}) };
}
