import type { Expected } from "./source-suite.ts";

// What the linear scenario leaves (modules/linear/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const linear: Expected = {
  rows: {
    comment: { n: 2, has: [
      {"comment_id": "c0", "issue_id": "eng-3", "identifier": "ENG-3", "team": "ENG", "author_id": "u2", "author": null, "body": "old", "created_at": "2026-09-27T12:00:00.000Z", "url": null},
      {"comment_id": "c1", "issue_id": "eng-3", "identifier": "ENG-3", "team": "ENG", "author_id": "u2", "author": null, "body": "ping @sam", "created_at": "2026-12-06T12:20:00.000Z", "url": null},
    ] },
    cycle: { n: 1, has: [
      {"cycle_id": "cy1", "team": "ENG", "number": 3, "name": "Cycle 3", "starts_at": "2026-11-29T12:00:00.000Z", "ends_at": "2026-12-13T12:00:00.000Z"},
    ] },
    issue: { n: 4, has: [
      {"issue_id": "eng-1", "identifier": "ENG-1", "title": "T eng-1", "description": null, "status": "Todo", "priority": null, "assignee_id": "u-me", "assignee": "Sam Lee", "creator_id": "u2", "team": "ENG", "project": null, "labels": [], "created_at_src": "2026-11-16T12:00:00.000Z", "source_updated_at": "2026-12-06T12:30:00.000Z", "url": "https://linear.app/i/eng-1"},
      {"issue_id": "eng-2", "identifier": "ENG-2", "title": "T eng-2", "description": null, "status": "Todo", "priority": null, "assignee_id": "u-me", "assignee": "Sam Lee", "creator_id": "u2", "team": "ENG", "project": null, "labels": [], "created_at_src": "2026-12-06T12:10:00.000Z", "source_updated_at": "2026-12-06T12:31:00.000Z", "url": "https://linear.app/i/eng-2"},
      {"issue_id": "eng-3", "identifier": "ENG-3", "title": "T eng-3", "description": null, "status": "Todo", "priority": null, "assignee_id": "u-me", "assignee": "Sam Lee", "creator_id": "u2", "team": "ENG", "project": null, "labels": [], "created_at_src": "2026-11-16T12:00:00.000Z", "source_updated_at": "2026-12-06T12:32:00.000Z", "url": "https://linear.app/i/eng-3"},
      {"issue_id": "eng-9", "identifier": "ENG-9", "title": "T eng-9", "description": null, "status": "Todo", "priority": null, "assignee_id": "u2", "assignee": "Pat Doe", "creator_id": "u2", "team": "ENG", "project": null, "labels": [], "created_at_src": "2026-11-16T12:00:00.000Z", "source_updated_at": "2026-11-26T12:00:00.000Z", "url": "https://linear.app/i/eng-9"},
    ] },
    project: { n: 1, has: [
      {"project_id": "p1", "name": "Launch", "state": "started", "lead": "Pat Doe", "target_date": "2026-12-31", "url": "https://linear.app/p/p1", "source_updated_at": "2026-12-04T12:00:00.000Z"},
    ] },
    users: { n: 2, has: [
      {"user_id": "u-me", "handle": "sam", "display_name": "Sam Lee", "email": "sam@example.com", "is_bot": false},
      {"user_id": "u2", "handle": "pat", "display_name": "Pat Doe", "email": "pat@example.com", "is_bot": false},
    ] },
  },
  events: ["linear:assigned:eng-2:2026-12-06T12:31:00.000Z", "linear:comment:c1"],
};
