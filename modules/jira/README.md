# jira

## What it does

Jira and Confluence for your agents: Atlassian's remote MCP server passed through whole, signed in as you with the
scopes you pick. Issues (with resolution, parent, sprints and story points), boards, sprints, each issue's status and sprint
history (`issue_changelog`), Confluence page metadata and changes also land in the warehouse (`src_jira`). Sprint and
story-point fields are found per site; existing issues and their history fill in over the first hour or so.

## Connect

Board, Settings, Connections: press Connect Jira, give your Atlassian site's address (`jira_url`, `*.atlassian.net`) and
allow access. The address is prefilled as `https://<company>.atlassian.net` from your email's domain; change it if yours
differs. If Atlassian refuses the sign-in, the dialog shows its message and the address again.

The picker comes first and asks for Jira and Confluence **write** access by default, ticked: untick `Change Jira issues and
Confluence pages as you` before Continue to sign in read-only. Either way the picker is what Atlassian is asked for, so an
existing read-only sign-in stays read-only until you press Change access and keep the write group ticked.

## What agents get

The `jira` connection. Use it for exact fields, change history, comments and JQL; find the item with Glean first.

- Read (64 tools, 51 of them `named`, reached only by a grant naming them): `searchJiraIssuesUsingJql`, `getJiraIssue`,
  `listJiraIssueChangelogs`, `listJiraIssueComments`, `searchConfluence`, `getConfluenceContent` and more.
- Destructive (56, reviewed, named grants only): every Jira and Confluence write, such as `createJiraIssue`,
  `transitionJiraIssue`, `createConfluenceContent`. Connect asking for the write scope does not grant a write tool: an agent
  still reaches one only through its own named grant, and each write keeps its review.
- Setting `history_projects` reads quiet projects' last 365 days once into the warehouse.

## New installs

In the default bundle. A banner says the agents can't read it until you connect and give the site's address.
