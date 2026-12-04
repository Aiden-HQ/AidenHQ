// The warehouse's sources (`warehouse.sources`, docs/design/sources.md): each entry names a schema and the module's own service that writes it. Identities follow the schema: the writer logs in as role <schema> with generated secret warehouse_<schema>_password, mounted by compile into that service with the `sources` network. apps-mcp creates the role, schema and grants.
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";

type Obj = Record<string, any>;
const fail = (msg: string): never => { throw new Error(msg); };

export const sourceSecret = (schema: string) => `warehouse_${schema}_password`;
const SECRET = /^warehouse_src_[a-z0-9_]+_password$/;

/** Each module's writer services and their schemas, from the compiled point's entries: one module per schema, the writer one of the module's own services, one schema per service, and the login secret compile's alone (a module declaring one could mount it anywhere). */
export function warehouseWriters(sources: Obj[], defs: Record<string, Obj>, ownSecrets: (def: Obj) => string[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const owner: Record<string, string> = {};
  for (const s of sources) {
    const { schema, writer, module: m } = s as { schema: string; writer: string; module: string };
    if (owner[schema]) fail(`warehouse.sources: ${schema} is contributed by both ${owner[schema]} and ${m}: one module per schema`);
    owner[schema] = m;
    const run = defs[m]?.services?.run ?? {};
    if (!(writer in run)) fail(`module ${m}: warehouse.sources ${schema}: writer ${writer} is not one of its services (services.run)`);
    const own = (out[m] ??= {});
    if (own[writer]) fail(`module ${m}: service ${writer} writes ${own[writer]} and ${schema}: one schema per writer`);
    own[writer] = schema;
  }
  for (const [m, def] of Object.entries(defs)) {
    const mine = ownSecrets(def).filter((x) => SECRET.test(x));
    if (mine.length) fail(`module ${m} declares ${mine.join(", ")}: a source's login is compile's (name its writer in warehouse.sources)`);
  }
  return out;
}

/** The SCRAM-SHA-256 verifier Postgres stores for this password (RFC 7677). The salt derives from password and role, so every compile gives one verifier and the warehouse never holds a writer's password. */
export function scramVerifier(password: string, role: string): string {
  const salt = createHmac("sha256", password).update(`aidenhq-warehouse:${role}`).digest().subarray(0, 16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const stored = createHash("sha256").update(createHmac("sha256", salted).update("Client Key").digest()).digest();
  const server = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`;
}

/** An app's `sources:` (registry.ts) each name a source whose views agents read (`github` = src_github with views), and the app has its own warehouse login to read them through. apps-mcp grants exactly these (app-sources.ts). */
export function checkAppSources(apps: Obj[], sources: Obj[]): void {
  const all = new Set(sources.map((s) => String(s.schema)));
  // <schema>_read is apps-mcp's read role: it can't also be another source's writer login (app-sources.ts leaves such a source unreadable).
  const readable = new Set(sources.filter((s) => Array.isArray(s.views) && s.views.length && !all.has(`${s.schema}_read`)).map((s) => String(s.schema)));
  for (const a of apps) {
    if (a.sources === undefined) continue;
    if (!Array.isArray(a.sources) || a.sources.some((n) => !/^[a-z][a-z0-9_]{0,30}$/.test(String(n)))) fail(`app ${a.name}: sources is a list of source names without src_ (sources: [github])`);
    if (a.sources.some((n) => typeof n !== "string")) fail(`app ${a.name}: sources is a list of source names without src_ (sources: [github])`);
    const names: unknown[] = a.sources;
    if (!names.length) continue;
    if (a.database !== "warehouse") fail(`app ${a.name}: sources are read through the app's own warehouse login: set database: warehouse`);
    for (const n of names) {
      if (!readable.has(`src_${String(n)}`)) fail(`app ${a.name}: sources: ${String(n)} is not a readable warehouse source (readable: ${[...readable].map((r) => r.slice(4)).join(", ") || "none: is the warehouse module on?"})`);
    }
  }
}
