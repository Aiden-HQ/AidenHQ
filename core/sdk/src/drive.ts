import { z } from "zod";
import type { HostApi } from "./module.ts";
import { isMap } from "./util.ts";

const LIST_PAGES = 50;
const Listed = z.object({ id: z.string(), name: z.string().optional(), mimeType: z.string().optional(), modifiedTime: z.string().optional(), version: z.string().optional(), account: z.string().optional() }).loose();
export type DriveFile = z.infer<typeof Listed>;

/**
 * A google_workspace Drive listing (`drive_list_recent_files`, `drive_list_meeting_documents`) through the kernel as the calling agent: every
 * page of every connected account, as one list. An account that fails is named in `failed` and the others still count; all failing is an error.
 */
export async function listDriveFiles(ctx: HostApi, tool: "drive_list_recent_files" | "drive_list_meeting_documents", since: string, maxResults: number): Promise<{ files: DriveFile[]; failed: { account: string; why: string }[] }> {
  const files: DriveFile[] = [];
  const failed: { account: string; why: string }[] = [];
  let answered = 0;
  // A follow-up of one account that fails (its answer asked for again, or its next page) is that account's failure only.
  const follow = async (account: string | undefined, page_token: string | undefined, depth: number): Promise<void> => {
    try {
      await read(account, page_token, depth + 1);
    } catch (err) {
      failed.push({ account: account ?? "an account", why: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
    }
  };
  const read = async (account: string | undefined, page_token: string | undefined, depth: number): Promise<void> => {
    if (depth > LIST_PAGES) throw new Error(`Drive listed more than ${LIST_PAGES} pages of files`);
    const r = await ctx.tools.call("google_workspace", tool, { since, max_results: maxResults, ...(account ? { account } : {}), ...(page_token ? { page_token } : {}) });
    if (!isMap(r) || r.kind !== "ok") throw new Error(`Drive${account ? ` (${account})` : ""}: ${isMap(r) ? String(r.why ?? r.error ?? r.kind) : "no answer"}`);
    const body: unknown = typeof r.result === "string" ? JSON.parse(r.result) : r.result;
    // With several accounts connected and none named, each answers its own entry: `{ account, result }`, `{ account, error }`, or
    // `{ account, more }` when its answer did not fit beside the others (asked again with the account named).
    const answers = isMap(body) && Array.isArray(body.accounts) ? body.accounts : [{ result: body }];
    for (const entry of answers) {
      if (!isMap(entry)) continue;
      const name = typeof entry.account === "string" ? entry.account : account;
      if ("error" in entry) {
        failed.push({ account: name ?? "an account", why: String(entry.error).slice(0, 300) });
        continue;
      }
      if (!isMap(entry.result) && typeof entry.more === "string" && name) {
        await follow(name, undefined, depth);
        continue;
      }
      answered++;
      const a = isMap(entry.result) ? entry.result : {};
      for (const f of Array.isArray(a.files) ? a.files : []) {
        const row = Listed.safeParse(f);
        if (row.success) files.push({ ...row.data, ...(row.data.account || !name ? {} : { account: name }) });
      }
      if (typeof a.next_page_token === "string") await follow(name, a.next_page_token, depth);
    }
  };
  await read(undefined, undefined, 0);
  if (!answered && failed.length) throw new Error(`Drive: ${failed.map((f) => `${f.account}: ${f.why}`).join("; ")}`);
  return { files, failed };
}
