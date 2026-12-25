import { ERR, isMap, type HostApi } from "@aidenhq/core-sdk";

// Marketplace advisories: notify, never update. Each saved marketplace's head
// `advisories.json` is read by the kernel; an installed module is affected when its pinned commit descends from an
// `affected` commit and not from `fixed`.
const SHA = /^[0-9a-f]{40}$/;
const SEVERITIES = ["low", "medium", "high", "critical"];
type Advisory = { id: string; module: string; affected: string[]; fixed?: string; severity: string; summary: string; url?: string };
type Read = { marketplace: string; installed: Record<string, string>; file: string | null; absent?: boolean; unread?: string };

const str = (v: unknown): v is string => typeof v === "string";
// One advisory as the file must hold it, else undefined (the whole file is then malformed).
function advisory(v: unknown): Advisory | undefined {
  if (!isMap(v)) return undefined;
  const { id, module, affected, fixed, severity, summary, url } = v;
  if (!str(id) || !/^[A-Za-z0-9._-]{1,80}$/.test(id) || !str(module) || !str(summary) || !summary || !str(severity) || !SEVERITIES.includes(severity)) return undefined;
  if (!Array.isArray(affected) || !affected.length || !affected.every((c) => str(c) && SHA.test(c))) return undefined;
  if (fixed !== undefined && !(str(fixed) && SHA.test(fixed))) return undefined;
  if (url !== undefined && !str(url)) return undefined;
  return { id, module, affected: affected.filter(str), summary, severity, ...(str(fixed) ? { fixed } : {}), ...(str(url) ? { url } : {}) };
}
function parseFile(text: string): Advisory[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isMap(raw) || !Array.isArray(raw.advisories)) return undefined;
  const list = raw.advisories.map(advisory);
  const ok = list.filter((a) => a !== undefined);
  // An id twice is a malformed file, as a broken entry is: the marketplace reads as unread and keeps its rows.
  return ok.length === list.length && new Set(ok.map((a) => a.id)).size === ok.length ? ok : undefined;
}
// The kernel's answer to advisories.read, checked like any input.
function readsOf(v: unknown): Read[] {
  if (!Array.isArray(v)) throw new Error("advisories.read answered no list");
  return v.map((r) => {
    if (!isMap(r) || !str(r.marketplace) || !isMap(r.installed) || !(r.file === null || str(r.file))) throw new Error("advisories.read answered a malformed entry");
    const installed = Object.fromEntries(Object.entries(r.installed).filter((e): e is [string, string] => str(e[1])));
    return { marketplace: r.marketplace, installed, file: r.file, ...(r.absent === true ? { absent: true } : {}), ...(str(r.unread) ? { unread: r.unread } : {}) };
  });
}
type Open = { id: string; marketplace: string; module: string; severity: string; fixed: string; summary: string; url: string };

