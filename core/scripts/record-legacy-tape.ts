// Records a vendor tape for a ported source that reads through its connection's tools, from the LIVE legacy instance's
// connection: the source runs here, through the real runner, and each tool read goes over ssh to scripts/legacy-read-relay.mjs on
// the legacy server, which sends it through the legacy kernel's proxy as the legacy module that already makes that read. Only a
// tool the connection tags `read` is sent; the credential stays on the server. The tape (real message text) stays outside every
// repo, beside a `.json` that holds its clock and a text-free summary of what the run wrote, which the replay must equal.
//
//   AIDENHQ_LEGACY_SSH="ssh -i <key> <user>@<server>" DATABASE_URL=<scratch pg> \
//     bun scripts/record-legacy-tape.ts --module linear [--days 7] [--max 1000] [--setting key=value ...]
//
// A recording whose passes did not all end clean is not written: the run's failure is printed (and the exit is non-zero).
import type { SourceImpl } from "@aidenhq/core-sdk";
import { hubspot } from "../modules/hubspot/src/source.ts";
import { jira } from "../modules/jira/src/source.ts";
import { linear } from "../modules/linear/src/source.ts";
import { notion } from "../modules/notion/src/source.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { openTape, withToolTape, type ToolRead } from "../src/sources/index.ts";
import { clean, tapeRun, type Meta } from "../test/fixtures/vendor-tapes.ts";

// The sources that poll through their connection's tools, each on the recording's clock (as its port suite builds it). Telegram and
// WhatsApp read their own adapter's feed, which no legacy connection offers.
const SOURCES: Record<string, (now: () => Date) => SourceImpl> = { linear, notion, jira: (now) => jira({ now }), hubspot: (now) => hubspot({ now }) };

const { values } = parseArgs({ options: { module: { type: "string" }, days: { type: "string", default: "7" }, max: { type: "string", default: "1000" }, setting: { type: "string", multiple: true, default: [] }, out: { type: "string" } } });
const module = values.module;
const target = process.env.AIDENHQ_LEGACY_SSH;
const impl = module ? SOURCES[module] : undefined;
if (!module || !impl || !target) {
  console.error(`usage: AIDENHQ_LEGACY_SSH="ssh <args> <host>" bun scripts/record-legacy-tape.ts --module <${Object.keys(SOURCES).join("|")}> [--days <history days>] [--max <reads>] [--setting key=value ...] [--out <dir>]`);
  process.exit(2);
}
const count = z.coerce.number().int().positive();
const historyDays = count.parse(values.days);
const max = count.parse(values.max);
const settings = Object.fromEntries(values.setting.map((kv) => z.tuple([z.string(), z.string()]).parse(kv.match(/^([^=]+)=(.*)$/s)?.slice(1))));
const dir = new URL(`../modules/${module}/`, import.meta.url).pathname;
const manifest = z.object({ sources: z.record(z.string(), z.object({ connection: z.string() })) }).parse(parse(readFileSync(join(dir, "manifest.yaml"), "utf8")));
const connection = manifest.sources[module]?.connection;
if (!connection) throw new Error(`module ${module} declares no source ${module}`);

const at = new Date();
const out = join(values.out ?? join(homedir(), "Development/Aiden/.private/core-rebuild-fixtures/tapes", module), `${at.toISOString().replaceAll(":", "-")}.tools.ndjson.gz`);
if (existsSync(out)) throw new Error(`${out} exists`);

// The relay, sent to the server as its program text: nothing is installed or written there.
const relay = readFileSync(new URL("./legacy-read-relay.mjs", import.meta.url), "utf8");
const proc = Bun.spawn([...target.split(" "), `node --input-type=module -e "$(echo ${Buffer.from(relay).toString("base64")} | base64 -d)" ${max}`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const waiting = new Map<number, { resolve(answer: unknown): void; reject(err: Error): void }>();
// Set once the relay is gone (or answered something unreadable): every read waiting, and every later one, fails with it.
let gone: Error | undefined;
const fail = (err: Error) => {
  gone ??= err;
  for (const w of waiting.values()) w.reject(gone);
  waiting.clear();
};
void (async () => {
  let held = "";
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (held + chunk).split("\n");
    held = lines.pop() ?? "";
    for (const l of lines.filter((x) => x.trim())) {
      const m = z.object({ id: z.number(), answer: z.unknown() }).parse(JSON.parse(l));
      waiting.get(m.id)?.resolve(m.answer);
      waiting.delete(m.id);
    }
  }
  fail(new Error(`the relay ended (exit ${await proc.exited})`));
})().catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
let ids = 0;
let reads = 0;
// Reads the relay refused (not a read, not granted, or past the cap): a source may catch one and still end clean, so a recording
// holding any is not written.
let refused = 0;
// Reads the relay sent, per tool: where a recording's budget went.
const perTool = new Map<string, number>();
// Why the relay refused them (its own words, never a vendor's): each reason once.
const refusals = new Set<string>();
const live: ToolRead = (c, tool, args) =>
  new Promise((resolve, reject) => {
    if (gone) return reject(gone);
    const id = ++ids;
    reads++;
    waiting.set(id, {
      resolve(answer) {
        const r = z.object({ kind: z.literal("refused"), why: z.string() }).safeParse(answer);
        if (r.success) {
          refused++;
          refusals.add(r.data.why);
        } else perTool.set(tool, (perTool.get(tool) ?? 0) + 1);
        resolve(answer);
      },
      reject,
    });
    proc.stdin.write(`${JSON.stringify({ id, connection: c, tool, args })}\n`);
  });

const tape = openTape({ record: out });
try {
  const summary = await tapeRun({ module, connection, impl, tools: withToolTape(live, tape), at, historyDays, settings, settleMs: 30 * 60_000 });
  if (refused > 0) {
    console.error(`record-legacy-tape: not written; the relay refused ${refused} read(s) (not a granted read, or past --max): ${[...refusals].join("; ")}; reads per tool: ${JSON.stringify(Object.fromEntries(perTool))}`);
    process.exitCode = 1;
  } else if (!clean(summary)) {
    // The vendor's error text can name the instance's own sites: it goes to the private folder, the terminal gets the scopes.
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(`${out}.failed.json`, JSON.stringify(summary.scopes, null, 2), { mode: 0o600, flag: "wx" });
    console.error(`record-legacy-tape: not written; failed scopes: ${summary.scopes.filter((s) => !clean({ ...summary, scopes: [s] })).map((s) => s.scope).join(", ")} (details: ${out}.failed.json)`);
    process.exitCode = 1;
  } else {
    tape.close();
    const meta: Meta = { module, connection, at: at.toISOString(), historyDays, settings, summary };
    writeFileSync(`${out}.json`, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
    // Aggregates only: the tape and its meta stay in the private folder.
    console.log(JSON.stringify({ tape: out, reads, tables: Object.fromEntries(Object.entries(summary.tables).map(([k, v]) => [k, v.rows])), events: summary.events.count, scopes: summary.scopes.map((s) => `${s.scope}:${s.state}`) }));
  }
} finally {
  proc.stdin.end();
  proc.kill();
}
