import type { Expected } from "./source-suite.ts";

// What the whatsapp scenario leaves (modules/whatsapp/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const whatsapp: Expected = {
  rows: {
    chat: { n: 3, has: [
      {"name": "Synthetic Crew", "type": "group", "muted": true, "archived": false, "chat_jid": "1203-1@g.us", "member_count": 3},
      {"name": "Sam Example", "type": "dm", "muted": true, "archived": false, "chat_jid": "5551@s.whatsapp.net", "member_count": null},
      {"name": null, "type": "dm", "muted": false, "archived": false, "chat_jid": "lid9@lid", "member_count": null},
    ] },
    message: { n: 7, has: [
      {"text": "", "deleted": true, "sent_at": "2026-12-06T12:02:00.000Z", "chat_jid": "1203-1@g.us", "outgoing": false, "edited_at": null, "media_kind": null, "message_id": "G1", "sender_jid": "5552@s.whatsapp.net", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": null, "deleted": false, "sent_at": "2026-12-06T12:03:00.000Z", "chat_jid": "1203-1@g.us", "outgoing": false, "edited_at": null, "media_kind": "image", "message_id": "G2", "sender_jid": "5552@s.whatsapp.net", "mentions_me": true, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text G3", "deleted": false, "sent_at": "2026-12-06T12:03:00.000Z", "chat_jid": "1203-1@g.us", "outgoing": false, "edited_at": null, "media_kind": null, "message_id": "G3", "sender_jid": "5552@s.whatsapp.net", "mentions_me": true, "replies_to_me": false, "text_truncated": false, "thread_root_id": "G1", "reply_to_message_id": "G1"},
      {"text": "synthetic text D0", "deleted": false, "sent_at": "2026-12-05T12:00:00.000Z", "chat_jid": "5551@s.whatsapp.net", "outgoing": false, "edited_at": null, "media_kind": null, "message_id": "D0", "sender_jid": "5551@s.whatsapp.net", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text M1, edited", "deleted": false, "sent_at": "2026-12-06T12:01:00.000Z", "chat_jid": "5551@s.whatsapp.net", "outgoing": false, "edited_at": "2026-12-06T12:05:00.000Z", "media_kind": null, "message_id": "M1", "sender_jid": "5551@s.whatsapp.net", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text M2", "deleted": false, "sent_at": "2026-12-06T12:04:00.000Z", "chat_jid": "5551@s.whatsapp.net", "outgoing": true, "edited_at": null, "media_kind": null, "message_id": "M2", "sender_jid": "111@s.whatsapp.net", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "", "deleted": true, "sent_at": "2026-12-06T11:58:00.000Z", "chat_jid": "lid9@lid", "outgoing": false, "edited_at": null, "media_kind": null, "message_id": "X1", "sender_jid": "lid9@lid", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
    ] },
    reaction: { n: 1, has: [
      {"emoji": "+", "reactor": "5551@s.whatsapp.net", "chat_jid": "5551@s.whatsapp.net", "message_id": "M1"},
    ] },
    users: { n: 3, has: [
      {"email": null, "handle": "5551", "is_bot": false, "user_id": "5551@s.whatsapp.net", "display_name": "Sam Example"},
      {"email": null, "handle": "5552", "is_bot": false, "user_id": "5552@s.whatsapp.net", "display_name": null},
      {"email": null, "handle": null, "is_bot": false, "user_id": "lid9@lid", "display_name": null},
    ] },
  },
  events: ["whatsapp_account:1203-1@g.us:G1:deleted", "whatsapp_account:1203-1@g.us:G3", "whatsapp_account:5551@s.whatsapp.net:D0", "whatsapp_account:5551@s.whatsapp.net:M1", "whatsapp_account:5551@s.whatsapp.net:M1:1796558700:ab12cd34", "whatsapp_account:5551@s.whatsapp.net:M2", "whatsapp_account:lid9@lid:X1", "whatsapp_account:lid9@lid:X1:deleted"],
};
