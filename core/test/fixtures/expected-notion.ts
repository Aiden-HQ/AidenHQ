import type { Expected } from "./source-suite.ts";

// What the notion scenario leaves (modules/notion/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const notion: Expected = {
  rows: {
    page: { n: 3, has: [
      {"page_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "type": "page", "title": "Marketing", "url": "https://app.notion.com/p/aaaaaaaabbbbccccddddeeeeeeeeeeee?pvs=4", "last_edited_at": null, "workspace": "w1"},
      {"page_id": "p1", "type": "page", "title": "Plan", "url": "https://n.so/p1", "last_edited_at": null, "workspace": "w1"},
      {"page_id": "p2", "type": "page", "title": "Old page", "url": "https://n.so/p2", "last_edited_at": null, "workspace": "w1"},
    ] },
    page_comments: { n: 3, has: [
      {"page_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "title": "Marketing", "url": "https://app.notion.com/p/aaaaaaaabbbbccccddddeeeeeeeeeeee?pvs=4", "comments_hash": "e3b0c44298fc1c14", "comments_text": "", "mentions_me": false, "owner_in": false, "workspace": "w1"},
      {"page_id": "p1", "title": "Plan", "url": "https://n.so/p1", "comments_hash": "c9e6fb43fd606775", "comments_text": "<comment by-you=\"true\" user-url=\"user://ABCD-1234/sam@example.com\">my note</comment>\n<comment user-url=\"user://other/o@example.com\"><mention-user url=\"user://abcd1234\"/> can you look</comment>", "mentions_me": true, "owner_in": true, "workspace": "w1"},
      {"page_id": "p2", "title": "Old page", "url": "https://n.so/p2", "comments_hash": "5ef697ab2ce29a3b", "comments_text": "<comment user-url=\"user://other/o@example.com\">hi <mention-user url=\"user://abcd1234\"/></comment>", "mentions_me": true, "owner_in": false, "workspace": "w1"},
    ] },
    users: { n: 1, has: [
      {"user_id": "ABCD-1234", "display_name": "Sam", "email": "sam@example.com", "is_bot": false, "handle": null},
    ] },
  },
  events: ["notion:comments:p1:c9e6fb43fd606775"],
};
