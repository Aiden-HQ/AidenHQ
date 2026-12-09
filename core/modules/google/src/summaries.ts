import { isMap, z, type HostApi } from "@aidenhq/core-sdk";

// Docs and Slides summaries, kept in the module's own schema: the doc-summaries routine reads new or changed files and
// saves a short summary of each with `doc_summary_save`; `doc_summaries` reads them back (the `summaries` view).
export const SUMMARIES = "google_docs";

const SUMMARY_MAX = 2000;
const Save = z.strictObject({
  file_id: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/),
  account: z.string().min(1).max(200),
  title: z.string().max(300),
  mime: z.enum(["application/vnd.google-apps.document", "application/vnd.google-apps.presentation"]),
  revision: z.iso.datetime({ offset: true }).describe("the file's modifiedTime as Drive listed it"),
  summary: z.string().trim().min(1).max(SUMMARY_MAX),
});
const List = z.strictObject({ file_ids: z.array(z.string()).min(1).max(100).optional(), before: z.string().max(300).optional() });
// A whole reply stays within the ~8,000-character tool reply budget, cursor included ([R:design.small-replies]).
const PAGE_CHARS = 7_000;
const CURSOR = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?)\|([A-Za-z0-9_-]{10,200})$/;
const PAGE_ROWS = 50;

const DOC = "application/vnd.google-apps.document";
const DECK = "application/vnd.google-apps.presentation";
const LOOK_BACK_MS = 2 * 86_400_000;
// An edit in progress waits until the document is quiet.
const QUIET_MS = 3 * 3_600_000;
const DUE_MAX = 20;
const LIST_PAGES = 50;
const Listed = z.object({ id: z.string(), name: z.string().optional(), mimeType: z.string().optional(), modifiedTime: z.string().optional(), version: z.string().optional(), account: z.string().optional() }).loose();

/**
 * `drive_list_recent_files` through the kernel as the calling agent: every page of every connected account, as one list. An
 * account that fails is named in `failed` and the others still count; all failing is an error.
 */
