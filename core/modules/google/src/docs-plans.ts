import { z, type PlanResult } from "@aidenhq/core-sdk";
import { Refused, request } from "./client.ts";
import { docIdFrom, DocsDocument, flattenTabs, paragraphStarts } from "./doc-text.ts";
import type { Ctx } from "./tool.ts";

// Docs writes as plans: one documents.batchUpdate (or a create then a batchUpdate on the new id), JSON throughout so one
// `verify.format: json` covers every op. Lookups a write needs (the tab, the revision) are GETs in the plan.

const MAX_JSON = 90_000;
const tooBig = (v: unknown) => JSON.stringify(v).length <= MAX_JSON;
const BIG = `over ${MAX_JSON.toLocaleString("en-US")} characters in all: split it into several writes`;
const doc = z.string().min(5).max(2000);
const tab = z.string().max(200).optional().describe("The tab to change (id or title from docs_read); required when the document has several tabs");
const Block = z.object({ text: z.string().max(10_000), namedStyle: z.enum(["HEADING_1", "HEADING_2", "NORMAL"]).optional(), bullet: z.boolean().optional() }).strict();

export const DocsChange = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create"), title: z.string().min(1).max(500), markdown: z.string().min(1).max(MAX_JSON) }).strict(),
  z.object({ op: z.literal("append"), document: doc, text: z.string().min(1).max(MAX_JSON), tab_id: tab }).strict(),
  z.object({ op: z.literal("replace_text"), document: doc, find: z.string().min(1).max(10_000), replacement: z.string().max(MAX_JSON), tab_id: tab }).strict(),
  z
    .object({
      op: z.literal("insert_section"),
      document: doc,
      index: z.number().int().min(1),
      revision_id: z.string().min(1).max(200).describe("The revision_id docs_read answered with the offset: the write is refused if the document changed since"),
      blocks: z.array(Block).min(1).max(200).refine(tooBig, BIG),
      tab_id: tab,
    })
    .strict(),
  z
    .object({
      op: z.literal("batch_update"),
      document: doc,
      requests: z.array(z.record(z.string(), z.unknown())).min(1).max(100).refine(tooBig, BIG),
      write_mode: z.enum(["EDIT", "SUGGEST"]).optional().describe("SUGGEST: insertions and deletions land as suggestions to accept or reject; EDIT (the Google default): apply them directly"),
      revision_id: z.string().min(1).max(200).optional().describe("The revision_id docs_read answered: the write is refused if the document changed since (requiredRevisionId), so indexes chosen from that read are not applied to different text"),
    })
    .strict(),
]);
type DocsChange = z.infer<typeof DocsChange>;
type SectionBlock = { text: string; namedStyle?: "HEADING_1" | "HEADING_2" | "HEADING_3" | "NORMAL" | undefined; bullet?: boolean | undefined; bold?: [number, number][] };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// tableCellLocation holds its tab in the nested tableStartLocation, which is the target found when walking into it.
const TARGET_KEYS = ["range", "location", "endOfSegmentLocation", "tableStartLocation", "sectionBreakLocation"];

/** What a raw documents.batchUpdate request edits, as the refusal for a tab-scoped URL: undefined when every target names the tab. Hyperlink destinations (`link`) are never read as targets. */
function tabProblem(request: Record<string, unknown>, tabId: string): string | undefined {
  let found = 0;
  let stray = false;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isMap(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (k === "link") continue;
      if (TARGET_KEYS.includes(k) && isMap(x)) {
        found++;
        if (x.tabId !== tabId) stray = true;
      } else if (k === "tabsCriteria" && isMap(x)) {
        found++;
        if (!Array.isArray(x.tabIds) || x.tabIds.length !== 1 || x.tabIds[0] !== tabId) stray = true;
      } else walk(x);
    }
  };
  // An operation that names its tab directly (updateDocumentStyle, deleteTab and the like) targets that tab.
  for (const op of Object.values(request)) {
    if (isMap(op) && Object.hasOwn(op, "tabId")) {
      found++;
      if (op.tabId !== tabId) stray = true;
    }
  }
  walk(request);
  if (!found) return `${Object.keys(request)[0] ?? "a request"} names no location, range or tabsCriteria`;
  return stray ? `${Object.keys(request)[0] ?? "a request"} does not name only that tab` : undefined;
}

