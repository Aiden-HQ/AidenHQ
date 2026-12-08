import { PGlite } from "@electric-sql/pglite";
import { decideIdentity } from "../src/people.js";
import type { WarehouseDeps } from "../src/sources.js";

// person_identity_decide's gate in code (people.ts decideIdentity) against real Postgres SQL (PGlite): a confirm re-reads
// every linked source user's current email instead of trusting the copy the proposal stored, and refuses a second approved
// account from the same source for one person — including when two confirms race, where the UPDATE's own condition decides.
export async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_meta;
    CREATE SCHEMA src_slack;
    CREATE SCHEMA src_jira;
    CREATE TABLE src_meta.person (person_id bigserial PRIMARY KEY, display_name text, email text UNIQUE, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE src_meta.person_identity (
      source text NOT NULL, source_user_id text NOT NULL, person_id bigint NOT NULL REFERENCES src_meta.person,
      confidence real NOT NULL, status text NOT NULL, evidence text NOT NULL, display_name text, email text,
      decided_at timestamptz, decided_by text, decision_reason text, PRIMARY KEY (source, source_user_id));
    CREATE TABLE src_slack.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    CREATE TABLE src_jira.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    INSERT INTO src_meta.person (person_id, email) VALUES (1, 'ada@example.com'), (2, 'bob@example.com');
    INSERT INTO src_slack.users (user_id, email) VALUES ('U1', 'ada@example.com'), ('U3', 'ada@example.com'), ('U4', 'bob@example.com'), ('U5', 'bob@example.com');
    INSERT INTO src_jira.users (user_id, email) VALUES ('J1', 'ada@example.com');`);
  // d.sql is psql with :'name' variables; here the script runs on PGlite with the values as literals.
  const scripts: string[] = [];
  const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const d: WarehouseDeps = {
    pool: { connect: async () => { throw new Error("unused"); }, query: ((t: string, v?: unknown[]) => pg.query(t, v as never[])) as never },
    sql: async (script: string, vars: Record<string, string>) => {
      scripts.push(script);
      const text = script.replace(/:'(\w+)'/g, (_m, k: string) => lit(vars[k] ?? ""));
      // psql's stdout: every statement's rows, one per line (people.ts reads its own `AHQ_IDENTITY=` line from it).
      const rs = await pg.exec(text);
      return rs.flatMap((r) => r.rows.map((row: Record<string, unknown>) => Object.values(row).join(""))).join("\n");
    },
  };
  const link = (source: string, id: string, person: number, status: string, email: string) =>
    pg.query("INSERT INTO src_meta.person_identity (source, source_user_id, person_id, confidence, status, evidence, email) VALUES ($1,$2,$3,1,$4,'match',$5)", [source, id, person, status, email]);
  const status = async (source: string, id: string) =>
    (await pg.query<{ status: string }>("SELECT status FROM src_meta.person_identity WHERE source = $1 AND source_user_id = $2", [source, id])).rows[0]?.status;
  return { pg, d, link, status, scripts };
}
