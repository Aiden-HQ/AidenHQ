import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { APPS_REGISTRY, GATE_ACCOUNTS } from "./apps.ts";
import { jsonFiles, readOnlySqlite, sqliteFiles, withSqlite } from "./legacy.ts";
import { DRAINED, JSON_STATE, STORE_PREFIXES, STORES } from "./map.ts";
import { RUN_DAYS } from "./runs.ts";
import { unownedModules } from "./census.ts";
import { INSTANCE_REPO, INSTANCE_SHA } from "./local-modules.ts";
import { ENV_REPO_SETTINGS, instanceDir, legacyEnv } from "./settings.ts";
import { STORAGE } from "./tasks.ts";
import { LEGACY_VAPID } from "./vault.ts";
import { log } from "../kinds/index.ts";

// `aidenhq import --stage-copy`: what the import reads, copied out of the legacy checkout by legacy's own user (the held
// kernel runs as another uid and cannot read legacy's private stores). Each SQLite store is a consistent snapshot (`vacuum
// into`, through its WAL), so a store a live writer still holds copies whole. The copy carries legacy's layout, so every
// import step reads it as it would read the checkout.

const DAY = 86_400_000;
/** Files the import steps read by path, relative to the legacy root. */
const FILES = ["data/kernel/auth/auth.secret", "data/applied-product", LEGACY_VAPID, "config/paperclip.yaml", "config/grants/grants.json", "config/modules.json", APPS_REGISTRY, GATE_ACCOUNTS];
/** Folders the import steps read whole: the agents' memory files and Paperclip's attachments. */
const DIRS = ["data/kernel/memory", STORAGE];

/** Only a store the map names is read: one it drops whole (Paperclip's runtime homes) is not, and one it does not name is archived. */
const read = (rel: string) => {
  if (rel in STORES) return true;
  const whole = STORE_PREFIXES.find((p) => rel.startsWith(p.prefix))?.fate;
  return whole?.fate === "module" || whole?.fate === "import";
};

