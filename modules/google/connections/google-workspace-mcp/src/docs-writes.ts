import { randomUUID } from "node:crypto";
import { GoogleAuthError, type GoogleClient } from "./google.js";
import { docIdFrom, flattenTabs, paragraphStarts } from "./workspace.js";

export type DocsOp =
  | { op: "create"; title: string; markdown: string }
  | { op: "append"; document: string; text: string; tab_id?: string }
  | { op: "replace_text"; document: string; find: string; replacement: string; tab_id?: string }
  | { op: "insert_section"; document: string; index: number; blocks: SectionBlock[]; revision_id: string; tab_id?: string }
  | { op: "batch_update"; document: string; requests: Record<string, unknown>[]; write_mode?: "EDIT" | "SUGGEST"; revision_id?: string };
/** Google's batchUpdate reply: created suggestion ids, each request's reply, and the comment state after the call. */
type BatchUpdateReply = { replies?: unknown[]; suggestionResponses?: Record<string, unknown>; commentUpdateState?: unknown };
export type SectionBlock = { text: string; namedStyle?: "HEADING_1" | "HEADING_2" | "NORMAL"; bullet?: boolean };
export type Cell = string | number | boolean | null;
export type SheetsOp =
  | { op: "create"; title: string; values?: Cell[][]; tabs?: string[] }
  | { op: "update"; spreadsheet: string; range: string; values: Cell[][] }
  | { op: "append"; spreadsheet: string; range: string; values: Cell[][] };
export type SlideInput = { title: string; body?: string };
export type SlidesOp = { op: "create"; title: string; slides: SlideInput[] } | { op: "append"; presentation: string; slides: SlideInput[] };
/** A file's bytes uploaded as they are; convert (default true) asks Google's importer to make a native Doc from them. */
export type DriveCreateOp = { name: string; content: string; mime_type: string; convert?: boolean; parent_id?: string };

/**
 * The decoded limit for drive_create_file. The call is a reviewed write record and the kernel caps its arguments at
 * CONN_TOOL_ARGS_MAX (100,000 characters, kernel/src/writes.ts); 68,000 bytes of base64 leaves room in that budget for the
 * name, type and folder, so the tool takes what the write gate will carry rather than advertising a size it can never send.
 */
export const DRIVE_CREATE_MAX_BYTES = 68_000;
/** Canonical base64 (standard alphabet, padding included): Buffer.from alone skips anything outside it, and a padded value re-encodes to itself. */
export const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** A MIME type safe to place in the media part's Content-Type header: a CR or LF there would split the part. */
const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_FILE = "https://drive.google.com/file";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SLIDES = "https://slides.googleapis.com/v1/presentations";
const link = (kind: "document" | "spreadsheets" | "presentation", id: string) => `https://docs.google.com/${kind}/d/${id}/edit`;

/** A failure after a file was created names it; a sign-in refusal keeps its type (accounts.ts turns it into the reconnect). */
function partial(e: unknown, url: string): unknown {
  if (e instanceof GoogleAuthError) {
    e.message += ` (a file was already created: ${url})`;
    return e;
  }
  return new Error(`created ${url} but filling it failed: ${(e as Error).message}`, { cause: e });
}

/**
 * Upload `content` (base64 of the file's bytes) to My Drive, or `parent_id`, as they are; convert (default true) lets Google's
 * importer turn it into a native Doc. Word revision marks survive only as far as that importer keeps them.
 */
