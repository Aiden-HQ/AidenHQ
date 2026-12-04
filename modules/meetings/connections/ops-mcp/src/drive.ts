// Reads a Drive document whole for registration: google_workspace.drive_read_file through the kernel's proxy with the meetings
// module's own token (module.yaml `calls:`), page by page, every page from the revision the first one was read at.
import { readFileSync } from "node:fs";
import { FENCE_CLOSE, FENCE_OPEN } from "@aidenhq/sdk/fence";
import { mcp } from "@aidenhq/sdk/tools-client";
import { UserFacingError } from "./util/errors.js";

export interface DriveFile { id?: string; name?: string; mimeType?: string; modifiedTime?: string; webViewLink?: string }
export interface DrivePage { file: DriveFile; revision: string; text: string; truncated: boolean; next_offset?: number; account?: string }
/** One drive_read_file page. */
export type DriveRead = (args: { id: string; offset: number; account?: string }, signal: AbortSignal) => Promise<DrivePage>;
export interface DriveDocument { file: DriveFile; revision: string; text: string; account?: string }

const PAGE_TIMEOUT_MS = 60_000;
/** Under the proxy's default 300 s tool timeout for the agent's register call. */
export const IMPORT_DEADLINE_MS = 240_000;
const READS = 3;

/**
 * The whole text of one revision. A page served from a later revision, or refused because the revision moved during its export
 * (the document was edited mid-read), restarts the read at offset 0, at most READS times in all; any other failure is thrown as
 * Drive said it, for the caller to judge.
 */
export async function readDocument(read: DriveRead, id: string, account: string | undefined, deadline: number): Promise<DriveDocument> {
  // undefined: the revision moved under this page (google-workspace-mcp's readFile refuses it with this message).
  const page = (offset: number, acct: string | undefined) =>
    read({ id, offset, ...(acct ? { account: acct } : {}) }, AbortSignal.timeout(Math.max(1, Math.min(PAGE_TIMEOUT_MS, deadline - Date.now())))).catch((err: Error) => {
      if (/document changed while it was being read/.test(err.message)) return undefined;
      throw err;
    });
  for (let attempt = 1; ; attempt++) {
    const first = await page(0, account);
    if (!first) {
      if (attempt >= READS) throw new UserFacingError(`${id} kept changing while it was read; call source_register_drive_document again once it settles`, "conflict");
      continue;
    }
    // The serving account (the one that found the file) answers every later page.
    const acct = first.account ?? account;
    let text = first.text;
    let last = first;
    let moved = false;
    while (last.truncated) {
      const offset = last.next_offset;
      if (offset !== text.length) throw new Error(`drive_read_file for ${id} paged to ${offset} after ${text.length} characters`);
      if (Date.now() >= deadline) throw new UserFacingError(`Reading ${id} from Drive took too long; call source_register_drive_document again`, "timeout");
      const next = await page(offset, acct);
      if (!next || next.revision !== first.revision) {
        moved = true;
        break;
      }
      last = next;
      text += last.text;
    }
    if (!moved) return { file: first.file, revision: first.revision, text, ...(acct ? { account: acct } : {}) };
    if (attempt >= READS) throw new UserFacingError(`${id} kept changing while it was read; call source_register_drive_document again once it settles`, "conflict");
  }
}

/** drive_read_file through the kernel's proxy. Its answer comes back fenced (an untrusted connection): unwrapped exactly once here. */
export function kernelDriveRead(kernelUrl: string, tokenFile: string): DriveRead {
  // One MCP session for every page, renewed only when the token changes (the vault may write it after start).
  let client: { token: string; mcp: ReturnType<typeof mcp> } | undefined;
  const session = () => {
    const token = readFileSync(tokenFile, "utf8").trim();
    if (client?.token !== token) client = { token, mcp: mcp({ url: (c) => `${kernelUrl.replace(/\/$/, "")}/c/${encodeURIComponent(c)}/mcp`, headers: { authorization: `Bearer ${token}` } }) };
    return client.mcp;
  };
  return async (args, signal) => {
    const { message } = await session().request("google_workspace", "tools/call", { name: "drive_read_file", arguments: args }, { signal, tool: "drive_read_file" });
    const said = (s: unknown) => unfence(String(s ?? ""));
    if (message.error) throw new UserFacingError(`Drive: ${said(message.error.message)}`, "upstream");
    const body = said(((message.result?.content ?? []) as { type?: string; text?: string }[]).find((c) => c.type === "text")?.text);
    if (message.result?.isError) throw new UserFacingError(`Drive: ${body}`, "upstream");
    const p = JSON.parse(body) as DrivePage;
    if (typeof p.revision !== "string" || typeof p.text !== "string" || typeof p.truncated !== "boolean") throw new Error(`drive_read_file answered an unexpected shape for ${args.id}`);
    return p;
  };
}

/** The fenced body. google-workspace-mcp JSON-escapes a literal fence marker, so the fence rewrites nothing inside it. */
export function unfence(s: string): string {
  const open = s.indexOf(FENCE_OPEN);
  const start = open < 0 ? -1 : s.indexOf(">\n", open);
  const end = s.lastIndexOf(`\n${FENCE_CLOSE}`);
  return start >= 0 && end > start ? s.slice(start + 2, end) : s;
}
