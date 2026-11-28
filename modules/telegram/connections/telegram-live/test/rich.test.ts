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
      para(plain("Deals live on "), { _: "richTextBold", text: plain("Company") }, plain(", see "), { _: "richTextUrl", text: plain("the doc"), url: "https://example.com/doc", is_cached: false }, plain(". cc "), { _: "richTextMentionName", text: plain("Alex"), user_id: 42 }, plain(" and "), { _: "richTextMention", text: plain("the owner"), username: "someone" }),
      { _: "pageBlockList", items: [
        { _: "pageBlockListItem", label: "1.", has_checkbox: false, is_checked: false, blocks: [para(plain("Contacts"))] },
        { _: "pageBlockListItem", label: "2.", has_checkbox: false, is_checked: false, blocks: [para(plain("Companies"))] },
      ] },
      { _: "pageBlockPhoto", url: "", has_spoiler: false, caption: { _: "pageBlockCaption", text: plain("diagram"), credit: { _: "richTexts", texts: [] } } },
      { _: "pageBlockMap", location: {}, zoom: 1, width: 1, height: 1, caption: { _: "pageBlockCaption", text: plain("office map") } },
      { _: "pageBlockButtonRow", buttons: [{ _: "inlineButton", text: plain("Open"), style: { _: "buttonStyleDefault" }, type: { _: "inlineKeyboardButtonTypeUrl", url: "https://example.com/open" } }] },
      { _: "pageBlockDivider" },
    ],
  },
} as unknown as Td.MessageContent;

describe("rich messages", () => {
  it("keep their text, links and mentions, and stay media_kind richMessage", () => {
    const f = formatted(content)!;
    expect(f.text).toBe("HubSpot structure\nDeals live on Company, see the doc (https://example.com/doc). cc Alex and the owner (@someone)\n1. Contacts\n2. Companies\ndiagram\noffice map\nOpen (https://example.com/open)");
    expect(f.entities).toEqual([
      { _: "textEntity", offset: f.text.indexOf("Alex"), length: 4, type: { _: "textEntityTypeMentionName", user_id: 42 } },
      { _: "textEntity", offset: f.text.indexOf("@someone"), length: 8, type: { _: "textEntityTypeMention" } },
    ]);
    expect(contentCols(content)).toMatchObject({ text: f.text, media_kind: "richMessage" });
  });

  it("is an event and mentions the owner like any text message", () => {
    const m = { _: "message", id: 1, chat_id: -1, sender_id: { _: "messageSenderUser", user_id: 7 }, is_outgoing: false, contains_unread_mention: false, date: 1_800_000_000, content } as unknown as Td.message;
    const v = classify(m, { chat: { id: -1, type: "group", muted: true }, me: { user_id: 42, usernames: [], name: "Owner" }, setting: "tagged", excluded: new Set(), isOwnMessage: () => false, agentSent: false, history: false });
    expect(v).toMatchObject({ store: true, event: true, mentions_me: true });
  });
});

describe("rich message destinations", () => {
  const flatten = (blocks: unknown[]) => formatted({ _: "messageRichMessage", message: { _: "richMessage", is_rtl: false, is_full: true, blocks } } as unknown as Td.MessageContent)!.text;

  it("keeps an email and a phone number beside their labels", () => {
    expect(flatten([para(
      { _: "richTextEmailAddress", text: plain("Contact us"), email_address: "team@example.com" },
      plain(" or "),
      { _: "richTextPhoneNumber", text: plain("Call"), phone_number: "+15551234567" },
    )])).toBe("Contact us (team@example.com) or Call (+15551234567)");
  });

  it("keeps the URL of a login and a Web App button, not only a plain URL button", () => {
    const button = (text: string, type: unknown) => ({ _: "inlineButton", text: plain(text), style: { _: "buttonStyleDefault" }, type });
    expect(flatten([{ _: "pageBlockButtonRow", buttons: [
      button("Sign in", { _: "inlineKeyboardButtonTypeLoginUrl", url: "https://example.com/login", id: 1, forward_text: "" }),
      button("Open app", { _: "inlineKeyboardButtonTypeWebApp", url: "https://example.com/app" }),
    ] }])).toBe("Sign in (https://example.com/login) | Open app (https://example.com/app)");
  });
});
