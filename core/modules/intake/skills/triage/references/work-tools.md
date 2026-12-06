# Notion and Linear: what needs the owner

Their sources post only news that involves the owner, so an item here is already about them.

- **Linear `issue_assigned`**: Intake's rule files the owner's task in code; you rarely see it. If you do (its earlier task is closed), a task only when the issue is open and still theirs: `get_issue` shows its status.
- **Linear `comment`** (`replies_to_me`: on an issue they own or created; `mentions_me`: names them): a task when it asks them for a decision, answer, review or access, or reports a blocker on their issue. A status update, thanks or an automated note is nothing. `list_comments` on the item's `thread` (the issue identifier) shows the discussion.
- **Notion `comments`** (`mentions_me`: names them; `replies_to_me`: new activity in a discussion they wrote in): the text is only a pointer. Read the page's comments with `notion-get-comments` (`data.page_id`) and decide as for a Slack thread: a task for a direct ask of them, nothing for chatter or their own words.

Marker `source:<connection>:<resource>:<thread>` as Intake files it; the item's `url` opens it.
