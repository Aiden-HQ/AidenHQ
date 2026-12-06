// A TDLib rich message (a tree of page blocks over rich texts) as the formattedText every other message has: blocks in order, one per line; a link keeps its URL ("label (url)"); media blocks contribute only captions.
import type { TdClient } from "./td.js";
import type * as Td from "./tdlib-types.js";

type Node = { _: string; [k: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && typeof (v as Node)._ === "string"; // as: a rich node's fields are unknown; its `_` fixes them

/** The message's content, with an incomplete rich message (`is_full: false`) fetched in full: its blocks are a preview until `getFullRichMessage`. A failed fetch keeps the preview. */
export async function fullContent(td: Pick<TdClient, "invoke">, m: { chat_id: number; id: number }, c: Td.MessageContent): Promise<Td.MessageContent> {
  if (c._ !== "messageRichMessage" || c.message.is_full) return c;
  // ignore: a failed read reads as none
  const full = await td.invoke<Td.richMessage>({ _: "getFullRichMessage", chat_id: m.chat_id, message_id: m.id }).catch(() => undefined);
  return full ? { ...c, message: full } : c;
}

export function richFormatted(m: Td.richMessage): Td.formattedText {
  const entities: Td.textEntity[] = [];
  let text = "";
  let inline = false; // the next block continues the current line (after a list label)
  const line = () => {
    if (inline) inline = false;
    else if (text && !text.endsWith("\n")) text += "\n";
  };
  const entity = (start: number, type: Td.TextEntityType, length = text.length - start) => {
    if (length > 0) entities.push({ _: "textEntity", offset: start, length, type });
  };

  function rich(t: unknown): void {
    if (!isNode(t)) return;
    const start = text.length;
    switch (t._) {
      case "richTextPlain":
        text += t.text as string; // as: a rich node's fields are unknown; its `_` fixes them
        return;
      case "richTexts":
        for (const x of t.texts as unknown[]) rich(x); // as: a rich node's fields are unknown; its `_` fixes them
        return;
      case "richTextCustomEmoji":
        text += t.alternative_text as string; // as: a rich node's fields are unknown; its `_` fixes them
        return;
      case "richTextMathematicalExpression":
        text += t.expression as string; // as: a rich node's fields are unknown; its `_` fixes them
        return;
      case "richTextUrl":
      case "richTextReferenceLink":
      case "richTextAnchorLink":
      case "richTextEmailAddress":
      case "richTextPhoneNumber": {
        rich(t.text);
        const label = text.slice(start);
        // An email and a phone number keep the address or number, which lives in its own field rather than in `url`.
        const dest = t._ === "richTextEmailAddress" ? (t.email_address as string) : t._ === "richTextPhoneNumber" ? (t.phone_number as string) : (t.url as string); // as: a rich node's fields are unknown; its `_` fixes them
        if (dest && label !== dest) text += ` (${dest})`;
        return;
      }
      case "richTextMention": {
        rich(t.text);
        const handle = `@${t.username as string}`; // as: a rich node's fields are unknown; its `_` fixes them
        // mentionsMe matches the entity's text against the owner's handles, so a label that isn't the handle gets it appended.
        if (text.slice(start).toLowerCase() === handle.toLowerCase()) return entity(start, { _: "textEntityTypeMention" });
        text += " (";
        const at = text.length;
        text += `${handle})`;
        return entity(at, { _: "textEntityTypeMention" }, handle.length);
      }
      case "richTextMentionName":
        rich(t.text);
        return entity(start, { _: "textEntityTypeMentionName", user_id: t.user_id as number }); // as: a rich node's fields are unknown; its `_` fixes them
      case "richTextButton":
        return button(t.button);
      default: // bold, italic, fixed, hashtag, diff, reference...: their inner text; icons and anchors have none
        rich(t.text);
    }
  }

  function button(b: unknown): void {
    if (!isNode(b)) return;
    rich(b.text);
    const type = b.type;
    // The URL-bearing button types: URL, login URL and Web App all carry their destination in `url`.
    if (isNode(type) && (type._ === "inlineKeyboardButtonTypeUrl" || type._ === "inlineKeyboardButtonTypeLoginUrl" || type._ === "inlineKeyboardButtonTypeWebApp") && type.url)
      text += ` (${type.url as string})`; // as: a rich node's fields are unknown; its `_` fixes them
  }

  function block(b: unknown): void {
    if (!isNode(b)) return;
    switch (b._) {
      case "pageBlockThinking":
        return;
      case "pageBlockButtonRow":
        line();
        (b.buttons as unknown[]).forEach((x, i) => { // as: a rich node's fields are unknown; its `_` fixes them
          if (i) text += " | ";
          button(x);
        });
        return;
      case "pageBlockMathematicalExpression":
        line();
        text += b.expression as string; // as: a rich node's fields are unknown; its `_` fixes them
        return;
      case "pageBlockList":
        for (const it of b.items as Node[]) { // as: a rich node's fields are unknown; its `_` fixes them
          line();
          text += `${it.has_checkbox ? (it.is_checked ? "[x] " : "[ ] ") : ""}${it.label as string} `; // as: a rich node's fields are unknown; its `_` fixes them
          inline = true;
          blocks(it.blocks);
          inline = false;
        }
        return;
      case "pageBlockTable":
        line();
        rich(b.caption);
        for (const row of b.cells as Node[][]) { // as: a rich node's fields are unknown; its `_` fixes them
          line();
          row.forEach((c, i) => {
            if (i) text += " | ";
            rich(c.text);
          });
        }
        return;
      case "pageBlockChatLink":
        line();
        text += b.title as string; // as: a rich node's fields are unknown; its `_` fixes them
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
  return { _: "formattedText", text, entities };
}
