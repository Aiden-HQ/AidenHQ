// The user scope that makes Slack's MCP server list each write or destructive tool, import-free so the manifest test (scripts/test/setup-flows.test.ts) reads the same table. Slack only serves a tool its token's scopes cover, so a declared and granted tool can be absent upstream: the app must declare the scope (slack-app-manifest.yml) and the owner grant it on Connect.
export const TOOL_SCOPES: Record<string, string> = {
  slack_send_message: "chat:write",
  slack_schedule_message: "chat:write",
  slack_send_message_draft: "chat:write",
  slack_add_reaction: "reactions:write",
  slack_create_canvas: "canvases:write",
  slack_update_canvas: "canvases:write",
  slack_create_list: "lists:write",
  slack_update_list: "lists:write",
  slack_add_list_record: "lists:write",
  slack_update_list_record: "lists:write",
  slack_create_conversation: "channels:write",
  slack_get_file_upload_url: "files:write",
  slack_complete_file_upload: "files:write",
};

/** The user scopes of the hosted Slack app (modules/slack/slack-app-manifest.yml `oauth_config.scopes.user: a test keeps them equal`): what its one-click Connect can ask beside the bot's. The hosted app is the instance's, not the owner's, so a scope its manifest doesn't declare can never be granted and Slack refuses the whole grant. */
export const HOSTED_USER_SCOPES = ["search:read.public", "search:read.private", "search:read.im", "search:read.mpim", "search:read.users", "search:read.files", "channels:history", "groups:history", "im:history", "mpim:history", "channels:read", "groups:read", "im:read", "mpim:read", "users:read", "users:read.email", "users.profile:read", "usergroups:read", "emoji:read", "files:read", "canvases:read", "lists:read", "reactions:read", "chat:write", "reactions:write"];

/** The bot scopes of the hosted Slack app (modules/slack/slack-app-manifest.yml `advanced` bot scopes: a test keeps them equal): what the one-click Connect asks beside the owner's user scopes. */
export const HOSTED_BOT_SCOPES = ["chat:write", "chat:write.public", "chat:write.customize", "users:read", "reactions:write", "app_mentions:read", "commands", "im:history", "im:read", "im:write", "channels:history", "groups:history", "channels:read", "groups:read", "mpim:read"];
