import type { Expected } from "./source-suite.ts";

// What the telegram scenario leaves (modules/telegram/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const telegram: Expected = {
  rows: {
    chat: { n: 2, has: [
      {"type": "dm", "muted": false, "title": "Sam Example (renamed)", "chat_id": "7", "folders": [], "archived": false, "member_count": null},
      {"type": "group", "muted": true, "title": "Synthetic Crew", "chat_id": "8", "folders": [], "archived": false, "member_count": null},
    ] },
    message: { n: 9, has: [
      {"text": "synthetic text 1", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-01T12:00:00.000Z", "outgoing": false, "topic_id": null, "edited_at": null, "sender_id": "20", "media_kind": null, "message_id": "1", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text 10, edited", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-06T12:01:00.000Z", "outgoing": false, "topic_id": null, "edited_at": "2026-12-06T12:07:00.000Z", "sender_id": "20", "media_kind": null, "message_id": "10", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text 14", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-06T12:05:00.000Z", "outgoing": true, "topic_id": null, "edited_at": null, "sender_id": "42", "media_kind": null, "message_id": "14", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text 15", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-06T12:06:00.000Z", "outgoing": true, "topic_id": null, "edited_at": null, "sender_id": "42", "media_kind": null, "message_id": "15", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text 2", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-03T12:00:00.000Z", "outgoing": false, "topic_id": null, "edited_at": null, "sender_id": "20", "media_kind": null, "message_id": "2", "mentions_me": false, "replies_to_me": true, "text_truncated": false, "thread_root_id": "1", "reply_to_message_id": "1"},
      {"text": "synthetic text 5", "media": null, "chat_id": "7", "deleted": false, "sent_at": "2026-12-05T12:00:00.000Z", "outgoing": false, "topic_id": null, "edited_at": null, "sender_id": "20", "media_kind": null, "message_id": "5", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "", "media": null, "chat_id": "8", "deleted": true, "sent_at": "2026-12-06T12:02:00.000Z", "outgoing": false, "topic_id": null, "edited_at": null, "sender_id": "20", "media_kind": null, "message_id": "11", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": "synthetic text 12", "media": null, "chat_id": "8", "deleted": false, "sent_at": "2026-12-06T12:03:00.000Z", "outgoing": false, "topic_id": "4", "edited_at": null, "sender_id": "20", "media_kind": null, "message_id": "12", "mentions_me": true, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
      {"text": null, "media": {"kind": "photo", "size": 2048}, "chat_id": "8", "deleted": false, "sent_at": "2026-12-04T12:00:00.000Z", "outgoing": false, "topic_id": null, "edited_at": null, "sender_id": "20", "media_kind": "photo", "message_id": "3", "mentions_me": false, "replies_to_me": false, "text_truncated": false, "thread_root_id": null, "reply_to_message_id": null},
    ] },
    reaction: { n: 1, has: [
      {"chat_id": "7", "reactions": [{"mine": false, "count": 1, "reaction": "👍"}], "message_id": "10"},
    ] },
    users: { n: 1, has: [
      {"email": null, "handle": "sam", "is_bot": false, "user_id": "20", "display_name": "Sam Example"},
    ] },
  },
  events: ["telegram_account:7:1", "telegram_account:7:10", "telegram_account:7:10:1796558820:ab12cd34", "telegram_account:7:14", "telegram_account:7:2", "telegram_account:8:11:deleted", "telegram_account:8:12"],
};
