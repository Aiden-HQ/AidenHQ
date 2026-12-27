import { z, Refused } from "@aidenhq/core-sdk";
import { fileIdFrom } from "./client.ts";

// A Google Doc as module code reads it: Docs' structural content (parsed loosely), its markdown and paragraph offsets.

const TextRun = z.object({ content: z.string().optional(), suggestedInsertionIds: z.array(z.string()).optional(), suggestedDeletionIds: z.array(z.string()).optional() }).loose();
const Paragraph = z
  .object({
    elements: z.array(z.object({ textRun: TextRun.optional() }).loose()).optional(),
    paragraphStyle: z.object({ namedStyleType: z.string().optional() }).loose().optional(),
    bullet: z.object({ nestingLevel: z.number().optional() }).loose().optional(),
    suggestedInsertionIds: z.array(z.string()).optional(),
    suggestedDeletionIds: z.array(z.string()).optional(),
  })
  .loose();
type DocsParagraph = z.infer<typeof Paragraph>;

// The explicit recursive types keep Zod's inferred types from instantiating infinitely (TS5115).
type DocsStructural = {
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  paragraph?: DocsParagraph | undefined;
  table?: { tableRows?: { tableCells?: { content?: DocsStructural[] | undefined }[] | undefined }[] | undefined } | undefined;
};
const DocsStructural: z.ZodType<DocsStructural> = z
  .object({
    startIndex: z.number().optional(),
    endIndex: z.number().optional(),
    paragraph: Paragraph.optional(),
    get table() {
      return z
        .object({
          tableRows: z
            .array(
              z
                .object({
                  tableCells: z
                    .array(
                      z
                        .object({
                          get content() {
                            return z.array(DocsStructural).optional();
                          },
                        })
                        .loose(),
                    )
                    .optional(),
                })
                .loose(),
            )
            .optional(),
        })
        .loose()
        .optional();
    },
  })
  .loose();

type DocsTab = {
  tabProperties?: { tabId?: string | undefined; title?: string | undefined } | undefined;
  documentTab?: { body?: { content?: DocsStructural[] | undefined } | undefined } | undefined;
  childTabs?: DocsTab[] | undefined;
};
const DocsTab: z.ZodType<DocsTab> = z
  .object({
    tabProperties: z.object({ tabId: z.string().optional(), title: z.string().optional() }).loose().optional(),
    documentTab: z.object({ body: z.object({ content: z.array(DocsStructural).optional() }).loose().optional() }).loose().optional(),
    get childTabs() {
      return z.array(DocsTab).optional();
    },
  })
  .loose();

/** `documents.get` with `includeTabsContent`. */
export const DocsDocument = z.object({ documentId: z.string(), title: z.string(), revisionId: z.string().optional(), tabs: z.array(DocsTab).optional() }).loose();
export type DocsDocument = z.infer<typeof DocsDocument>;

/** A paragraph's text is cut to this in docs_read's offset list; the full text is in `content`. */
export const PARAGRAPH_TEXT_CHARS = 200;

/** Whether a paragraph shows any suggestion (ids on its runs or on the paragraph): Google leaves them in inline mode, including its default for editors. */
function hasSuggestions(p: DocsParagraph): boolean {
  return !!(p.suggestedInsertionIds?.length || p.suggestedDeletionIds?.length || (p.elements ?? []).some((e) => e.textRun?.suggestedInsertionIds?.length || e.textRun?.suggestedDeletionIds?.length));
}

/** Whether any paragraph in a tab, table cells included, carries a suggestion. */
export function hasSuggestionsDeep(content: DocsStructural[] = []): boolean {
  return content.some((e) => (!!e.paragraph && hasSuggestions(e.paragraph)) || (e.table?.tableRows ?? []).some((r) => (r.tableCells ?? []).some((c) => hasSuggestionsDeep(c.content))));
}

/**
 * The paragraph's text. With `markSuggestions` a suggested run is marked `{+inserted+}` or `[-deleted-]`: Google puts the ids on
 * the text run, or on the paragraph for a whole suggested paragraph. The paragraph's final newline is dropped either way, so
 * the marker closes around it rather than over a stray blank line. The offsets (`docParagraphs`) never use these markers: a
 * marker is not in the document, so an index counted through it would name other text.
 */
function paragraphText(p: DocsParagraph, markSuggestions = false): string {
  const marked = (e: { textRun?: z.infer<typeof TextRun> | undefined }) => {
    const c = e.textRun?.content ?? "";
    if (!markSuggestions || !c) return c;
    if (e.textRun?.suggestedInsertionIds?.length || p.suggestedInsertionIds?.length) return `{+${c}+}`;
    if (e.textRun?.suggestedDeletionIds?.length || p.suggestedDeletionIds?.length) return `[-${c}-]`;
    return c;
  };
  const text = (p.elements ?? []).map(marked).join("");
  return text.replace(/\n([+\-])[}\]]$/, (_, sign) => (sign === "+" ? "+}" : "-]")).replace(/\n$/, "");
}

