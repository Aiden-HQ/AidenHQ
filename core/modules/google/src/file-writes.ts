import { createHash } from "node:crypto";
import { z, type PlanResult } from "@aidenhq/core-sdk";
import { fileIdFrom, Refused, request } from "./client.ts";
import { docsPlan, DocsChange } from "./docs-plans.ts";
import { account, type Write } from "./tool.ts";
import { sharePlan, shareInput } from "./share.ts";

// Drive, Docs, Sheets and Slides writes as plans. Docs and Slides are JSON throughout; drive_create_file is the one
// multipart/related upload (its tool declares `verify.format: related`, every other tool here `json`).

/** The decoded limit for drive_create_file: the kernel caps a write's arguments at 100,000 characters, and 68,000 bytes of base64 leaves room for the name, type and folder. */
export const DRIVE_CREATE_MAX_BYTES = 68_000;
/** A MIME type safe to place in the media part's Content-Type header: a CR or LF there would split the part. */
export const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
/** Canonical base64 (standard alphabet, padding included): Buffer.from alone skips anything outside it, and a padded value re-encodes to itself. */
export const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const MAX_JSON = 90_000;
const BIG = `over ${MAX_JSON.toLocaleString("en-US")} characters in all: split it into several writes`;
const doc = z.string().min(5).max(2000);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const DocsInput = z.object({ change: DocsChange, account });
// Doc comments: a thread of its own, or a reply in an existing one.
const DocComment = z.object({
  document: doc,
  content: z
    .string()
    .min(1)
    .max(10_000)
    .refine((v) => v.trim().length > 0, "content must contain text, not only whitespace")
    .describe("The comment or reply text, as it appears in the Doc's thread"),
  account,
});
const DocReply = DocComment.extend({
  comment_id: z.string().min(1).max(200).describe("The thread's id from docs_comments (a thread is Drive's own comment object)"),
});
// drive_create_file
const base64 = z
  .string()
  .min(1)
  .max(Math.ceil(DRIVE_CREATE_MAX_BYTES / 3) * 4)
  .refine((v) => CANONICAL_BASE64.test(v) && Buffer.from(v, "base64").toString("base64") === v, "content must be canonical base64 (standard alphabet, padded)")
  .refine((v) => Buffer.from(v, "base64").length <= DRIVE_CREATE_MAX_BYTES, `content must decode to at most ${DRIVE_CREATE_MAX_BYTES} bytes`);
