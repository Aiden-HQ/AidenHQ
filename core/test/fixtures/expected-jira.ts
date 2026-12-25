import type { Expected } from "./source-suite.ts";

// What the jira scenario leaves (modules/jira/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const jira: Expected = {
  rows: {
    board: { n: 2, has: [
      {"board_id": 3, "name": "Team board", "type": "scrum", "project_keys": ["PRJ"], "filter_id": "10", "filter_jql": "project = PRJ"},
      {"board_id": 4, "name": "Flow", "type": "kanban", "project_keys": ["FLOW"], "filter_id": "10", "filter_jql": "project = FLOW"},
    ] },
    board_sprint: { n: 1, has: [
      {"board_id": 3, "sprint_id": 7, "state": "active", "start_date": "2026-12-03T12:00:00.000Z", "end_date": "2026-12-10T12:00:00.000Z", "complete_date": null},
    ] },
    confluence_page: { n: 1, has: [
      {"page_id": "100", "space": "ENG", "title": "Plan", "url": "https://acme.atlassian.net/wiki/spaces/ENG/pages/100", "owner_id": "a1", "owner_name": "Ann", "last_modified_by": "Bo", "created_at_src": "2026-11-06T12:00:00.000Z", "source_updated_at": "2026-12-06T12:45:00.000Z", "version": "4", "body_excerpt": "Plan for Q1"},
    ] },
    issue: { n: 5, has: [
      {"key": "PRJ-1", "project": "PRJ", "issue_type": "Story", "summary": "Summary of PRJ-1", "description": "Details", "description_truncated": false, "status": "Done", "status_category": "Done", "assignee_id": "a1", "assignee": "Ann", "reporter_id": "a2", "priority": "High", "labels": ["a", "b"], "fix_versions": [], "parent_key": null, "sprint": "Sprint 7", "sprint_ids": [7], "story_points": 3, "due_date": null, "resolution": null, "resolved_at": null, "created_at_src": "2026-12-01T12:30:00.000Z", "source_updated_at": "2026-12-06T12:30:00.000Z", "url": "https://acme.atlassian.net/browse/PRJ-1", "deleted": false},
      {"key": "PRJ-2", "project": "PRJ", "issue_type": "Story", "summary": "Summary of PRJ-2", "description": null, "description_truncated": false, "status": "In Progress", "status_category": "In Progress", "assignee_id": "a1", "assignee": "Ann", "reporter_id": "a2", "priority": "High", "labels": ["a", "b"], "fix_versions": [], "parent_key": null, "sprint": null, "sprint_ids": [], "story_points": null, "due_date": null, "resolution": null, "resolved_at": null, "created_at_src": "2026-11-21T12:00:00.000Z", "source_updated_at": "2026-11-26T12:00:00.000Z", "url": "https://acme.atlassian.net/browse/PRJ-2", "deleted": false},
      {"key": "PRJ-3", "project": "PRJ", "issue_type": "Story", "summary": "Summary of PRJ-3", "description": null, "description_truncated": false, "status": "In Progress", "status_category": "In Progress", "assignee_id": "a1", "assignee": "Ann", "reporter_id": "a2", "priority": "High", "labels": ["a", "b"], "fix_versions": [], "parent_key": null, "sprint": null, "sprint_ids": [], "story_points": null, "due_date": null, "resolution": null, "resolved_at": null, "created_at_src": "2026-11-11T12:00:00.000Z", "source_updated_at": "2026-11-16T12:00:00.000Z", "url": "https://acme.atlassian.net/browse/PRJ-3", "deleted": false},
      {"key": "PRJ-4", "project": "PRJ", "issue_type": "Story", "summary": "Summary of PRJ-4", "description": null, "description_truncated": false, "status": "In Progress", "status_category": "In Progress", "assignee_id": "a3", "assignee": "Cy", "reporter_id": "a2", "priority": "High", "labels": ["a", "b"], "fix_versions": [], "parent_key": null, "sprint": null, "sprint_ids": [], "story_points": null, "due_date": null, "resolution": null, "resolved_at": null, "created_at_src": "2026-12-01T12:40:00.000Z", "source_updated_at": "2026-12-06T12:40:00.000Z", "url": "https://acme.atlassian.net/browse/PRJ-4", "deleted": false},
      {"key": "QUIET-1", "project": "QUIET", "issue_type": "Story", "summary": "Summary of QUIET-1", "description": null, "description_truncated": false, "status": "In Progress", "status_category": "In Progress", "assignee_id": "a1", "assignee": "Ann", "reporter_id": "a2", "priority": "High", "labels": ["a", "b"], "fix_versions": [], "parent_key": null, "sprint": null, "sprint_ids": [], "story_points": null, "due_date": null, "resolution": null, "resolved_at": null, "created_at_src": "2026-05-15T12:00:00.000Z", "source_updated_at": "2026-05-20T12:00:00.000Z", "url": "https://acme.atlassian.net/browse/QUIET-1", "deleted": false},
    ] },
    issue_change: { n: 3, has: [
      {"issue_key": "PRJ-1", "entry_no": 0, "item_no": 0, "project": "PRJ", "changed_at": "2026-12-02T12:00:00.000Z", "author_id": "a2", "author": "Bo", "field": "status", "field_id": "status", "from_id": "1", "from_value": "To Do", "to_id": "3", "to_value": "In Progress"},
      {"issue_key": "PRJ-1", "entry_no": 1, "item_no": 0, "project": "PRJ", "changed_at": "2026-12-04T12:00:00.000Z", "author_id": "a1", "author": "Ann", "field": "Sprint", "field_id": "customfield_10020", "from_id": "6", "from_value": "Sprint 6", "to_id": "7", "to_value": "Sprint 7"},
      {"issue_key": "PRJ-1", "entry_no": 2, "item_no": 0, "project": "PRJ", "changed_at": "2026-12-06T12:30:00.000Z", "author_id": "a1", "author": "Ann", "field": "status", "field_id": "status", "from_id": null, "from_value": "In Progress", "to_id": null, "to_value": "Done"},
    ] },
    issue_changelog_sync: { n: 5, has: [
      {"issue_key": "PRJ-1", "synced_for": "2026-12-06T12:30:00.000Z", "fields_key": "rev2,customfield_10020,customfield_10016"},
      {"issue_key": "PRJ-2", "synced_for": "2026-11-26T12:00:00.000Z", "fields_key": "rev2,customfield_10020,customfield_10016"},
      {"issue_key": "PRJ-3", "synced_for": "2026-11-16T12:00:00.000Z", "fields_key": "rev2,customfield_10020,customfield_10016"},
      {"issue_key": "PRJ-4", "synced_for": "2026-12-06T12:40:00.000Z", "fields_key": "rev2,customfield_10020,customfield_10016"},
      {"issue_key": "QUIET-1", "synced_for": "2026-05-20T12:00:00.000Z", "fields_key": "rev2,customfield_10020,customfield_10016"},
    ] },
    sprint: { n: 1, has: [
      {"sprint_id": 7, "board_id": 3, "name": "Sprint 7", "state": "active", "start_date": "2026-12-03T12:00:00.000Z", "end_date": "2026-12-10T12:00:00.000Z", "complete_date": null, "goal": "Ship"},
    ] },
    users: { n: 3, has: [
      {"user_id": "a1", "display_name": "Ann", "email": "ann@x", "is_bot": false},
      {"user_id": "a2", "display_name": "Bo", "is_bot": false, "email": "bo@x"},
      {"user_id": "a3", "display_name": "Cy", "is_bot": false},
    ] },
  },
  events: [],
};