export async function driveCreateFile(g: GoogleClient, o: DriveCreateOp): Promise<Record<string, unknown>> {
  const name = o.name.trim();
  if (!name) throw new Error("name must not be empty");
  if (!o.content) throw new Error("content must not be empty: base64 of the file's bytes");
  if (!CANONICAL_BASE64.test(o.content) || Buffer.from(o.content, "base64").toString("base64") !== o.content) throw new Error("content is not canonical base64 (standard alphabet, padding included): encode the file's bytes with base64");
  const bytes = Buffer.from(o.content, "base64");
  if (!bytes.length) throw new Error("content decodes to no bytes");
  if (bytes.length > DRIVE_CREATE_MAX_BYTES) throw new Error(`content decodes to ${bytes.length} bytes; the limit is ${DRIVE_CREATE_MAX_BYTES}, the reviewed call's own budget`);
  if (!MIME_TYPE.test(o.mime_type)) throw new Error(`mime_type must be a MIME type like application/pdf, got ${JSON.stringify(o.mime_type.slice(0, 100))}`);
  const convert = o.convert ?? true;
  // Converting asks for a native Doc; otherwise the source type is kept as given.
  const metadata = { name, mimeType: convert ? "application/vnd.google-apps.document" : o.mime_type, ...(o.parent_id ? { parents: [o.parent_id] } : {}) };
  const f = await g.uploadBytes<{ id: string; name?: string; webViewLink?: string }>(DRIVE_UPLOAD, { uploadType: "multipart", fields: "id,name,webViewLink", supportsAllDrives: true }, metadata, bytes, o.mime_type);
  const url = convert ? link("document", f.id) : (f.webViewLink ?? `${DRIVE_FILE}/d/${encodeURIComponent(f.id)}/view`);
  return { id: f.id, name: f.name ?? name, url };
}

/** Whether a raw documents.batchUpdate request targets `tabId`: a location/range `tabId`, or `tabsCriteria.tabIds` (replaceAllText). */
function targetsTab(value: unknown, tabId: string): boolean {
  if (Array.isArray(value)) return value.some((v) => targetsTab(v, tabId));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => (k === "tabId" && v === tabId) || (k === "tabIds" && Array.isArray(v) && v.includes(tabId)) || targetsTab(v, tabId));
}

