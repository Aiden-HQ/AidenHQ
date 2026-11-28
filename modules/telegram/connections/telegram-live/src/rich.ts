// A TDLib rich message (messageRichMessage: a tree of page blocks over rich texts) as the formattedText every other message
// has, so text, mentions and links reach the warehouse, triage and the read tools the same way. Blocks come out in order, one
// per line; a link keeps its URL in the text ("label (url)"); media blocks contribute only their captions.
import type * as Td from "./tdlib-types.js";

type Node = { _: string; [k: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as Node)._ === "string";

export function richFormatted(m: Td.richMessage): Td.formattedText {
  const entities: Td.textEntity[] = [];
  let text = "";
  let inline = false; // the next block continues the current line (after a list label)
  const line = () => {
    if (inline) inline = false;
    else if (text && !text.endsWith("\n")) text += "\n";
  };
  const entity = (start: number, type: Td.TextEntityType) => {
    if (text.length > start) entities.push({ _: "textEntity", offset: start, length: text.length - start, type });
  };

  function rich(t: unknown): void {
    if (!isNode(t)) return;
    const start = text.length;
    switch (t._) {
      case "richTextPlain":
        text += t.text as string;
        return;
      case "richTexts":
        for (const x of t.texts as unknown[]) rich(x);
        return;
      case "richTextCustomEmoji":
        text += t.alternative_text as string;
        return;
      case "richTextMathematicalExpression":
        text += t.expression as string;
        return;
      case "richTextUrl":
      case "richTextReferenceLink":
      case "richTextAnchorLink": {
        rich(t.text);
        const label = text.slice(start);
        const url = t.url as string;
        if (url && label !== url) text += ` (${url})`;
        return;
      }
      case "richTextMention":
        rich(t.text);
        return entity(start, { _: "textEntityTypeMention" });
      case "richTextMentionName":
        rich(t.text);
        return entity(start, { _: "textEntityTypeMentionName", user_id: t.user_id as number });
      default: // bold, italic, fixed, hashtag, diff, reference...: their inner text; icons, anchors and buttons have none
        rich(t.text);
    }
  }

  function block(b: unknown): void {
    if (!isNode(b)) return;
    switch (b._) {
      case "pageBlockThinking":
      case "pageBlockEmbedded":
      case "pageBlockMap":
        return;
      case "pageBlockMathematicalExpression":
        line();
        text += b.expression as string;
        return;
      case "pageBlockList":
        for (const it of b.items as Node[]) {
          line();
          text += `${it.has_checkbox ? (it.is_checked ? "[x] " : "[ ] ") : ""}${it.label as string} `;
          inline = true;
          blocks(it.blocks);
        }
        return;
      case "pageBlockTable":
        line();
        rich(b.caption);
        for (const row of b.cells as Node[][]) {
          line();
          row.forEach((c, i) => {
            if (i) text += " | ";
            rich(c.text);
          });
        }
        return;
      case "pageBlockChatLink":
        line();
        text += b.title as string;
        return;
      default:
        // Every other block: its rich texts (title, paragraph, quote, caption, header...) then its child blocks, in field order.
        for (const v of Object.values(b)) {
          if (Array.isArray(v)) blocks(v);
          else if (isNode(v)) {
            if (v._.startsWith("richText")) {
              line();
              rich(v);
            } else block(v);
          }
        }
    }
  }
  const blocks = (xs: unknown) => {
    if (Array.isArray(xs)) for (const x of xs) block(x);
  };

  blocks(m.blocks);
  return { _: "formattedText", text: text.trim(), entities };
}