function copy(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

/** `instanceSha`: the instance commit the cutover verb pins the local modules at (local-modules.ts); their files are copied as they are there. */
type CopyOpts = { from: string; to: string; logsFrom?: string; logsTo?: string; notesFrom?: string; now: Date; instanceSha?: string };

/** The owner's profile and standing decisions in the instance repository (the settings step's `owner_profile`). */
const PROFILE = "owner/profile.md";
const MEETINGS_STORE = "data/modules/meetings/ops-mcp/state.sqlite";
/** Where the meetings importer reads the notes the owner edited by hand (map.ts `JSON_STATE`). */
export const EDITED_NOTES = "data/modules/meetings/notes/state.json";
const NOTE_MAX = 20_000_000;

/**
 * The notes of the legacy notes vault that the owner changed since the legacy module generated them (the file's hash is not the
 * `canonical_note_hash` its meeting recorded, or it recorded none: legacy adopted a note already in the vault and left it as written), by vault path, written beside the staged copy for the meetings importer. A path
 * that leaves the vault (a `..` or a link out of it) is never read. Answers how many it kept.
 */
function copyEditedNotes(stagedStore: string, vault: string, to: string): number {
  const root = realpathSync(vault);
  const db = readOnlySqlite(stagedStore);
  let rows: { canonical_note_path: string; canonical_note_hash: string | null }[];
  try {
    rows = z.array(z.object({ canonical_note_path: z.string(), canonical_note_hash: z.string().nullable() })).parse(db.prepare("select canonical_note_path, canonical_note_hash from meetings where canonical_note_path is not null").all());
  } finally {
    db.close();
  }
  const kept: Record<string, string> = {};
  for (const r of rows) {
    const file = join(root, r.canonical_note_path);
    if (!existsSync(file)) continue;
    const real = realpathSync(file);
    if (real !== root && !real.startsWith(root + sep)) continue;
    const st = statSync(real);
    if (!st.isFile()) continue;
    // Too large to carry in one state file: said, never dropped quietly (the importer renders that meeting's note instead).
    if (st.size > NOTE_MAX) {
      log("error", "stage-copy", `the note ${r.canonical_note_path} is over ${NOTE_MAX} bytes and is not carried: its hand edits, if any, are not kept`);
      continue;
    }
    const text = readFileSync(real, "utf8");
    if (createHash("sha256").update(text).digest("hex") !== r.canonical_note_hash) kept[r.canonical_note_path] = text;
  }
  // A retried copy replaces what an earlier one left: a note since reverted is no longer an edit.
  rmSync(join(to, EDITED_NOTES), { force: true });
  if (!Object.keys(kept).length) return 0;
  mkdirSync(dirname(join(to, EDITED_NOTES)), { recursive: true });
  writeFileSync(join(to, EDITED_NOTES), JSON.stringify(kept));
  return Object.keys(kept).length;
}

type Staged = { stores: number; files: number; logs: number; notes: number };

// The copy holds legacy's private stores: nothing in it is readable by anyone but its owner (the verb hands it to the kernel).
// The mask is the copy's alone: left on, it would make every directory the process makes afterwards (a test worker's fixtures) 0700.
/** The instance repository as owner/name, from its `origin` remote's address (`https://host/owner/name(.git)` or
 * `git@host:owner/name(.git)`), when legacy's `.env` names none; undefined for a remote that is a local path. */
function remoteRepo(instance: string): string | undefined {
  const r = Bun.spawnSync(["git", "-C", instance, "remote", "get-url", "origin"], { stdin: "ignore" });
  const url = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  const m = /^(?:[a-z+]+:\/\/[^/]+\/|[^@/\s]+@[^:/\s]+:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export async function stageCopy(o: CopyOpts): Promise<Staged> {
  const prior = process.umask(0o077);
  try {
    return await copyStaged(o);
  } finally {
    process.umask(prior);
  }
}

async function copyStaged(o: CopyOpts): Promise<Staged> {
  // A copy that lands in (or holds) the checkout would replace legacy's own stores: refuse before touching anything.
  const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
  for (const [a, b] of [[o.to, o.from], [o.from, o.to], ...(o.logsTo && o.logsFrom ? [[o.logsTo, o.logsFrom], [o.logsTo, o.from]] : [])] as const)
    if (inside(resolve(a), resolve(b))) throw new Error(`the copy's destination ${a} overlaps ${b}`);
  const out = { stores: 0, files: 0, logs: 0, notes: 0 };
  // A module folder no official module owns is archived, never staged: its service may have written files legacy's user cannot read.
  const unowned = unownedModules(o.from);
  const skip = (d: string) => unowned.includes(d);
  for (const rel of sqliteFiles(o.from, skip).filter(read)) {
    const to = join(o.to, rel);
    mkdirSync(dirname(to), { recursive: true });
    // A retried copy replaces what an interrupted one left (`vacuum into` refuses an existing file).
    rmSync(to, { force: true });
    const db = readOnlySqlite(join(o.from, rel));
    try {
      db.exec(`vacuum into '${to.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
    out.stores++;
  }
  // The notes vault's hand edits, read from the staged copy of the meetings store (the legacy store is never opened twice).
  rmSync(join(o.to, EDITED_NOTES), { force: true });
  if (o.notesFrom && existsSync(join(o.to, MEETINGS_STORE))) out.notes = copyEditedNotes(join(o.to, MEETINGS_STORE), o.notesFrom, o.to);
  // The JSON state the map names (a module's own, or what an import step reads), and the event queues verification checks are
  // empty; the rest is dropped or copied by its own step.
  for (const rel of [...jsonFiles(o.from, skip).filter((f) => f in JSON_STATE || f in DRAINED), ...FILES]) {
    if (!existsSync(join(o.from, rel))) continue;
    copy(join(o.from, rel), join(o.to, rel));
    out.files++;
  }
  // Each legacy module's definition: the grants step reads which tools a connection offered then (a tool the core added since is not one the
  // owner's old list left out).
  for (const m of existsSync(join(o.from, "modules")) ? readdirSync(join(o.from, "modules")) : []) {
    const rel = join("modules", m, "module.yaml");
    if (!skip(m) && existsSync(join(o.from, rel))) copy(join(o.from, rel), join(o.to, rel));
  }
  for (const rel of DIRS) {
    if (!existsSync(join(o.from, rel))) continue;
    cpSync(join(o.from, rel), join(o.to, rel), { recursive: true });
    out.files++;
  }
  // The instance checkout's files the settings step reads, under the copy's own `instance` folder: instance.yaml, apps.yaml and the
  // owner's profile (`owner/profile.md`: staged below, from the pinned commit or as it is). A profile the checkout has and the copy
  // cannot read fails the copy; verification's `profile` check reads what is staged.
  const instance = instanceDir(o.from);
  // The local modules' pin: the commit they are staged at, and the repository when only the checkout's remote names it.
  const local: string[] = [];
  if (instance) {
    // apps.yaml declares local modules' apps: with a pinned commit it comes from that commit, beside the modules.
    for (const f of o.instanceSha ? ["instance.yaml"] : ["instance.yaml", "apps.yaml"]) if (existsSync(join(instance, f))) copy(join(instance, f), join(o.to, "instance", f));
    // Legacy's .env may name no instance repository: its checkout's origin remote does.
    const remote = legacyEnv(o.from, INSTANCE_REPO) ? undefined : remoteRepo(instance);
    if (remote) local.push(`${INSTANCE_REPO}=${remote}`);
    // The local modules and the agents' instance rules exactly as the pinned commit holds them (never the working tree's edits).
    if (o.instanceSha) {
      if (!/^[0-9a-f]{40}$/.test(o.instanceSha)) throw new Error(`--instance-sha ${o.instanceSha} is not a 40-character sha`);
      rmSync(join(o.to, "instance", "modules"), { recursive: true, force: true });
      rmSync(join(o.to, "instance", "agents"), { recursive: true, force: true });
      rmSync(join(o.to, "instance", "apps.yaml"), { force: true });
      rmSync(join(o.to, "instance", "owner"), { recursive: true, force: true });
      mkdirSync(join(o.to, "instance"), { recursive: true });
      // A commit git can't read here (its objects out of reach) fails the copy: it is never staged as an instance without modules.
      const commit = Bun.spawnSync(["git", "-C", instance, "cat-file", "-e", `${o.instanceSha}^{commit}`], { stdin: "ignore" });
      if (commit.exitCode !== 0) throw new Error(`the instance checkout can't read commit ${o.instanceSha.slice(0, 12)}: ${commit.stderr.toString().trim().slice(0, 300)}`);
      const paths = ["modules", "agents", "apps.yaml", PROFILE].filter((p) => Bun.spawnSync(["git", "-C", instance, "cat-file", "-e", `${o.instanceSha}:${p}`]).exitCode === 0);
      if (paths.length) {
        const tar = Bun.spawnSync(["git", "-C", instance, "archive", "--format=tar", o.instanceSha, "--", ...paths]);
        if (tar.exitCode !== 0) throw new Error(`reading the instance at ${o.instanceSha.slice(0, 12)} failed: ${tar.stderr.toString().trim().slice(0, 300)}`);
        const x = Bun.spawnSync(["tar", "-x", "-C", join(o.to, "instance")], { stdin: tar.stdout });
        if (x.exitCode !== 0) throw new Error(`unpacking the instance at ${o.instanceSha.slice(0, 12)} failed: ${x.stderr.toString().trim().slice(0, 300)}`);
      }
      // `git archive` honours attributes (export-ignore): a profile the commit holds must be in the stage, or the copy fails.
      if (paths.includes(PROFILE) && !existsSync(join(o.to, "instance", PROFILE))) throw new Error(`${PROFILE} is in the instance commit ${o.instanceSha.slice(0, 12)} but could not be staged`);
      local.push(`${INSTANCE_SHA}=${o.instanceSha}`);
    } else {
      // No commit to read them at (the checkout is not under git): as they are, so the import names each one it cannot pin.
      for (const d of ["modules", "agents"]) if (existsSync(join(instance, d))) cpSync(join(instance, d), join(o.to, "instance", d), { recursive: true, verbatimSymlinks: true });
      if (existsSync(join(instance, PROFILE))) copy(join(instance, PROFILE), join(o.to, "instance", PROFILE));
    }
  }
  // The staged `.env` holds only what the import reads: the instance folder, the repositories legacy's kernel named and the board's
  // address its sign-in callbacks were built on (not secrets).
  const env = [...(instance ? ["AIDENHQ_INSTANCE_DIR=instance"] : []), ...[...ENV_REPO_SETTINGS.map(([, name]) => name), "BOARD_LAN_URL"].flatMap((name) => { const v = legacyEnv(o.from, name); return v ? [`${name}=${v}`] : []; }), ...local];
  rmSync(join(o.to, ".env"), { force: true });
  if (env.length) writeFileSync(join(o.to, ".env"), `${env.join("\n")}\n`);
  // The runner log of every job in the run-history window (a day more, so a job at the edge still finds its log). A log
  // already copied at the same size is kept: an earlier stage's copy is reused.
  if (o.logsFrom && o.logsTo) {
    const since = o.now.getTime() - (RUN_DAYS + 1) * DAY;
    const logs = await withSqlite(o.from, ["data/kernel/kernel.db"], async (dbs) => dbs.get("data/kernel/kernel.db")?.rows(z.object({ log: z.string() }), "select log from jobs where at >= ?", since) ?? []);
    mkdirSync(o.logsTo, { recursive: true });
    for (const { log } of logs.filter((l) => l.log)) {
      const from = join(o.logsFrom, basename(log));
      const to = join(o.logsTo, basename(log));
      if (!existsSync(from)) continue;
      if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
      copyFileSync(from, to);
      out.logs++;
    }
  }
  return out;
}