async function listRecent(ctx: HostApi, since: string): Promise<{ files: z.infer<typeof Listed>[]; failed: { account: string; why: string }[] }> {
  const files: z.infer<typeof Listed>[] = [];
  const failed: { account: string; why: string }[] = [];
  let answered = 0;
  // A follow-up of one account that fails (its answer asked for again, or its next page) is that account's failure only.
  const follow = async (account: string | undefined, page_token: string | undefined, depth: number): Promise<void> => {
    try {
      await read(account, page_token, depth + 1);
    } catch (err) {
      failed.push({ account: account ?? "an account", why: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
    }
  };
  const read = async (account: string | undefined, page_token: string | undefined, depth: number): Promise<void> => {
    if (depth > LIST_PAGES) throw new Error(`Drive listed more than ${LIST_PAGES} pages of recent files`);
    const r = await ctx.tools.call("google_workspace", "drive_list_recent_files", { since, max_results: 1000, ...(account ? { account } : {}), ...(page_token ? { page_token } : {}) });
    if (!isMap(r) || r.kind !== "ok") throw new Error(`Drive${account ? ` (${account})` : ""}: ${isMap(r) ? String(r.why ?? r.error ?? r.kind) : "no answer"}`);
    const body: unknown = typeof r.result === "string" ? JSON.parse(r.result) : r.result;
    // With several accounts connected and none named, each answers its own entry: `{ account, result }`, `{ account, error }`, or
    // `{ account, more }` when its answer did not fit beside the others (asked again with the account named).
    const answers = isMap(body) && Array.isArray(body.accounts) ? body.accounts : [{ result: body }];
    for (const entry of answers) {
      if (!isMap(entry)) continue;
      const name = typeof entry.account === "string" ? entry.account : account;
      if ("error" in entry) {
        failed.push({ account: name ?? "an account", why: String(entry.error).slice(0, 300) });
        continue;
      }
      if (!isMap(entry.result) && typeof entry.more === "string" && name) {
        await follow(name, undefined, depth);
        continue;
      }
      answered++;
      const a = isMap(entry.result) ? entry.result : {};
      for (const f of Array.isArray(a.files) ? a.files : []) {
        const row = Listed.safeParse(f);
        if (row.success) files.push({ ...row.data, ...(row.data.account || !name ? {} : { account: name }) });
      }
      if (typeof a.next_page_token === "string") await follow(name, a.next_page_token, depth);
    }
  };
  await read(undefined, undefined, 0);
  if (!answered && failed.length) throw new Error(`Drive: ${failed.map((f) => `${f.account}: ${f.why}`).join("; ")}`);
  return { files, failed };
}

export const summaryTools = {
  doc_summaries_due: {
    description: `The Docs and Slides that need a summary now: changed in the last 2 days, quiet for 3 hours, and not summarised at their current revision, oldest change first (at most ${DUE_MAX}). Each row has \`file_id\`, \`account\`, \`title\`, \`mime\`, \`revision\` (pass it to doc_summary_save) and \`version\` (pass it to drive_read_file as \`expect_version\`); \`more\` counts those waiting beyond the list, and \`accounts_failed\` names an account Drive would not list.`,
    input: z.strictObject({}),
    run: async (_a: Record<string, never>, ctx: HostApi) => {
      const now = Date.now();
      const recent = await listRecent(ctx, new Date(now - LOOK_BACK_MS).toISOString());
      const listed = recent.files.filter((f) => (f.mimeType === DOC || f.mimeType === DECK) && f.modifiedTime !== undefined && now - Date.parse(f.modifiedTime) >= QUIET_MS);
      const { rows } = listed.length ? await ctx.db.query("select file_id, to_char(revision at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as revision from summaries where file_id = any($1)", [listed.map((f) => f.id)]) : { rows: [] };
      const saved = new Map(rows.map((r) => [String(r.file_id), Date.parse(String(r.revision))]));
      const due = listed
        .filter((f) => !((saved.get(f.id) ?? -Infinity) >= Date.parse(f.modifiedTime ?? "")))
        .sort((a, b) => Date.parse(a.modifiedTime ?? "") - Date.parse(b.modifiedTime ?? ""));
      return {
        files: due.slice(0, DUE_MAX).map((f) => ({ file_id: f.id, account: f.account ?? null, title: f.name ?? "", mime: f.mimeType, revision: f.modifiedTime, ...(f.version ? { version: f.version } : {}) })),
        more: Math.max(0, due.length - DUE_MAX),
        ...(recent.failed.length ? { accounts_failed: recent.failed } : {}),
      };
    },
  },
  doc_summaries: {
    description: `The saved summaries of Docs and Slides (a pointer for finding a document, never evidence). With \`file_ids\` (up to 100): only which revision each of those files was summarised at, to see what is new. Otherwise the summaries themselves, a page at a time, newest first; pass a reply's \`next_before\` as \`before\` for the next older page.`,
    input: List,
    run: async (a: z.infer<typeof List>, ctx: HostApi) => {
      if (a.file_ids) {
        const { rows } = await ctx.db.query("select file_id, revision from summaries where file_id = any($1)", [a.file_ids]);
        return { revisions: rows };
      }
      // The cursor is the last row's exact time (as Postgres wrote it) and id, so rows saved together are never skipped.
      const cursor = a.before === undefined ? undefined : CURSOR.exec(a.before);
      if (cursor === null) throw new Error("before is a reply's next_before, unchanged");
      const [at, id] = cursor ? [cursor[1], cursor[2]] : [null, null];
      const { rows } = await ctx.db.query(
        `select file_id, account, title, mime, revision, summary, summarized_at::text as at from summaries
         where ($1::timestamptz is null or (summarized_at, file_id) < ($1::timestamptz, $2)) order by summarized_at desc, file_id desc limit $3`,
        [at, id, PAGE_ROWS + 1],
      );
      const page: Record<string, unknown>[] = [];
      let size = 0;
      for (const r of rows.slice(0, PAGE_ROWS)) {
        size += JSON.stringify(r).length;
        if (page.length && size > PAGE_CHARS) break;
        page.push(r);
      }
      const last = page.at(-1);
      const more = page.length < rows.length;
      return { summaries: page, ...(more && last ? { next_before: `${String(last.at)}|${String(last.file_id)}` } : {}) };
    },
  },
  doc_summary_save: {
    description: "Save the summary of a Google Doc or Slides deck for the revision you read (its modifiedTime from the Drive list): 2 to 4 plain sentences, at most 2000 characters. A newer save replaces it.",
    input: Save,
    run: async (a: z.infer<typeof Save>, ctx: HostApi) => {
      const r = await ctx.db.query(
        `insert into doc_summaries (file_id, account, title, mime, revision, summary, task) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (file_id) do update set account = excluded.account, title = excluded.title, mime = excluded.mime, revision = excluded.revision, summary = excluded.summary, task = excluded.task, summarized_at = now()
         where excluded.revision > doc_summaries.revision`,
        [a.file_id, a.account, a.title, a.mime, a.revision, a.summary, ctx.call.ref?.task ?? null],
      );
      // An older revision finishing after a newer one never replaces it.
      return r.rowCount ? { saved: a.file_id, revision: a.revision } : { kept: a.file_id, why: "this revision or a newer one is already summarised" };
    },
  },
};