export async function docsWrite(g: GoogleClient, o: DocsOp): Promise<Record<string, unknown>> {
  if (o.op === "batch_update") {
    // Google's own documents.batchUpdate requests, untouched: write_mode SUGGEST turns insertions and deletions into suggestions.
    // Index offsets were chosen from a read of one revision: revise the write to it (requiredRevisionId) so a document changed
    // since is refused rather than having the deletion applied to different text. The URL's ?tab= is kept: a request carries its
    // own tabId, so a request that omits one must not silently land in the first tab of a tab-scoped URL.
    const { id, tab: urlTab } = docIdFrom(o.document);
    // Every request must name the tab, not just one: a request without one is applied to the document's first tab.
    if (urlTab) {
      const stray = o.requests.findIndex((r) => !targetsTab(r, urlTab));
      if (stray >= 0) throw new Error(`the document URL names tab ${urlTab}, but request ${stray + 1} of ${o.requests.length} does not carry it: add tabId: "${urlTab}" to each request's location/range (or tabsCriteria), or use a URL without ?tab= if it means the first tab (docs_read lists the tabs)`);
    }
    const writeControl = o.write_mode || o.revision_id ? { ...(o.write_mode ? { writeMode: o.write_mode } : {}), ...(o.revision_id ? { requiredRevisionId: o.revision_id } : {}) } : undefined;
    const res = await g.request<BatchUpdateReply>("POST", `${DOCS}/${encodeURIComponent(id)}:batchUpdate`, {}, { requests: o.requests, ...(writeControl ? { writeControl } : {}) });
    return { id, url: link("document", id), replies: res.replies ?? [], suggestion_responses: res.suggestionResponses ?? {}, comment_update_state: res.commentUpdateState };
  }
  if (o.op === "create") {
    const f = await g.upload<{ id: string; name: string }>(DRIVE_UPLOAD, { uploadType: "multipart", fields: "id,name", supportsAllDrives: true }, { name: o.title, mimeType: "application/vnd.google-apps.document" }, o.markdown, "text/markdown");
    return { id: f.id, title: f.name, url: link("document", f.id) };
  }
  const { id, tab: urlTab } = docIdFrom(o.document);
  // An insert_section also reads each tab's paragraphs, to check its offset and to bind the write to the revision it was checked against.
  const fields = o.op === "insert_section" ? "documentId,revisionId,tabs" : "documentId,tabs(tabProperties(tabId,title),childTabs)";
  const doc = await g.get<{ documentId: string; revisionId?: string; tabs?: Parameters<typeof flattenTabs>[0] }>(`${DOCS}/${encodeURIComponent(id)}`, { includeTabsContent: true, fields });
  const tabs = flattenTabs(doc.tabs);
  const wanted = o.tab_id ?? urlTab;
  // A document with several tabs needs the one to change named; an unknown tab is refused, never replaced by the first.
  if (!wanted && tabs.length > 1) throw new Error(`this document has ${tabs.length} tabs: pass tab_id (see docs_read for the list) or a URL with ?tab=`);
  const byTitle = wanted ? tabs.filter((t) => t.title.toLowerCase() === wanted.toLowerCase()) : [];
  const tab = wanted ? (tabs.find((t) => t.id === wanted) ?? (byTitle.length === 1 ? byTitle[0] : undefined)) : tabs[0];
  if (!tab) throw new Error(`${byTitle.length > 1 ? `several tabs are titled "${wanted}": use tab_id` : `no tab "${wanted}" in this document`} (docs_read lists the tabs)`);
  const url = `${DOCS}/${encodeURIComponent(id)}:batchUpdate`;
  if (o.op === "insert_section") {
    const starts = paragraphStarts(tab.tab.documentTab?.body?.content);
    // The index was chosen from a read of one revision: a document changed since can hold a different paragraph there.
    if (doc.revisionId !== o.revision_id) throw new Error(`the document changed since revision ${o.revision_id} (now ${doc.revisionId ?? "unknown"}): read it again with docs_read and pass the offset and revision_id it answers`);
    // Offsets only: paragraph text is untrusted document content and this error is not fenced as such.
    if (!starts.includes(o.index)) throw new Error(`index ${o.index} is not the start of a paragraph in this tab; the paragraph starts, in order: ${starts.slice(0, 200).join(", ")}${starts.length > 200 ? ` … (${starts.length} in all: docs_read lists every one)` : ""}`);
    const { requests, end } = sectionRequests(o.index, o.blocks, tab.id);
    await g.request("POST", url, {}, { requests, ...(doc.revisionId ? { writeControl: { requiredRevisionId: doc.revisionId } } : {}) });
    return { id: doc.documentId, tab_id: tab.id, url: link("document", doc.documentId), inserted_range: { start_index: o.index, end_index: end } };
  }
  const request =
    o.op === "append"
      ? { insertText: { endOfSegmentLocation: { segmentId: "", tabId: tab.id }, text: `\n${o.text}` } }
      : { replaceAllText: { containsText: { text: o.find, matchCase: true }, replaceText: o.replacement, tabsCriteria: { tabIds: [tab.id] } } };
  const res = await g.request<{ replies?: { replaceAllText?: { occurrencesChanged?: number } }[] }>("POST", url, {}, { requests: [request] });
  return { id: doc.documentId, tab_id: tab.id, url: link("document", doc.documentId), ...(o.op === "replace_text" ? { occurrences_changed: res.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0 } : {}) };
}

/** Google's enum calls an ordinary paragraph NORMAL_TEXT; the tool's `NORMAL` (and no style at all) is that. */
function googleStyle(style: SectionBlock["namedStyle"]): string {
  return !style || style === "NORMAL" ? "NORMAL_TEXT" : style;
}

/**
 * One paragraph per block, inserted as a single run at `index`. Every inserted paragraph gets its style set explicitly and, when it is not a bullet, its inherited bullet removed, so the
 * paragraph the run lands in front of never leaks its list or heading into the new text. An empty bullet is its newline alone, which still takes a bullet. Bullets go last: they only
 * strip leading tabs, and the blocks hold none, so the indexes computed here stay exact.
 */
