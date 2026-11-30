// The warehouse's sources (`warehouse.sources`, modules/warehouse/schemas/sources.json; docs/design/sources.md). Each entry
// names a schema and the contributing module's own service that writes it. Identities follow the schema, never the module:
// the writer logs in as role <schema> with the generated secret warehouse_<schema>_password, which compile mounts into that one
// service with the `sources` network (services.ts). apps-mcp creates the role, schema and grants (warehouse-sources.ts).
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";

type Obj = Record<string, any>;
const fail = (msg: string): never => { throw new Error(msg); };

/** The writer's login secret, one per schema. */
export const sourceSecret = (schema: string) => `warehouse_${schema}_password`;
const SECRET = /^warehouse_src_[a-z0-9_]+_password$/;

/**
 * Each module's writer services and the schema each writes, from the compiled point's entries (each tagged with its
 * `module`). One module per schema, the writer one of the module's own services, one schema per service, and the login
 * secret compile's alone (a module that declares one itself could mount it anywhere).
 */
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

/**
 * The SCRAM-SHA-256 verifier Postgres stores for this password (RFC 7677; `ALTER ROLE … PASSWORD '<verifier>'` stores it as
 * given). The salt comes from the password and role, so every compile of one password gives one verifier, and the warehouse
 * side sets logins without ever holding a writer's password.
 */
export function scramVerifier(password: string, role: string): string {
  const salt = createHmac("sha256", password).update(`aidenhq-warehouse:${role}`).digest().subarray(0, 16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const stored = createHash("sha256").update(createHmac("sha256", salted).update("Client Key").digest()).digest();
  const server = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`;
}
