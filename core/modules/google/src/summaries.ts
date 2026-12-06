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
  revision: z.string().min(1).max(100).describe("the file's modifiedTime as Drive listed it"),
  summary: z.string().trim().min(1).max(SUMMARY_MAX),
});
const List = z.strictObject({ file_ids: z.array(z.string()).max(200).optional(), since: z.iso.datetime({ offset: true }).optional() });

export const summaryTools = {
  doc_summaries: {
    description: "The saved summaries of Docs and Slides (a pointer for finding a document, never evidence): each file's id, account, title, the revision it was made from and the summary. `file_ids` picks files; `since` lists those summarised after an ISO-8601 time.",
    input: List,
    run: async (a: z.infer<typeof List>, ctx: HostApi) => {
      const { rows } = await ctx.db.query(
        "select file_id, account, title, mime, revision, summary, summarized_at from summaries where ($1::text[] is null or file_id = any($1)) and ($2::timestamptz is null or summarized_at > $2) order by summarized_at desc limit 200",
        [a.file_ids ?? null, a.since ?? null],
      );
      return { summaries: rows };
    },
  },
  doc_summary_save: {
    description: "Save the summary of a Google Doc or Slides deck for the revision you read (its modifiedTime from the Drive list): 2 to 4 plain sentences, at most 2000 characters. A newer save replaces it.",
    input: Save,
    run: async (a: z.infer<typeof Save>, ctx: HostApi) => {
      await ctx.db.query(
        `insert into doc_summaries (file_id, account, title, mime, revision, summary, task) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (file_id) do update set account = excluded.account, title = excluded.title, mime = excluded.mime, revision = excluded.revision, summary = excluded.summary, task = excluded.task, summarized_at = now()`,
        [a.file_id, a.account, a.title, a.mime, a.revision, a.summary, ctx.call.ref?.task ?? null],
      );
      return { saved: a.file_id, revision: a.revision };
    },
  },
};