export function sectionRequests(index: number, blocks: SectionBlock[], tabId: string): { requests: unknown[]; end: number } {
  const range = (startIndex: number, endIndex: number) => ({ startIndex, endIndex, tabId });
  const spans: { start: number; end: number; block: SectionBlock }[] = [];
  let at = index;
  for (const block of blocks) {
    // Docs strips control and private-use characters on insert, which would shift every later range.
    if (/[\u0000-\u001F\uE000-\uF8FF]/.test(block.text)) throw new Error("a block's text is one line with no tabs or control characters: use one block per paragraph");
    spans.push({ start: at, end: at + block.text.length + 1, block });
    at += block.text.length + 1;
  }
  const requests: unknown[] = [{ insertText: { location: { index, tabId }, text: blocks.map((b) => `${b.text}\n`).join("") } }];
  // A deleted bullet leaves its nesting as indentation, so the plain paragraphs' indent is reset after it.
  for (const s of spans) if (!s.block.bullet) requests.push({ deleteParagraphBullets: { range: range(s.start, s.end) } });
  for (const s of spans) {
    const flat = s.block.bullet ? {} : { indentStart: { unit: "PT" }, indentFirstLine: { unit: "PT" } };
    requests.push({ updateParagraphStyle: { range: range(s.start, s.end), paragraphStyle: { namedStyleType: googleStyle(s.block.namedStyle), ...flat }, fields: s.block.bullet ? "namedStyleType" : "namedStyleType,indentStart,indentFirstLine" } });
  }
  // Consecutive bullets form one list.
  for (let i = 0; i < spans.length; i++) {
    if (!spans[i]!.block.bullet) continue;
    let j = i;
    while (spans[j + 1]?.block.bullet) j++;
    requests.push({ createParagraphBullets: { range: range(spans[i]!.start, spans[j]!.end), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
    i = j;
  }
  return { requests, end: at };
}

export const sheetIdFrom = (input: string) => /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();
export const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const A1_RECT = /^(?:'(?:[^']|'')+'|[^'!]+)!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/;
const colNumber = (c: string) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

const TAB_QUALIFIED = /^(?:'(?:[^']|'')+'|[^'!]+)!./;

function widthOf(values: Cell[][]): number {
  const width = values[0]?.length ?? 0;
  if (!width || values.some((r) => r.length !== width)) throw new Error("values must be a non-empty rectangle: every row the same length");
  return width;
}

export function checkShape(range: string, values: Cell[][]): void {
  const width = widthOf(values);
  const m = A1_RECT.exec(range);
  if (!m) throw new Error(`range must be a tab-qualified rectangle like 'Tab'!A1:C3, got ${range}`);
  const cols = colNumber(m[3] ?? m[1]!) - colNumber(m[1]!) + 1;
  const rows = Number(m[4] ?? m[2]) - Number(m[2]) + 1;
  if (cols !== width || rows !== values.length) throw new Error(`range ${range} is ${rows} rows by ${cols} columns but values is ${values.length} by ${width}: they must match exactly`);
}

export async function sheetsWrite(g: GoogleClient, o: SheetsOp): Promise<Record<string, unknown>> {
  // RAW: values are stored as typed literals, so text from a document is never executed as a formula.
  if (o.op === "create") {
    // Every named tab is created in the same spreadsheets.create; without tabs Google's single default tab is kept.
    const tabs = o.tabs?.length ? o.tabs : undefined;
    if (tabs) {
      const seen = new Set<string>();
      for (const t of tabs) {
        if (!t.trim()) throw new Error("tab titles must not be empty");
        if (seen.has(t.toLowerCase())) throw new Error(`tab title "${t}" is given twice: every tab needs its own title`);
        seen.add(t.toLowerCase());
      }
    }
    // Google's default grid (1000 rows by 26 columns) stays; it grows only when the initial values need more.
    const cols = o.values?.length ? widthOf(o.values) : 0;
    const big = cols > 26 || (o.values?.length ?? 0) > 1000;
    const grid = { gridProperties: { rowCount: Math.max(o.values?.length ?? 0, 1000), columnCount: Math.max(cols, 26) } };
    // With named tabs the first one takes the grid growth (and the values); the rest keep Google's default grid.
    const sheets = tabs ? tabs.map((title, i) => ({ properties: { title, ...(big && i === 0 ? grid : {}) } })) : big ? [{ properties: grid }] : undefined;
    const s = await g.request<{ spreadsheetId: string; sheets: { properties: { title: string } }[] }>("POST", SHEETS, {}, { properties: { title: o.title }, ...(sheets ? { sheets } : {}) });
    const titles = s.sheets?.map((x) => x.properties.title) ?? [];
    const out = { id: s.spreadsheetId, url: link("spreadsheets", s.spreadsheetId), ...(tabs ? { tabs: titles } : {}) };
    if (!o.values?.length) return out;
    const target = tabs ? titles[0] : s.sheets[0]!.properties.title;
    if (target === undefined) throw new Error("Google created the spreadsheet without naming its first tab, so the values can't be placed");
    const range = `'${target.replace(/'/g, "''")}'!A1`;
    const u = await put(g, s.spreadsheetId, `${range}:${endCell(o.values)}`, o.values).catch((e) => { throw partial(e, out.url); });
    return { ...out, updated_range: u };
  }
  const id = sheetIdFrom(o.spreadsheet);
  if (o.op === "update") {
    checkShape(o.range, o.values);
    return { id, url: link("spreadsheets", id), updated_range: await put(g, id, o.range, o.values) };
  }
  widthOf(o.values);
  if (!TAB_QUALIFIED.test(o.range)) throw new Error(`range must be tab-qualified, like 'Tab'!A1 (the table the rows are added after), got ${o.range}`);
  const r = await g.request<{ updates?: { updatedRange?: string } }>("POST", `${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(o.range)}:append`, { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }, { majorDimension: "ROWS", values: o.values.map((r) => r.map((c) => c ?? "")) });
  return { id, url: link("spreadsheets", id), updated_range: r.updates?.updatedRange };
}