/** Every paragraph in document order, table cells included, with its start offset: an insert_section index is one of these. */
function docParagraphs(content: DocsStructural[] = []): { index: number; text: string }[] {
  return content.flatMap((e) => (e.paragraph ? [{ index: e.startIndex ?? 0, text: paragraphText(e.paragraph).slice(0, PARAGRAPH_TEXT_CHARS) }] : (e.table?.tableRows ?? []).flatMap((r) => (r.tableCells ?? []).flatMap((c) => docParagraphs(c.content)))));
}

export const paragraphStarts = (content: DocsStructural[] = []): number[] => docParagraphs(content).map((p) => p.index);

/** Light markdown: headings, bullets, tables as pipe rows. */
function docsBodyToMarkdown(content: DocsStructural[] = [], markSuggestions = false): string {
  const out: string[] = [];
  for (const s of content) {
    if (s.paragraph) {
      const text = paragraphText(s.paragraph, markSuggestions);
      const style = s.paragraph.paragraphStyle?.namedStyleType ?? "";
      const h = /^HEADING_(\d)$/.exec(style)?.[1] ?? (style === "TITLE" ? "1" : undefined);
      if (h && text.trim()) out.push(`${"#".repeat(Math.min(6, Number(h)))} ${text.trim()}`);
      else if (s.paragraph.bullet) out.push(`${"  ".repeat(s.paragraph.bullet.nestingLevel ?? 0)}- ${text}`);
      else out.push(text);
    } else if (s.table) {
      for (const row of s.table.tableRows ?? []) {
        out.push(`| ${(row.tableCells ?? []).map((c) => docsBodyToMarkdown(c.content, markSuggestions).replace(/\n+/g, " ").trim()).join(" | ")} |`);
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Markdown for whole blocks, collapsed the way docsBodyToMarkdown collapses the whole tab. */
export const docsMarkdown = (blocks: string[]): string => blocks.join("\n").replace(/\n{3,}/g, "\n\n").trim();

/** A tab split into units a read pages on: a paragraph, or one row of a table, each with its markdown and the paragraphs (offsets and text) inside it. */
export function docBlocks(content: DocsStructural[] = [], markSuggestions = false): { markdown: string; paragraphs: { index: number; text: string }[] }[] {
  return content.flatMap((e) =>
    e.table
      ? (e.table.tableRows ?? []).map((row) => {
          const one: DocsStructural = { table: { tableRows: [row] } };
          return { markdown: docsBodyToMarkdown([one], markSuggestions), paragraphs: docParagraphs([one]) };
        })
      : [{ markdown: docsBodyToMarkdown([e], markSuggestions), paragraphs: docParagraphs([e]) }],
  );
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * One page of `text` from `offset`: at most `maxChars` characters, never splitting a surrogate pair (a page too small to
 * hold one takes the whole pair instead), so concatenating the pages with `next_offset` rebuilds the text exactly and every
 * page advances.
 */
export function pageText(text: string, offset: number, maxChars: number): { text: string; truncated: boolean; next_offset?: number } {
  let start = Math.min(Math.max(0, Math.floor(offset)), text.length);
  if (start > 0 && start < text.length && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start++;
  const limit = Math.max(1, Math.floor(maxChars));
  let end = Math.min(text.length, start + limit);
  if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end--;
  if (end <= start) end = Math.min(text.length, start + 2);
  const more = end < text.length;
  return { text: text.slice(start, end), truncated: more, ...(more ? { next_offset: end } : {}) };
}

/** `text` cut to fit `room` characters (never below a stub), with a marker naming how much was left. */
export function cutText(text: string, room: number): string {
  if (text.length <= room) return text;
  const cap = Math.max(200, room);
  return `${text.slice(0, cap)}\n[cut: ${text.length - cap} more chars; this block is too large for one reply]`;
}

export function flattenTabs(tabs: DocsTab[] = [], depth = 0): { id: string; title: string; depth: number; tab: DocsTab }[] {
  return tabs.flatMap((t) => [{ id: t.tabProperties?.tabId ?? "", title: t.tabProperties?.title ?? "", depth, tab: t }, ...flattenTabs(t.childTabs, depth + 1)]);
}

type FlatTab = ReturnType<typeof flattenTabs>[number];

/** The tab a read or an edit names, by id or title: a title two tabs share is refused, never guessed, and an unknown tab is never replaced by the first. */
export function findTab(tabs: FlatTab[], wanted: string): FlatTab {
  const byId = tabs.find((t) => t.id === wanted);
  if (byId) return byId;
  const byTitle = tabs.filter((t) => t.title.toLowerCase() === wanted.toLowerCase());
  if (byTitle.length === 1) return byTitle[0]!;
  const list = tabs.map((t) => `"${t.title}" (${t.id})`).join(", ") || "none";
  throw new Refused(byTitle.length > 1 ? `several tabs are titled "${wanted}": use the tab id; the document's tabs are ${list}` : `no tab "${wanted}" in this document (it may have been deleted): the document's tabs are ${list}`);
}

export function docIdFrom(input: string): { id: string; tab?: string | undefined } {
  const id = fileIdFrom(input);
  const tab = /[?&#]tab=([A-Za-z0-9._-]+)/.exec(input)?.[1];
  return { id, tab };
}
