// The only door to TDLib. The real client wraps tdl; tests use test/fake-td.ts (CI installs with --ignore-scripts, so nothing loads tdl or libtdjson until openTd runs).
import { createRequire } from "node:module";

export type TdUpdate = { _: string; [k: string]: unknown };

export interface TdClient {
  invoke<T>(req: { _: string; [k: string]: unknown }): Promise<T>;
  onUpdate(fn: (u: TdUpdate) => void): void;
  close(): Promise<void>;
}

export class TdError extends Error {
  code: number;
  retryAfterS?: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "TdError";
    this.code = code;
    const m = code === 429 ? /retry after (\d+)/i.exec(message) : null;
    if (m) this.retryAfterS = Number(m[1]);
  }
}

/** Calls that mark chats or messages read (or open them) on the user's account: refused in code, never sent. */
export const READ_STATE_METHODS: ReadonlySet<string> = new Set([
  "viewMessages",
  "openChat",
  "closeChat",
  "readAllChatMentions",
  "readAllChatReactions",
  "readAllMessageThreadMentions",
  "readAllMessageThreadReactions",
  "toggleChatIsMarkedAsUnread",
  "readChatList",
  "clickChatSponsoredMessage",
  "openMessageContent",
]);

function refuseReadState(method: string): void {
  if (READ_STATE_METHODS.has(method)) throw new TdError(400, `refused: ${method} would change the account's read state`);
}

export type Me = { user_id: number; usernames: string[]; name: string };

let configured = false;

export function openTd(o: { apiId: number; apiHash: string; dir: string; key: string }): TdClient {
  const require = createRequire(import.meta.url);
  const tdl = require("tdl") as typeof import("tdl"); // as: require is untyped; the package is loaded lazily so tests never load libtdjson
  if (!configured) {
    const { getTdjson } = require("prebuilt-tdlib") as typeof import("prebuilt-tdlib"); // as: as above
    tdl.configure({ tdjson: getTdjson() });
    configured = true;
  }
  const client = tdl.createClient({
    apiId: o.apiId,
    apiHash: o.apiHash,
    databaseDirectory: o.dir,
    filesDirectory: `${o.dir}/files`,
    databaseEncryptionKey: o.key,
    tdlibParameters: {
      // No message database: TDLib persists a pending send there and sends it again after a restart, behind the ledger's back.
      use_message_database: false,
      use_chat_info_database: true,
      use_file_database: false,
      use_secret_chats: false,
      // No device model, system or application version of our own: an unusual client string is what an anti-abuse check notices
      // (Telegram limited the owner's account on 2026-12-06), so TDLib reports its ordinary desktop defaults.
      system_language_code: "en",
    },
  });
  const listeners: ((u: TdUpdate) => void)[] = [];
  client.on("update", (u) => {
    for (const fn of listeners) fn(u as TdUpdate); // as: tdl types updates as its own union; every one is a TDLib object with a `_`
  });
  // An error tdl can't tie to a request arrives on "error" (an unhandled one kills the process): listeners get it as an update.
  client.on("error", (e) => {
    const x = e as { code?: number; message?: string }; // as: tdl emits a TDLibError or an Error
    for (const fn of listeners) fn({ _: "error", code: typeof x.code === "number" ? x.code : 500, message: x.message ?? String(e) });
  });
  return {
    async invoke<T>(req: { _: string; [k: string]: unknown }) {
      refuseReadState(req._);
      try {
        return (await client.invoke(req as never)) as T; // as: the caller names the result type; tdl takes a closed request union
      } catch (e) {
        const x = e as { code?: number; message?: string }; // as: a TDLibError carries a code
        if (typeof x.code === "number") throw new TdError(x.code, x.message ?? String(e));
        throw e;
      }
    },
    onUpdate: (fn) => void listeners.push(fn),
    close: () => client.close(),
  };
}

/** Loads every chat of one list into TDLib's memory (it ends with a 404 once all are loaded). TDLib answers getChat only for a chat it has loaded: a fresh start has none. */
export async function loadChatList(td: TdClient, list: { _: string }): Promise<void> {
  for (;;) {
    try {
      await td.invoke({ _: "loadChats", chat_list: list, limit: 100 });
    } catch (err) {
      if (err instanceof TdError && err.code === 404) return;
      throw err;
    }
  }
}