function endCell(values: Cell[][]): string {
  let n = values[0]!.length, col = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) col = String.fromCharCode(65 + ((n - 1) % 26)) + col;
  return `${col}${values.length}`;
}

async function put(g: GoogleClient, id: string, range: string, values: Cell[][]): Promise<string | undefined> {
  // Google skips a null, so a blank is written as an empty string.
  const literal = values.map((r) => r.map((c) => c ?? ""));
  const r = await g.request<{ updatedRange?: string }>("PUT", `${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`, { valueInputOption: "RAW" }, { majorDimension: "ROWS", values: literal });
  return r.updatedRange;
}

export const presentationIdFrom = (input: string) => /\/presentation\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();

export async function slidesWrite(g: GoogleClient, o: SlidesOp): Promise<Record<string, unknown>> {
  type Deck = { presentationId: string; slides?: { objectId: string }[]; layouts?: { layoutProperties?: { name?: string } }[] };
  const created = o.op === "create" ? await g.request<Deck>("POST", SLIDES, {}, { title: o.title }) : undefined;
  const id = created?.presentationId ?? presentationIdFrom((o as { presentation: string }).presentation);
  const url = link("presentation", id);
  try {
    const deck = created ?? (await g.get<Deck>(`${SLIDES}/${encodeURIComponent(id)}`, { fields: "presentationId,layouts.layoutProperties.name" }));
    if (!deck.layouts?.some((l) => l.layoutProperties?.name === "TITLE_AND_BODY")) throw new Error("this deck's theme has no Title and body layout, so slides can't be added to it");
    const requests: unknown[] = [];
    const slideIds: string[] = [];
    for (const s of o.slides) {
      const tag = randomUUID().replace(/-/g, "").slice(0, 16);
      const [slide, title, body] = [`s_${tag}`, `t_${tag}`, `b_${tag}`];
      slideIds.push(slide);
      requests.push({ createSlide: { objectId: slide, slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" }, placeholderIdMappings: [{ layoutPlaceholder: { type: "TITLE" }, objectId: title }, { layoutPlaceholder: { type: "BODY" }, objectId: body }] } });
      requests.push({ insertText: { objectId: title, text: s.title } });
      if (s.body) requests.push({ insertText: { objectId: body, text: s.body } });
    }
    // A new deck starts with one empty title slide: the given slides replace it.
    if (created?.slides?.[0]) requests.push({ deleteObject: { objectId: created.slides[0].objectId } });
    if (requests.length) await g.request("POST", `${SLIDES}/${encodeURIComponent(id)}:batchUpdate`, {}, { requests });
    return { id, url, slide_ids: slideIds };
  } catch (e) {
    throw created ? partial(e, url) : e;
  }
}
