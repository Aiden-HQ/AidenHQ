import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { JSON_STATE, STORE_PREFIXES, STORES, storeCensus } from "../../src/cutover/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";

// Every legacy store our instance holds, by path and table only (no data): the SQLite stores and their tables are legacy-mini's
// `schema.json`, and `files.json` lists every JSON file and every other SQLite file under its data/ (both printed read-only from the
// host). A store, table or file the map does not name, or one it hands to a module whose manifest declares no `legacy_import` for it,
// fails here instead of at the cutover's `checked` step.
const FILES = z.object({ json: z.array(z.string()), sqlite: z.array(z.string()) }).parse(JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/legacy-mini/files.json"), "utf8")));

const modules = join(import.meta.dirname, "../../modules");
/** Each core module's declared legacy files, read from its manifest as the release's own `checked` step reads them. */
const declared = new Map(
  readdirSync(modules)
    .filter((m) => existsSync(join(modules, m, "manifest.yaml")))
    .map((m) => {
      const manifest = Bun.YAML.parse(readFileSync(join(modules, m, "manifest.yaml"), "utf8")) as { name?: string; legacy_import?: { files?: string[] } };
      return [manifest.name ?? m, manifest.legacy_import?.files] as const;
    }),
);

let mini: LegacyMini | undefined;
afterEach(() => {
  mini?.close();
  mini = undefined;
});

test("the census over every legacy store we know finds nothing unmapped or undeclared", () => {
  mini = buildLegacyMini();
  for (const rel of FILES.json) {
    mkdirSync(dirname(join(mini.root, rel)), { recursive: true });
    // The event queues the census reads hold their empty shape; any other file's contents are never read.
    writeFileSync(join(mini.root, rel), rel.endsWith("feed.json") ? '{"outbox":[]}' : rel.endsWith("outbox.json") ? "[]" : "{}");
  }
  // Stores whose schema is not legacy's own (Grafana's, the scanner's, test fixtures inside an app's checkout): an empty store each.
  for (const rel of FILES.sqlite) {
    mkdirSync(dirname(join(mini.root, rel)), { recursive: true });
    const db = new DatabaseSync(join(mini.root, rel));
    db.exec("create table t (x)");
    db.close();
  }
  expect(storeCensus(mini.root, { declares: (m) => declared.get(m) }).unclassified).toEqual([]);
});

test("every module the map hands a legacy store to is a core module", () => {
  const fates = [...Object.values(STORES).flatMap((t) => Object.values(t)), ...Object.values(JSON_STATE), ...STORE_PREFIXES.map((p) => p.fate)];
  const owners = new Set(fates.flatMap((f) => (f.fate === "module" ? [f.module] : [])));
  expect([...owners].filter((m) => !declared.has(m))).toEqual([]);
});

test("a queue of events legacy has not delivered stops the census until it is empty", () => {
  mini = buildLegacyMini({ stores: [] });
  const outbox = "data/apps-mcp/event-outbox.json";
  mkdirSync(dirname(join(mini.root, outbox)), { recursive: true });
  writeFileSync(join(mini.root, outbox), JSON.stringify([{ kind: "app.deployed" }]));
  expect(storeCensus(mini.root).unclassified).toEqual([{ store: outbox, table: "*", why: expect.stringContaining("holds 1 event(s)") }]);
  expect(storeCensus(mini.root).obligations).toEqual([{ store: outbox, state: "outbox", count: 1 }]);
  // A file that is not the queue legacy writes there is never read as empty.
  writeFileSync(join(mini.root, outbox), "{}");
  expect(storeCensus(mini.root).unclassified).toEqual([{ store: outbox, table: "*", why: expect.stringContaining("not the queue") }]);
  writeFileSync(join(mini.root, outbox), "[]");
  expect(storeCensus(mini.root).unclassified).toEqual([]);
});
