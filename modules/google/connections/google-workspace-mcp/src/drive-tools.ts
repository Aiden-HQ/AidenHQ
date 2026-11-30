import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { DriveSearchArgs } from "./accounts.js";

/** What the Drive read tools need of a workspace (a fixture workspace answers the same two). */
export interface DriveReader {
  recentFilesPaged(since: string, max?: number, pageToken?: string, account?: string): Promise<{ files: object[]; next_page_token?: string; truncated: boolean }>;
  searchFiles(a: DriveSearchArgs): Promise<{ files: object[]; next_page_token?: string; truncated: boolean }>;
  meetingDocuments(since: string, nameHints: string[], max?: number, pageToken?: string, account?: string): Promise<{ files: object[]; next_page_token?: string; truncated: boolean }>;
}

type Run<W> = <A extends { account?: string }>(name: string, fn: (ws: W, a: A) => Promise<unknown>, sweep?: boolean) => (a: A) => Promise<CallToolResult>;

/** The paged Drive reads: their schemas and the page/token contract the descriptions spell out. */
export function registerDriveReads<W extends DriveReader>(server: McpServer, run: Run<W>, account: z.ZodOptional<z.ZodString>, nameHints: string[] = []): void {
  const ro = { readOnlyHint: true, openWorldHint: true } as const;
  const pageToken = z.string().max(2048).optional().describe("next_page_token from an earlier call: continues the same sweep");
  server.registerTool(
    "drive_list_meeting_documents",
    {
      description:
        "List likely meeting documents (Google Meet transcripts, Gemini notes) modified since an ISO-8601 time, across accounts unless one is given (each account's rows newest first, accounts one after another). Walks Drive page by page up to `max_results`: rows carry their `account`, and `next_page_token` (pass it back as `page_token`) plus `truncated` are present while more remain — walk every page before advancing a sync cursor, so a meeting document behind a full page of other changes is never skipped.",
      inputSchema: { since: z.string(), max_results: z.number().int().min(1).max(100).default(50), page_token: pageToken, account },
      annotations: ro,
    },
    run("drive_list_meeting_documents", (ws, a: { since: string; max_results: number; page_token?: string; account?: string }) => ws.meetingDocuments(a.since, nameHints, a.max_results, a.page_token, a.account), true),
  );
  server.registerTool(
    "drive_list_recent_files",
    {
      description:
        "List Drive files modified since an ISO-8601 time, newest first, across accounts unless one is given. Returns `files` with each row's `account`, plus `next_page_token` when more remain (the reply's own size limit can cut it before `max_results`; pass the token back as `page_token` to continue) and `truncated` (true while a token remains, false when that is the whole list).",
      inputSchema: { since: z.string(), max_results: z.number().int().min(1).max(1000).default(50), page_token: pageToken, account },
      annotations: ro,
    },
    run("drive_list_recent_files", (ws, a: { since: string; max_results: number; page_token?: string; account?: string }) => ws.recentFilesPaged(a.since, a.max_results, a.page_token, a.account), true),
  );
  server.registerTool(
    "drive_search_files",
    {
      description:
        "Search Drive files across accounts unless one is given, with a plain-text `query` (name or full text), a raw Drive `q` used verbatim, and/or the `modified_after`/`parent_id` filters (combined with and). Give at least one of query, q, modified_after or parent_id. Rows carry their `account`; pass `next_page_token` back as `page_token` to walk a longer result (the reply's own size limit can cut it before `max_results`), and `truncated` is true while a token remains, false when that is all.",
      inputSchema: {
        query: z.string().min(1).max(200).optional().describe("Plain text: matches a file's name or full text (a Drive expression here is treated as text; use q for one)"),
        q: z.string().min(1).max(1000).optional().describe("A raw Drive q expression, used verbatim, e.g. `mimeType = 'application/pdf'`"),
        modified_after: z.string().max(64).optional().describe("ISO-8601 time: only files modified after it (modifiedTime >)"),
        parent_id: z.string().max(200).optional().describe("A Drive folder id: only files directly inside it ('<id>' in parents)"),
        max_results: z.number().int().min(1).max(1000).default(25).describe("Rows to return, walked page by page (the default 25 is not a ceiling)"),
        page_token: pageToken,
        account,
      },
      annotations: ro,
    },
    run("drive_search_files", (ws, a: DriveSearchArgs) => {
      if (!a.query?.trim() && !a.q?.trim() && !a.modified_after?.trim() && !a.parent_id?.trim()) throw new Error("give a text query, a raw q, or a filter (modified_after or parent_id) to search for");
      return ws.searchFiles(a);
    }, true),
  );
}
