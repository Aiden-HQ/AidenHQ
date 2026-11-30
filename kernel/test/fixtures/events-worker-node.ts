// The event log's worker under plain node (events-store.test.ts): appends 3 rows to a fresh db in `dir`, prints the tail, closes.
import { join } from "node:path";
import { openEventsDb } from "../../src/events-db.ts";

const db = openEventsDb({ file: join(process.argv[2]!, "a.db") });
const row = (id: string) => ({ connection: "slack", resource: "C1", id, object: id, kind: "message", author: null, bot: false, held: false, release: "", body: "{}", at: Date.now() });
await db.append([row("a"), row("b"), row("c")]);
console.log((await db.call<{ tail: number }>("tail")).tail);
await db.close();
