// Records a vendor tape for a ported source (phase 4 Task 7): the module's own `fetch`, through the real module host, against
// the live vendor, read-only by the host's own rules (a credentialed write is refused before it leaves) and by this script's
// (GETs and read-only GraphQL queries, up to --max requests), into a scratch database. The tape stays outside every repo; it holds
// message text.
//
//   AIDENHQ_TAPE_AUTH="Bearer $(gh auth token)" bun scripts/record-source-tape.ts --module github --source github --account <a> \
//     --requires board --setting 'github_repos=["owner/repo"]' --passes 3 --gap-ms 300000 --max 1500
//
// Flags: --module <folder under core/modules>, --source <name>, --account <account>, --requires <module>[,<module>...],
// --setting <key>=<JSON value> (repeatable), --passes <n> (default 1), --gap-ms <real time between passes>, --max <requests>,
// --header <credential header, default authorization>, --out <path> (default
// ~/Development/Aiden/.private/core-rebuild-fixtures/tapes/<source>/<instant>.ndjson.gz).
// Each recording gets its own file, named by its frozen clock, and <out>.json beside it keeps what the replay needs (clock,
// settings, passes) and a text-free summary of what the run wrote, which the replay must equal.
// A source that holds a vendor connection (`listen`) is refused: push sources replay their envelope corpora instead.
// DATABASE_URL names the scratch Postgres (default: the dev one).
import type { Json } from "@aidenhq/core-sdk";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { netPolicy, notReadOnly, type NetPolicy } from "../src/modhost/index.ts";
import { runSourceTape } from "../test/fixtures/http-tape-run.ts";
import { outputSummary, type HttpMeta } from "../test/fixtures/vendor-tapes.ts";

const { values } = parseArgs({
  options: {
    module: { type: "string" }, source: { type: "string" }, account: { type: "string" }, requires: { type: "string", default: "" },
    setting: { type: "string", multiple: true, default: [] }, passes: { type: "string", default: "1" }, "gap-ms": { type: "string", default: "0" },
    max: { type: "string", default: "1000" }, header: { type: "string", default: "authorization" }, out: { type: "string" },
  },
});
const auth = process.env.AIDENHQ_TAPE_AUTH;
if (!values.module || !values.source || !values.account || !auth) {
  console.error("usage: AIDENHQ_TAPE_AUTH=<credential header value> bun scripts/record-source-tape.ts --module <m> --source <s> --account <a> [--requires <m,...>] [--setting key=<json> ...] [--passes <n>] [--gap-ms <ms>] [--max <requests>] [--header <name>] [--out <path>]");
  process.exit(2);
}
const count = z.coerce.number().int().positive();
const passes = count.parse(values.passes);
const gapMs = z.coerce.number().int().min(0).parse(values["gap-ms"]);
const max = count.parse(values.max);
const settings: Record<string, Json> = Object.fromEntries(values.setting.map((kv) => {
  const [, key, json] = z.tuple([z.string(), z.string(), z.string()]).parse(kv.match(/^([^=]+)=(.*)$/s));
  return [key, z.json().parse(JSON.parse(json))];
}));
const requires = values.requires.split(",").filter(Boolean);
const now = new Date();
const out = values.out ?? join(homedir(), "Development/Aiden/.private/core-rebuild-fixtures/tapes", values.source, `${now.toISOString().replaceAll(":", "-")}.ndjson.gz`);
// Never over an existing file: a tape holds message text, and only a file this run creates is sure to be private (0600).
for (const p of [out, `${out}.json`]) {
  if (existsSync(p)) {
    console.error(`record-source-tape: ${p} exists; name a new --out`);
    process.exit(2);
  }
}
// Reads only, and at most `max` of them: a GET, or a POST to a GraphQL endpoint whose document the host's own check finds
// read-only (queries and fragments alone).
let sent = 0;
const base = netPolicy();
const Query = z.object({ query: z.string() });
const readQuery = (url: URL, body: Buffer | undefined) => {
  if (!url.pathname.endsWith("/graphql") || !body) return false;
  const doc = Query.safeParse(JSON.parse(body.toString("utf8"))).data?.query;
  return doc !== undefined && notReadOnly(doc) === undefined;
};
const vendor: NetPolicy["request"] = async (url, o) => {
  if (o.method !== "GET" && !(o.method === "POST" && readQuery(url, o.body))) throw new Error(`record-source-tape: ${o.method} ${url.pathname} is not a read`);
  if (++sent > max) throw new Error(`record-source-tape: the cap of ${max} requests is spent`);
  return base.request(url, o);
};
const at = (m: string) => new URL(`../modules/${m}`, import.meta.url).pathname;
const r = await runSourceTape({ dir: at(values.module), requires: requires.map(at), source: values.source, account: values.account, tape: { record: out }, now, vendor, settings, passes, gapMs, credential: { [values.header]: auth }, timeoutMs: 30 * 60_000 });
const meta: HttpMeta = { module: values.module, requires, source: values.source, account: values.account, now: now.toISOString(), settings, passes, gapMs, summary: outputSummary(r.output), kinds: r.kinds };
writeFileSync(`${out}.json`, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
// Aggregates only: the tape and its meta stay in the private folder.
console.log(JSON.stringify({ tape: out, requests: sent, rows: Object.fromEntries(Object.entries(meta.summary.tables).map(([k, v]) => [k, v.rows])), events: meta.summary.events.count, kinds: r.kinds }));
