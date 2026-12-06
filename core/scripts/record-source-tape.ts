// Records a vendor tape for a ported source (phase 4 Task 7): the module's own `fetch`, through the real module host, against
// the live vendor, read-only by the host's own rules (a credentialed write is refused before it leaves), into a scratch
// database. The tape stays outside every repo; it holds message text.
//
//   AIDENHQ_TAPE_AUTH="Bearer $(gh auth token)" bun scripts/record-source-tape.ts --module github --source github --account <a>
//
// Flags: --module <folder under core/modules>, --source <name>, --account <account>, --header <credential header,
// default authorization>, --out <path> (default ~/Development/Aiden/.private/core-rebuild-fixtures/tapes/<source>/<instant>.ndjson.gz).
// Each recording gets its own file, named by its frozen clock, and <out>.json beside it keeps that clock (a replay passes it as
// `now`: requests carry it).
// The run covers the source's own history window. A source that holds a vendor connection (`listen`) is refused:
// push sources replay their envelope corpora instead. DATABASE_URL names the scratch Postgres (default: the dev one).
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { counts } from "../test/fixtures/compare-mappers.ts";
import { runPorted } from "../test/fixtures/ported-run.ts";

const { values } = parseArgs({ options: { module: { type: "string" }, source: { type: "string" }, account: { type: "string" }, header: { type: "string", default: "authorization" }, out: { type: "string" } } });
const auth = process.env.AIDENHQ_TAPE_AUTH;
if (!values.module || !values.source || !values.account || !auth) {
  console.error("usage: AIDENHQ_TAPE_AUTH=<credential header value> bun scripts/record-source-tape.ts --module <m> --source <s> --account <a> [--header <name>] [--out <path>]");
  process.exit(2);
}
const now = new Date();
const out = values.out ?? join(homedir(), "Development/Aiden/.private/core-rebuild-fixtures/tapes", values.source, `${now.toISOString().replaceAll(":", "-")}.ndjson.gz`);
// Never over an existing file: a tape holds message text, and only a file this run creates is sure to be private (0600).
for (const p of [out, `${out}.json`]) {
  if (existsSync(p)) {
    console.error(`record-source-tape: ${p} exists; name a new --out`);
    process.exit(2);
  }
}
const dir = new URL(`../modules/${values.module}`, import.meta.url).pathname;
const r = await runPorted({ dir, source: values.source, account: values.account, tape: { record: out }, now, credential: { [values.header]: auth }, timeoutMs: 30 * 60_000 });
writeFileSync(`${out}.json`, JSON.stringify({ module: values.module, source: values.source, account: values.account, now: now.toISOString() }), { mode: 0o600, flag: "wx" });
console.log(JSON.stringify({ tape: out, now: now.toISOString(), counts: counts(r.output) }));
