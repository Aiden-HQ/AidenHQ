import { z, type PlanResult } from "@aidenhq/core-sdk";
import { fileIdFrom, GoogleApiError, Refused, request } from "./client.ts";
import { account, type Ctx } from "./tool.ts";

// sheets_share as a plan: one permissions.create per target, or the file's permissions listed here and one bodiless
// DELETE per match. Every user or group grant carries sendNotificationEmail=false (the manifest pins it), so a share mails no one.

const MAX_REQUESTS = 10;
const ROLES = ["reader", "commenter", "writer"] as const;

// The target must match the type: user/group need emails, domain a domain, anyone neither; a removal names one of them.
export const shareInput = z
  .object({
    file: z.string().min(1).max(2000).describe("A file id or a Drive/Docs/Sheets URL"),
    op: z.enum(["grant", "remove"]).default("grant").describe("grant: add a permission (default); remove: delete the matching permission(s)"),
    role: z.enum([...ROLES, "none"]).optional().describe("The access to grant; none removes the permission (same as op remove)"),
    type: z.enum(["user", "group", "domain", "anyone"]).optional().describe("Who the permission is for: user/group need emails, domain needs a domain, anyone needs neither"),
    emails: z.array(z.string().email().max(320)).min(1).max(100).optional().describe("Recipient emails for type user or group (one permission each; ≤100)"),
    domain: z.string().min(1).max(320).optional().describe("The Workspace domain for type domain"),
    account,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!(v.op === "remove" || v.role === "none") && !v.role) ctx.addIssue({ code: "custom", path: ["role"], message: "role is required: reader, commenter or writer" });
    if (v.type === "user" || v.type === "group") {
      if (!v.emails?.length) ctx.addIssue({ code: "custom", path: ["emails"], message: `type ${v.type} needs emails` });
      if (v.domain) ctx.addIssue({ code: "custom", path: ["domain"], message: `type ${v.type} takes emails, not a domain` });
    } else if (v.type === "domain") {
      if (!v.domain) ctx.addIssue({ code: "custom", path: ["domain"], message: "type domain needs a domain" });
      if (v.emails?.length) ctx.addIssue({ code: "custom", path: ["emails"], message: "type domain takes a domain, not emails" });
    } else if (v.type === "anyone") {
      if (v.emails?.length || v.domain) ctx.addIssue({ code: "custom", path: ["type"], message: "type anyone takes neither emails nor a domain" });
    } else {
      ctx.addIssue({ code: "custom", path: ["type"], message: "type is required: user, group, domain or anyone" });
    }
  });
type ShareInput = z.infer<typeof shareInput>;

const Permissions = z
  .object({
    permissions: z.array(z.object({ id: z.string(), role: z.string().optional(), type: z.string().optional(), emailAddress: z.string().optional(), domain: z.string().optional() }).loose()).optional(),
    nextPageToken: z.string().optional(),
  })
  .loose();

const fileUrl = (id: string) => `https://drive.google.com/file/d/${id}/view`;

/** Google's 403/404 on a file the app did not create is the drive.file limit, said in words. */
function refusal(e: unknown, id: string, kind: "share" | "removal"): unknown {
  if (!(e instanceof GoogleApiError) || (e.status !== 403 && e.status !== 404)) return e;
  return new Refused(`Google refused this ${kind} of ${fileUrl(id)}: the app's drive.file access covers only files it created, so a file the owner already had cannot be ${kind === "share" ? "shared" : "changed"} (or this account can't manage the file's permissions). (Google said: ${e.message})`);
}

/** Every permission on the file, all pages: a file moved to a shared drive can hold more than 100. */
async function listPermissions(c: Ctx, id: string) {
  const all: NonNullable<z.infer<typeof Permissions>["permissions"]> = [];
  for (let token: string | undefined; ; ) {
    const page = await c.g.get(Permissions, `${c.g.api.www}/drive/v3/files/${encodeURIComponent(id)}/permissions`, { fields: "nextPageToken,permissions(id,emailAddress,role,type,domain)", supportsAllDrives: true, pageToken: token });
    all.push(...(page.permissions ?? []));
    if (!page.nextPageToken) return all;
    token = page.nextPageToken;
  }
}

export async function sharePlan(o: ShareInput, c: Ctx): Promise<PlanResult> {
  const id = fileIdFrom(o.file);
  const base = `${c.g.api.www}/drive/v3/files/${encodeURIComponent(id)}/permissions`;
  if (o.op === "remove" || o.role === "none") {
    let everyone: Awaited<ReturnType<typeof listPermissions>>;
    try {
      everyone = await listPermissions(c, id);
    } catch (e) {
      throw refusal(e, id, "removal");
    }
    const wanted = o.emails?.length ? o.emails.map((e) => e.trim().toLowerCase()) : undefined;
    const domain = o.domain?.trim().toLowerCase();
    const matches = everyone.filter((p) => p.type !== "owner" && (wanted ? wanted.includes(p.emailAddress?.toLowerCase() ?? "") : domain ? p.domain?.toLowerCase() === domain : p.type === "anyone"));
    if (!matches.length) throw new Refused(`no permission on ${fileUrl(id)} grants ${wanted?.join(", ") ?? o.domain ?? "anyone"}: nothing was removed (a permission can only be removed here for a file the account can manage, which drive.file limits to files the app created)`);
    if (matches.length > MAX_REQUESTS) throw new Refused(`${matches.length} permissions match, and one call removes at most ${MAX_REQUESTS}: name fewer emails per call`);
    return { requests: matches.map((p) => request("DELETE", `${base}/${encodeURIComponent(p.id)}`, { query: { supportsAllDrives: true } })) };
  }
  const targets =
    o.type === "user" || o.type === "group"
      ? (o.emails ?? []).map((emailAddress) => ({ type: o.type, emailAddress }))
      : o.type === "domain"
        ? [{ type: "domain", domain: o.domain }]
        : [{ type: "anyone" }];
  if (targets.length > MAX_REQUESTS) throw new Refused(`one call grants at most ${MAX_REQUESTS} permissions, and ${targets.length} emails were given: share in batches of ${MAX_REQUESTS}`);
  // A user or group grant carries sendNotificationEmail=false (Drive takes it on no other kind, and mails no one for
  // those): the agent reports the link itself; a surprise mail from an agent is worse than a quiet share.
  const quiet = o.type === "user" || o.type === "group" ? { sendNotificationEmail: false } : {};
  return { requests: targets.map((t) => request("POST", base, { query: { supportsAllDrives: true, ...quiet }, body: { role: o.role, ...t } })) };
}