const DriveCreate = z.object({
  name: z.string().trim().min(1).max(500),
  content: base64.describe(`Base64 of the file's bytes (standard alphabet, padded; at most ${DRIVE_CREATE_MAX_BYTES} bytes decoded)`),
  mime_type: z.string().max(255).regex(MIME_TYPE, "mime_type must be a MIME type like application/pdf").describe("The source MIME type, e.g. application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
  convert: z.boolean().default(true).describe("true: Google's importer converts it to a native Google Doc (default); false: keep the source type as a Drive file"),
  parent_id: z.string().min(1).max(200).optional().describe("A Drive folder id to create the file in; default My Drive"),
  account,
});

/** A multipart/related Drive upload: the JSON metadata part, then the media part, parts joined by exact CRLFs. The boundary derives from the content, so the same intent renders the same request. */
function upload(url: string, metadata: unknown, media: Buffer, mime: string): PlanResult {
  const meta = JSON.stringify(metadata);
  const boundary = `aiden_${sha(meta).slice(0, 16)}${createHash("sha256").update(media).digest("hex").slice(0, 16)}`;
  const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`), media, Buffer.from(`\r\n--${boundary}--`)]);
  return { requests: [{ ...request("POST", url, { query: { uploadType: "multipart", fields: "id,name,webViewLink", supportsAllDrives: true }, headers: { "content-type": `multipart/related; boundary=${boundary}` } }), body_base64: body.toString("base64") }] };
}

/** One Drive comment write: a new thread, or a reply in the thread `comment_id` names. */
function commentPlan(base: string, document: string, content: string, comment_id?: string): PlanResult {
  const file = encodeURIComponent(fileIdFrom(document));
  const path = comment_id === undefined ? `${base}/drive/v3/files/${file}/comments` : `${base}/drive/v3/files/${file}/comments/${encodeURIComponent(comment_id)}/replies`;
  // comments.create is the one Drive write that refuses a request without `fields`.
  const query = comment_id === undefined ? { fields: "id,content,author,createdTime,modifiedTime" } : undefined;
  return { requests: [request("POST", path, { ...(query ? { query } : {}), body: { content } })] };
}

// Sheets
type Cell = string | number | boolean | null;
const cell = z.union([z.string().max(50_000), z.number(), z.boolean(), z.null()]);
const grid = z
  .array(z.array(cell).min(1).max(200))
  .min(1)
  .max(2000)
  .refine((g) => JSON.stringify(g).length <= MAX_JSON, BIG);
const SheetsChange = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("create"),
      title: z.string().min(1).max(500),
      values: grid.optional(),
      tabs: z
        .array(z.string().trim().min(1).max(100))
        .min(1)
        .max(50)
        .refine((t) => new Set(t.map((x) => x.trim().toLowerCase())).size === t.length, "tab titles must be distinct")
        .optional()
        .describe("Named tabs, created in the same spreadsheets.create; `values` land in the first"),
    })
    .strict(),
  z.object({ op: z.literal("update"), spreadsheet: doc, range: z.string().min(3).max(500), values: grid }).strict(),
  z.object({ op: z.literal("append"), spreadsheet: doc, range: z.string().min(3).max(500), values: grid }).strict(),
]);
const SheetsInput = z.object({ change: SheetsChange, account });
const A1_RECT = /^(?:'(?:[^']|'')+'|[^'!]+)!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/;
const TAB_QUALIFIED = /^(?:'(?:[^']|'')+'|[^'!]+)!./;
const colNumber = (c: string) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const sheetIdFrom = (input: string) => /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();
// Google skips a null, so a blank is written as an empty string.
const literal = (values: Cell[][]) => values.map((r) => r.map((c) => c ?? ""));

function widthOf(values: Cell[][]): number {
  const width = values[0]?.length ?? 0;
  if (!width || values.some((r) => r.length !== width)) throw new Refused("values must be a non-empty rectangle: every row the same length");
  return width;
}

function checkShape(range: string, values: Cell[][]): void {
  const width = widthOf(values);
  const m = A1_RECT.exec(range);
  if (!m) throw new Refused(`range must be a tab-qualified rectangle like 'Tab'!A1:C3, got ${range}`);
  const cols = colNumber(m[3] ?? m[1] ?? "") - colNumber(m[1] ?? "") + 1;
  const rows = Number(m[4] ?? m[2]) - Number(m[2]) + 1;
  if (cols !== width || rows !== values.length) throw new Refused(`range ${range} is ${rows} rows by ${cols} columns but values is ${values.length} by ${width}: they must match exactly`);
}

// A string cell is a literal in userEnteredValue.stringValue: text from a document is never run as a formula.
const cellData = (c: Cell) => (c === null || c === "" ? {} : { userEnteredValue: typeof c === "string" ? { stringValue: c } : typeof c === "number" ? { numberValue: c } : { boolValue: c } });

function sheetsPlan(o: z.infer<typeof SheetsChange>, base: string): PlanResult {
  if (o.op === "create") {
    // Google's default grid (1000 rows by 26 columns) stays; it grows only when the initial values need more.
    const cols = o.values?.length ? widthOf(o.values) : 0;
    const big = cols > 26 || (o.values?.length ?? 0) > 1000;
    const grow = { gridProperties: { rowCount: Math.max(o.values?.length ?? 0, 1000), columnCount: Math.max(cols, 26) } };
    // The values go in the first tab's data in the same create (the first named tab, else Google's default one).
    const data = o.values ? [{ startRow: 0, startColumn: 0, rowData: o.values.map((r) => ({ values: r.map(cellData) })) }] : undefined;
    const sheets = o.tabs
      ? o.tabs.map((title, i) => ({ properties: { title, ...(big && i === 0 ? grow : {}) }, ...(i === 0 && data ? { data } : {}) }))
      : big || data
        ? [{ properties: big ? grow : {}, ...(data ? { data } : {}) }]
        : undefined;
    return { requests: [request("POST", base, { body: { properties: { title: o.title }, ...(sheets ? { sheets } : {}) } })] };
  }
  const id = encodeURIComponent(sheetIdFrom(o.spreadsheet));
  if (o.op === "update") {
    checkShape(o.range, o.values);
    return { requests: [request("PUT", `${base}/${id}/values/${encodeURIComponent(o.range)}`, { query: { valueInputOption: "RAW" }, body: { majorDimension: "ROWS", values: literal(o.values) } })] };
  }
  widthOf(o.values);
  if (!TAB_QUALIFIED.test(o.range)) throw new Refused(`range must be tab-qualified, like 'Tab'!A1 (the table the rows are added after), got ${o.range}`);
  return { requests: [request("POST", `${base}/${id}/values/${encodeURIComponent(o.range)}:append`, { query: { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }, body: { majorDimension: "ROWS", values: literal(o.values) } })] };
}

// Slides
const slides = z
  .array(z.object({ title: z.string().min(1).max(500), body: z.string().max(10_000).optional() }).strict())
  .min(1)
  .max(50)
  .refine((s) => JSON.stringify(s).length <= MAX_JSON, BIG);
const SlidesChange = z.discriminatedUnion("op", [z.object({ op: z.literal("create"), title: z.string().min(1).max(500), slides }).strict(), z.object({ op: z.literal("append"), presentation: doc, slides }).strict()]);
const SlidesInput = z.object({ change: SlidesChange, account });
const Deck = z.object({ presentationId: z.string(), revisionId: z.string().optional(), layouts: z.array(z.object({ layoutProperties: z.object({ name: z.string().optional() }).loose().optional() }).loose()).optional() }).loose();

/** One Title and body slide per entry; the object ids derive from `seed`, so a retried intent renders the same requests. */
function slideRequests(seed: string, list: z.infer<typeof slides>): unknown[] {
  return list.flatMap((s, i) => {
    const tag = sha(`${seed}:${i}`).slice(0, 16);
    const [slide, title, body] = [`s_${tag}`, `t_${tag}`, `b_${tag}`];
    return [
      { createSlide: { objectId: slide, slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" }, placeholderIdMappings: [{ layoutPlaceholder: { type: "TITLE" }, objectId: title }, { layoutPlaceholder: { type: "BODY" }, objectId: body }] } },
      { insertText: { objectId: title, text: s.title } },
      ...(s.body ? [{ insertText: { objectId: body, text: s.body } }] : []),
    ];
  });
}

export const fileWrites: Record<string, Write> = {
  docs_write: {
    description:
      "Write Google Docs as you. create: a new Doc in My Drive from `markdown` (# headings, - or 1. list items and **bold** become formatting; other markdown stays as typed). append: add `text` at the end of a tab of an existing Doc. replace_text: replace every literal, case-sensitive `find` with `replacement` in one tab of an existing Doc. insert_section: insert `blocks` (one paragraph each: `text` on one line, `namedStyle` HEADING_1, HEADING_2 or NORMAL, `bullet: true` for a list item; an empty bullet is allowed) at `index` of a tab, a paragraph start from docs_read's `paragraphs`, with the `revision_id` that read answered (the write is refused if the document changed since). batch_update: pass Google's documents.batchUpdate `requests` (1-100, each an API Request object such as insertText or deleteContentRange) to a Doc as they are; write_mode SUGGEST makes insertions and deletions suggestions (docs_read with suggestions_view_mode SUGGESTIONS_INLINE gives the indexes such a write uses, marked `{+...+}` and `[-...-]`), EDIT applies them directly; revision_id from that read binds the write to it, and each request names its tab with tabId (or tabsCriteria for replaceAllText): on a ?tab= URL every request must name that tab. Reviewed before it runs. The result is Google's own answer to the write's last request and names the Doc as `documentId`.",
    input: DocsInput,
    plan: (a, c) => docsPlan(DocsInput.parse(a).change, c),
  },
  docs_reply: {
    description:
      "Reply in an existing Google Doc comment thread as you: `document` (a Doc URL or ID) and `comment_id` (the thread's id from docs_comments). By default Drive allows this only on Docs this app created or you opened with it; Google refuses other shared Docs unless the optional full Drive scope is granted. Reviewed before it runs. The result is Google's reply object.",
    input: DocReply,
    plan: async (a, c) => {
      const o = DocReply.parse(a);
      return commentPlan(c.g.api.www, o.document, o.content, o.comment_id);
    },
  },
  docs_comment_create: {
    description:
      "Create a Google Doc comment thread as you: `document` (a Doc URL or ID) and `content` (the comment text; no anchor, so Google posts it as a comment on the document). By default Drive allows this only on Docs this app created or you opened with it; Google refuses other shared Docs unless the optional full Drive scope is granted. Reviewed before it runs. The result is Google's comment object, whose `id` a docs_reply can answer.",
    input: DocComment,
    plan: async (a, c) => {
      const o = DocComment.parse(a);
      return commentPlan(c.g.api.www, o.document, o.content);
    },
  },
  drive_create_file: {
    description:
      "Upload a file's bytes to My Drive (or `parent_id`) as you: `name`, `content` (base64 of the bytes), `mime_type` (the source type). convert (default true) has Google's importer make a native Doc, so revision marks survive only as far as it keeps them; false keeps the source type. Reviewed first. The result is the file's `id`, `name` and `webViewLink`.",
    input: DriveCreate,
    plan: async (a, c) => {
      const o = DriveCreate.parse(a);
      // Converting asks for a native Doc; otherwise the source type is kept as given.
      const metadata = { name: o.name, mimeType: o.convert ? "application/vnd.google-apps.document" : o.mime_type, ...(o.parent_id ? { parents: [o.parent_id] } : {}) };
      return upload(`${c.g.api.www}/upload/drive/v3/files`, metadata, Buffer.from(o.content, "base64"), o.mime_type);
    },
  },
  sheets_write: {
    description:
      "Write Google Sheets as you; values are stored as typed literals (never run as formulas). create: a new Sheet in My Drive, optionally with `values` (rows) from A1 and `tabs` (named tabs created in the same call; `values` land in the first named tab, and without `tabs` in Google's single default tab). update: write `values` into `range`, an exact rectangle ('Tab'!A1:C3) the size of `values`. append: add `values` as new rows after the table at `range` ('Tab'!A1). Reviewed before it runs. The result is Google's own answer to the write's last request and names the Sheet as `spreadsheetId`. Share the file with sheets_share.",
    input: SheetsInput,
    plan: async (a, c) => sheetsPlan(SheetsInput.parse(a).change, `${c.g.api.sheets}/v4/spreadsheets`),
  },
  slides_write: {
    description: "Write Google Slides as you. create: a new deck in My Drive with one Title and body slide per entry of `slides`. append: add such slides to the end of an existing deck. Reviewed before it runs. The result is Google's own answer to the write's last request and names the deck as `presentationId`.",
    input: SlidesInput,
    plan: async (a, c) => {
      const o = SlidesInput.parse(a).change;
      const decks = `${c.g.api.slides}/v1/presentations`;
      if (o.op === "create") {
        // A new deck starts with one empty title slide: the given slides replace it (its id comes from the create's answer).
        const requests = [...slideRequests(sha(JSON.stringify(o)), o.slides), { deleteObject: { objectId: { $ref: "0#/slides/0/objectId" } } }];
        return { requests: [request("POST", decks, { body: { title: o.title } }), { method: "POST", path: [`${decks}/`, { $ref: "0#/presentationId" }, ":batchUpdate"], body: { requests } }] };
      }
      const id = /\/presentation\/d\/([A-Za-z0-9_-]+)/.exec(o.presentation)?.[1] ?? o.presentation.trim();
      const deck = await c.g.get(Deck, `${decks}/${encodeURIComponent(id)}`, { fields: "presentationId,revisionId,layouts.layoutProperties.name" });
      if (!deck.layouts?.some((l) => l.layoutProperties?.name === "TITLE_AND_BODY")) throw new Refused("this deck's theme has no Title and body layout, so slides can't be added to it");
      return { requests: [request("POST", `${decks}/${encodeURIComponent(id)}:batchUpdate`, { body: { requests: slideRequests(sha(JSON.stringify([id, deck.revisionId, o.slides])), o.slides) } })] };
    },
  },
  sheets_share: {
    description:
      "Share a Google file (a Sheet, Doc or other file) as you, or remove a share: Drive permissions.create, one permission per email, per domain, or for anyone with the link (at most 10 per call). Recipients get no email (sendNotificationEmail=false), so send them the link yourself. Only a file the app created can be shared or have a permission removed (the drive.file limit): a file the owner already had is refused in words. remove (or role none) lists the file's permissions and deletes the matching ones (at most 10 per call). Reviewed before it runs.",
    input: shareInput,
    plan: (a, c) => sharePlan(shareInput.parse(a), c),
  },
};
