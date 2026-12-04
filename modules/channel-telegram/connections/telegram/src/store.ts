import { kv, openDb, tx } from "@aidenhq/sdk/sqlite";

export type TakePairCode = "paired" | "expired" | "wrong";

export function openStore(path: string) {
  const db = openDb(path);
  const k = kv(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pair_code (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS thread (channel TEXT, chat_id TEXT, message_id TEXT, issue_id TEXT, PRIMARY KEY (channel, chat_id, message_id));`);

  const threadSet = db.prepare(`INSERT OR REPLACE INTO thread (channel, chat_id, message_id, issue_id) VALUES (?, ?, ?, ?)`);
  const threadGet = db.prepare(`SELECT issue_id FROM thread WHERE channel = ? AND chat_id = ? AND message_id = ?`);

  // Pairing (pair.ts): at most one live code, kept as its hash. Using it and recording the owner chat is one transaction.
  const codeClear = db.prepare(`DELETE FROM pair_code`);
  const codeAdd = db.prepare(`INSERT INTO pair_code (hash, expires) VALUES (?, ?)`);
  const codeTake = db.prepare(`DELETE FROM pair_code WHERE hash = ? RETURNING expires`);
  const setOwnerChat = (chatId: string, now = Date.now()): void => {
    k.set("owner_chat", chatId);
    k.set("paired_at", new Date(now).toISOString());
  };

  return {
    db,
    ownerChat: (): string | undefined => k.get("owner_chat") || undefined,
    pairedAt: (): string | undefined => k.get("paired_at") || undefined,
    setOwnerChat,
    putPairCode: (hash: string, expires: number): void =>
      tx(db, () => {
        codeClear.run();
        codeAdd.run(hash, expires);
      }),
    takePairCode: (hash: string, chatId: string, now: number): TakePairCode =>
      tx(db, () => {
        const row = codeTake.get(hash) as { expires: number } | undefined;
        if (!row) return "wrong";
        if (row.expires < now) return "expired";
        setOwnerChat(chatId, now);
        return "paired";
      }),
    getKv: k.get,
    setKv: k.set,
    setThread: (channel: string, chatId: string, messageId: string, issueId: string): void => void threadSet.run(channel, chatId, messageId, issueId),
    threadOf: (channel: string, chatId: string, messageId: string): string | undefined => (threadGet.get(channel, chatId, messageId) as { issue_id: string } | undefined)?.issue_id,
  };
}
export type Store = ReturnType<typeof openStore>;
