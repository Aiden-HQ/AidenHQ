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
const List = z.strictObject({ file_ids: z.array(z.string()).min(1).max(100).optional(), before: z.iso.datetime({ offset: true }).optional() });
const PAGE = 30;

export const summaryTools = {
  doc_summaries: {
    description: `The saved summaries of Docs and Slides (a pointer for finding a document, never evidence). With \`file_ids\` (up to 100): only which revision each of those files was summarised at, to see what is new. Otherwise the summaries themselves, ${PAGE} at a time, newest first; pass a reply's \`next_before\` as \`before\` for the next older page.`,
    input: List,
    run: async (a: z.infer<typeof List>, ctx: HostApi) => {
      if (a.file_ids) {
        const { rows } = await ctx.db.query("select file_id, revision from summaries where file_id = any($1)", [a.file_ids]);
        return { revisions: rows };
      }
      const { rows } = await ctx.db.query(
        "select file_id, account, title, mime, revision, summary, summarized_at from summaries where ($1::timestamptz is null or summarized_at < $1) order by summarized_at desc limit $2",
        [a.before ?? null, PAGE + 1],
      );
      const page = rows.slice(0, PAGE);
      const last = page.at(-1)?.summarized_at;
      return { summaries: page, ...(rows.length > PAGE && last ? { next_before: new Date(String(last)).toISOString() } : {}) };
    },
  },
  doc_summary_save: {
    description: "Save the summary of a Google Doc or Slides deck for the revision you read (its modifiedTime from the Drive list): 2 to 4 plain sentences, at most 2000 characters. A newer save replaces it.",
    input: Save,
    run: async (a: z.infer<typeof Save>, ctx: HostApi) => {
      await ctx.db.query(
        `insert into doc_summaries (file_id, account, title, mime, revision, summary, task) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (file_id) do update set account = excluded.account, title = excluded.title, mime = excluded.mime, revision = excluded.revision, summary = excluded.summary, task = excluded.task, summarized_at = now()
         where excluded.revision::timestamptz > doc_summaries.revision::timestamptz`,
        [a.file_id, a.account, a.title, a.mime, a.revision, a.summary, ctx.call.ref?.task ?? null],
      );
      // An older revision finishing after a newer one never replaces it.
      return { saved: a.file_id, revision: a.revision };
    },
  },
};