// Untrusted text on one line, without control or format characters, short.
const line = (s: string) => s.replace(/[\p{Cc}\p{Cf}`]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300);
// An https link of characters that can't carry markup, else none.
const link = (u: string | undefined) => {
  if (!u || !URL.canParse(u)) return "";
  const href = new URL(u).href;
  return href.length <= 500 && /^https:\/\/[A-Za-z0-9.~:/?#@!$&+,;=%_-]+$/.test(href) ? href : "";
};

// The advisories of one marketplace's file that affect a module installed from it.
async function affecting(ctx: HostApi, r: Read, file: Advisory[]): Promise<Open[]> {
  const found: Open[] = [];
  for (const a of file) {
    const sha = r.installed[a.module];
    if (!sha) continue;
    const descends = async (commit: string) => (await ctx.host("marketplace.ancestor", { marketplace: r.marketplace, commit, of: sha })) === true;
    let affected = false;
    for (const c of a.affected) if (!affected) affected = await descends(c);
    if (!affected || (a.fixed && (await descends(a.fixed)))) continue;
    // Ids are namespaced by marketplace, so one can't shadow another's advisory or its notice.
    found.push({ id: `${r.marketplace}:${a.id}`, marketplace: r.marketplace, module: a.module, severity: a.severity, fixed: a.fixed ?? "", summary: line(a.summary), url: link(a.url) });
  }
  return found;
}

export async function open(ctx: HostApi): Promise<Open[]> {
  const { rows } = await ctx.db.query("select id, marketplace, module, severity, fixed, summary, url from advisories order by id");
  return rows.map((r) => ({ id: String(r.id), marketplace: String(r.marketplace), module: String(r.module), severity: String(r.severity), fixed: String(r.fixed), summary: String(r.summary), url: String(r.url) }));
}

async function tell(ctx: HostApi, o: Open): Promise<void> {
  const kind: "alert" | "info" = o.severity === "high" || o.severity === "critical" ? "alert" : "info";
  const options = { key: `advisory:${o.id}`, kind };
  const fix = "The fix is an ordinary update to a newer pin; nothing changed on its own.";
  const url = o.url ? ` ${o.url}` : "";
  // Marketplace summaries are untrusted text, so a refused notice still goes out without the summary.
  try {
    await ctx.notify(`Advisory ${o.id} (${o.severity}) affects the installed ${o.module}: ${o.summary}${url}. ${fix}`.slice(0, 4000), options);
  } catch (err) {
    const personTextRefusal = err instanceof Error && "code" in err && err.code === ERR.refused && err.message.startsWith("text may not go out as written:");
    if (!personTextRefusal) throw err;
    const where = o.url ? `; see ${o.url}` : "";
    await ctx.notify(`Advisory ${o.id} (${o.severity}) affects the installed ${o.module}. Its marketplace summary could not be shown here${where}. ${fix}`.slice(0, 4000), options);
  }
}

/** Reads every marketplace again, keeps the rows of one it couldn't read, and tells the owner once of each new advisory. */
export async function check(ctx: HostApi): Promise<{ open: string[]; unread: string[] }> {
  const reads = readsOf(await ctx.host("advisories.read", {}));
  const fresh = new Map<string, Open[]>();
  const unread: string[] = [];
  for (const r of reads) {
    const file = r.absent ? [] : r.file === null ? undefined : parseFile(r.file);
    if (!file) {
      unread.push(`${r.marketplace}: ${r.unread ?? "its advisories.json is malformed"}`);
      continue;
    }
    try {
      fresh.set(r.marketplace, await affecting(ctx, r, file));
    } catch (err) {
      unread.push(`${r.marketplace}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await ctx.db.tx(async (q) => {
    // Two checks at once refresh one after the other.
    await q.query("lock table advisories in share row exclusive mode");
    for (const [market, list] of fresh) {
      await q.query("delete from advisories where marketplace = $1", [market]);
      for (const o of list) await q.query("insert into advisories (id, marketplace, module, severity, fixed, summary, url) values ($1, $2, $3, $4, $5, $6, $7)", [o.id, o.marketplace, o.module, o.severity, o.fixed, o.summary, o.url]);
    }
    // A marketplace no longer saved leaves no advisory behind.
    await q.query("delete from advisories where not (marketplace = any($1))", [reads.map((r) => r.marketplace)]);
  });
  // Told once per advisory, for good: the library's own record says who was told, kept past the event log's retention.
  // Each advisory is told and recorded in its own turn on that record, so two checks never both tell and a timeout keeps
  // what was already sent; one that can't be sent is left unrecorded and sent next check. A check that stops after a send
  // and before its commit tells that one again.
  for (const o of [...fresh.values()].flat()) {
    await ctx.db
      .tx(async (q) => {
        await q.query("lock table advisory_notices in share row exclusive mode");
        if ((await q.query("select 1 from advisory_notices where id = $1", [o.id])).rowCount) return;
        // The advisory's id is the notice key, so a retry on the same task records nothing new; a high or critical one is
        // an alert. The table above is what keeps it to one telling, ever.
        await tell(ctx, o);
        await q.query("insert into advisory_notices (id) values ($1)", [o.id]);
      })
      .catch((err: unknown) => unread.push(`${o.id}: the owner could not be told (${err instanceof Error ? err.message : String(err)}); the next check tries again`));
  }
  return { open: (await open(ctx)).map((o) => o.id), unread };
}

