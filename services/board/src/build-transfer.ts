// The build handover's folders (docs/design/build-in-claude.md): the owner's Claude downloads its starting files and sends the
// built folder back as a .tar.gz over one-time addresses on the board's own origin, beside /mcp, so no file passes through the
// model. Each address is a 32-byte token bound to the admin account that asked, and redeemed only while it still is one; an upload
// is held, under an id only that account can name, until propose_module reads it. Everything is in memory: a restart asks for a new address.
import { randomBytes } from "node:crypto";
import { pack, unpack, type Entry } from "./tarball.js";

const DOWNLOAD_MS = 15 * 60_000;
const UPLOAD_MS = 2 * 60 * 60_000;
/** An upload stays for a retried propose_module; a few per account at most. */
const HELD_MS = 24 * 60 * 60_000;
const HELD_PER_ACCOUNT = 5;
/** The archive bounds: a module and its app (module-proposal.ts holds each part to its own limits). */
export const UPLOAD_LIMITS = { gz: 16 * 1024 * 1024, bytes: 24 * 1024 * 1024, files: 1_500 };

type Ticket = { account: string; until: number; still: () => Promise<boolean> } & ({ kind: "get"; archive: Buffer } | { kind: "put" });
type Held = { account: string; until: number; files: Entry[] };

export function createTransfers(now: () => number = Date.now) {
  const tickets = new Map<string, Ticket>();
  const held = new Map<string, Held>();
  const sweep = () => {
    for (const [k, t] of tickets) if (t.until <= now()) tickets.delete(k);
    for (const [k, h] of held) if (h.until <= now()) held.delete(k);
  };
  const token = () => randomBytes(32).toString("base64url");
  return {
    /** A one-time download of these files and a one-time upload address, for `account` while `still` answers it is an admin. */
    mint(account: string, files: Entry[], still: () => Promise<boolean>) {
      sweep();
      const get = token(), put = token();
      tickets.set(get, { account, until: now() + DOWNLOAD_MS, still, kind: "get", archive: pack(files) });
      tickets.set(put, { account, until: now() + UPLOAD_MS, still, kind: "put" });
      return { download: get, upload: put };
    },
    /** Whether an address is live and its account still an admin: asked before it is redeemed. */
    async live(t: string): Promise<boolean> {
      sweep();
      const x = tickets.get(t);
      return !!x && (await x.still().catch(() => false));
    },
    /** The download's archive, once. */
    take(t: string): Buffer | undefined {
      sweep();
      const x = tickets.get(t);
      if (x?.kind !== "get") return undefined;
      tickets.delete(t);
      return x.archive;
    },
    /** A live upload address: checked before its body is read, so nothing without one buffers anything. */
    canPut(t: string): boolean {
      sweep();
      return tickets.get(t)?.kind === "put";
    },
    /** An upload, once: the archive unpacked and held; its id for propose_module. Undefined: no such address (used, expired or never made). */
    put(t: string, gz: Buffer): { upload: string; files: number } | undefined {
      sweep();
      const x = tickets.get(t);
      if (x?.kind !== "put") return undefined;
      tickets.delete(t);
      const files = unpack(gz, UPLOAD_LIMITS);
      const mine = [...held].filter(([, h]) => h.account === x.account).sort(([, a], [, b]) => a.until - b.until);
      for (const [k] of mine.slice(0, Math.max(0, mine.length - HELD_PER_ACCOUNT + 1))) held.delete(k);
      const upload = token();
      held.set(upload, { account: x.account, until: now() + HELD_MS, files });
      return { upload, files: files.length };
    },
    /** A held upload's files, for the account that sent it. */
    upload(id: string, account: string): Entry[] | undefined {
      sweep();
      const h = held.get(id);
      return h && h.account === account ? h.files : undefined;
    },
  };
}