/** Google's enum calls an ordinary paragraph NORMAL_TEXT; the tool's `NORMAL` (and no style at all) is that. */
const googleStyle = (style: SectionBlock["namedStyle"]) => (!style || style === "NORMAL" ? "NORMAL_TEXT" : style);

/**
 * One paragraph per block, inserted as a single run at `index`. Every inserted paragraph gets its style set explicitly and, when it is not a bullet, its inherited bullet removed, so the
 * paragraph the run lands in front of never leaks its list or heading into the new text. An empty bullet is its newline alone, which still takes a bullet. Bullets go last: they only
 * strip leading tabs, and the blocks hold none, so the indexes computed here stay exact.
 */
function sectionRequests(index: number, blocks: SectionBlock[], tabId?: string): { requests: unknown[]; end: number } {
  const range = (startIndex: number, endIndex: number) => ({ startIndex, endIndex, ...(tabId ? { tabId } : {}) });
  const spans: { start: number; end: number; block: SectionBlock }[] = [];
  let at = index;
  for (const block of blocks) {
    // Docs strips control and private-use characters on insert, which would shift every later range.
    if (/[\u0000-\u001F\uE000-\uF8FF]/.test(block.text)) throw new Refused("a block's text is one line with no tabs or control characters: use one block per paragraph");
    spans.push({ start: at, end: at + block.text.length + 1, block });
    at += block.text.length + 1;
  }
  const requests: unknown[] = [{ insertText: { location: { index, ...(tabId ? { tabId } : {}) }, text: blocks.map((b) => `${b.text}\n`).join("") } }];
  // A deleted bullet leaves its nesting as indentation, so the plain paragraphs' indent is reset after it.
  for (const s of spans) if (!s.block.bullet) requests.push({ deleteParagraphBullets: { range: range(s.start, s.end) } });
  for (const s of spans) {
    const flat = s.block.bullet ? {} : { indentStart: { unit: "PT" }, indentFirstLine: { unit: "PT" } };
    requests.push({ updateParagraphStyle: { range: range(s.start, s.end), paragraphStyle: { namedStyleType: googleStyle(s.block.namedStyle), ...flat }, fields: s.block.bullet ? "namedStyleType" : "namedStyleType,indentStart,indentFirstLine" } });
    for (const [from, to] of s.block.bold ?? []) requests.push({ updateTextStyle: { range: range(s.start + from, s.start + to), textStyle: { bold: true }, fields: "bold" } });
  }
  // Consecutive bullets form one list.
  for (let i = 0; i < spans.length; i++) {
    if (!spans[i]?.block.bullet) continue;
    let j = i;
    while (spans[j + 1]?.block.bullet) j++;
    requests.push({ createParagraphBullets: { range: range(spans[i]?.start ?? index, spans[j]?.end ?? index), bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
    i = j;
  }
  return { requests, end: at };
}

/** Markdown as blocks: `#`..`###` headings, `-`/`*`/`1.` list items and `**bold**`, one paragraph per non-blank line. */
function markdownBlocks(markdown: string): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.replace(/[\u0000-\u001F\uE000-\uF8FF]/g, " ").trimEnd();
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const body = heading?.[2] ?? item?.[1] ?? line.trim();
    let text = "";
    const bold: [number, number][] = [];
    let last = 0;
    for (const m of body.matchAll(/\*\*(.+?)\*\*/g)) {
      text += body.slice(last, m.index);
      bold.push([text.length, text.length + (m[1]?.length ?? 0)]);
      text += m[1] ?? "";
      last = m.index + m[0].length;
    }
    text += body.slice(last);
    const level = heading ? Math.min(3, heading[1]?.length ?? 1) : 0;
    blocks.push({ text, bold, ...(level ? { namedStyle: level === 1 ? "HEADING_1" : level === 2 ? "HEADING_2" : "HEADING_3" } : {}), ...(item && !heading ? { bullet: true } : {}) });
  }
  return blocks;
}

export async function docsPlan(o: DocsChange, c: Ctx): Promise<PlanResult> {
  const docs = `${c.g.api.docs}/v1/documents`;
  if (o.op === "create") {
    // An empty Doc, then its text as formatted paragraphs from index 1, the new id carried by a response reference.
    const blocks = markdownBlocks(o.markdown);
    const create = request("POST", docs, { body: { title: o.title } });
    if (!blocks.length) return { requests: [create] };
    return { requests: [create, { method: "POST", path: [`${docs}/`, { $ref: "0#/documentId" }, ":batchUpdate"], body: { requests: sectionRequests(1, blocks).requests } }] };
  }
  const { id, tab: urlTab } = docIdFrom(o.document);
  const url = `${docs}/${encodeURIComponent(id)}:batchUpdate`;
  if (o.op === "batch_update") {
    // Google's own documents.batchUpdate requests, untouched. Every request must name the tab, not just one: a request without
    // one is applied to the document's first tab, which a tab-scoped URL did not ask for.
    if (urlTab) {
      const problems = o.requests.map((r) => tabProblem(r, urlTab));
      const stray = problems.findIndex((p) => p);
      if (stray >= 0) throw new Refused(`the document URL names tab ${urlTab}, but request ${stray + 1} of ${o.requests.length} (${problems[stray]}): add tabId: "${urlTab}" to each request's location/range (or tabsCriteria), or use a URL without ?tab= if it means the first tab (docs_read lists the tabs)`);
    }
    const writeControl = o.write_mode || o.revision_id ? { ...(o.write_mode ? { writeMode: o.write_mode } : {}), ...(o.revision_id ? { requiredRevisionId: o.revision_id } : {}) } : undefined;
    return { requests: [request("POST", url, { body: { requests: o.requests, ...(writeControl ? { writeControl } : {}) } })] };
  }
  // An insert_section also reads each tab's paragraphs, to check its offset and to bind the write to the revision it was checked against.
  const fields = o.op === "insert_section" ? "documentId,title,revisionId,tabs" : "documentId,title,tabs(tabProperties(tabId,title),childTabs)";
  const current = await c.g.get(DocsDocument, `${docs}/${encodeURIComponent(id)}`, { includeTabsContent: true, fields });
  const tabs = flattenTabs(current.tabs);
  const wanted = o.tab_id ?? urlTab;
  // A document with several tabs needs the one to change named; an unknown tab is refused, never replaced by the first.
  if (!wanted && tabs.length > 1) throw new Refused(`this document has ${tabs.length} tabs: pass tab_id (see docs_read for the list) or a URL with ?tab=`);
  const byTitle = wanted ? tabs.filter((t) => t.title.toLowerCase() === wanted.toLowerCase()) : [];
  const found = wanted ? (tabs.find((t) => t.id === wanted) ?? (byTitle.length === 1 ? byTitle[0] : undefined)) : tabs[0];
  if (!found) throw new Refused(`${byTitle.length > 1 ? `several tabs are titled "${wanted}": use tab_id` : `no tab "${wanted}" in this document`} (docs_read lists the tabs)`);
  // The URL's tab and tab_id must agree: a stale argument never moves the edit to another tab.
  if (urlTab && o.tab_id !== undefined && found.id !== urlTab) throw new Refused(`the document URL names tab ${urlTab} and tab_id names ${found.id}: pass one of them, or make them agree`);
  if (o.op === "insert_section") {
    const starts = paragraphStarts(found.tab.documentTab?.body?.content);
    // The index was chosen from a read of one revision: a document changed since can hold a different paragraph there.
    if (current.revisionId !== o.revision_id) throw new Refused(`the document changed since revision ${o.revision_id} (now ${current.revisionId ?? "unknown"}): read it again with docs_read and pass the offset and revision_id it answers`);
    // Offsets only: paragraph text is untrusted document content and this error is not fenced as such.
    if (!starts.includes(o.index)) throw new Refused(`index ${o.index} is not the start of a paragraph in this tab; the paragraph starts, in order: ${starts.slice(0, 200).join(", ")}${starts.length > 200 ? ` … (${starts.length} in all: docs_read lists every one)` : ""}`);
    const { requests } = sectionRequests(o.index, o.blocks, found.id);
    return { requests: [request("POST", url, { body: { requests, ...(current.revisionId ? { writeControl: { requiredRevisionId: current.revisionId } } : {}) } })] };
  }
  const one =
    o.op === "append"
      ? { insertText: { endOfSegmentLocation: { segmentId: "", tabId: found.id }, text: `\n${o.text}` } }
      : { replaceAllText: { containsText: { text: o.find, matchCase: true }, replaceText: o.replacement, tabsCriteria: { tabIds: [found.id] } } };
  return { requests: [request("POST", url, { body: { requests: [one] } })] };
}
