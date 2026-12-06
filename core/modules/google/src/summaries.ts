import { z, type HostApi } from "@aidenhq/core-sdk";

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

export const summaryTools = {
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
