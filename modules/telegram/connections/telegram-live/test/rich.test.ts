import { describe, expect, it } from "bun:test";
import { classify, formatted } from "../src/filter.js";
import { contentCols } from "../src/sources.js";
import type * as Td from "../src/tdlib-types.js";

const plain = (text: string) => ({ _: "richTextPlain", text });
const para = (...texts: unknown[]) => ({ _: "pageBlockParagraph", text: { _: "richTexts", texts } });

const content = {
  _: "messageRichMessage",
  message: {
    _: "richMessage", is_rtl: false, is_full: true,
    blocks: [
      { _: "pageBlockTitle", title: plain("HubSpot structure") },
      para(plain("Deals live on "), { _: "richTextBold", text: plain("Company") }, plain(", see "), { _: "richTextUrl", text: plain("the doc"), url: "https://example.com/doc", is_cached: false }, plain(". cc "), { _: "richTextMentionName", text: plain("Mudit"), user_id: 42 }),
      { _: "pageBlockList", items: [
        { _: "pageBlockListItem", label: "1.", has_checkbox: false, is_checked: false, blocks: [para(plain("Contacts"))] },
        { _: "pageBlockListItem", label: "2.", has_checkbox: false, is_checked: false, blocks: [para(plain("Companies"))] },
      ] },
      { _: "pageBlockPhoto", url: "", has_spoiler: false, caption: { _: "pageBlockCaption", text: plain("diagram"), credit: { _: "richTexts", texts: [] } } },
      { _: "pageBlockDivider" },
    ],
  },
} as unknown as Td.MessageContent;

describe("rich messages", () => {
  it("keep their text, links and mentions, and stay media_kind richMessage", () => {
    const f = formatted(content)!;
    expect(f.text).toBe("HubSpot structure\nDeals live on Company, see the doc (https://example.com/doc). cc Mudit\n1. Contacts\n2. Companies\ndiagram");
    expect(f.entities).toEqual([{ _: "textEntity", offset: f.text.indexOf("Mudit"), length: 5, type: { _: "textEntityTypeMentionName", user_id: 42 } }]);
    expect(contentCols(content)).toMatchObject({ text: f.text, media_kind: "richMessage" });
  });

  it("is an event and mentions the owner like any text message", () => {
    const m = { _: "message", id: 1, chat_id: -1, sender_id: { _: "messageSenderUser", user_id: 7 }, is_outgoing: false, contains_unread_mention: false, date: 1_800_000_000, content } as unknown as Td.message;
    const v = classify(m, { chat: { id: -1, type: "group", muted: true }, me: { user_id: 42, usernames: [], name: "Owner" }, setting: "tagged", excluded: new Set(), isOwnMessage: () => false, agentSent: false, history: false });
    expect(v).toMatchObject({ store: true, event: true, mentions_me: true });
  });
});
