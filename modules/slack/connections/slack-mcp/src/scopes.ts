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

/** The bot scopes of the hosted Slack app (modules/slack/slack-app-manifest.yml `advanced` bot scopes: a test keeps them equal): what the one-click Connect asks beside the owner's user scopes. */
export const HOSTED_BOT_SCOPES = ["chat:write", "chat:write.public", "chat:write.customize", "users:read", "reactions:write", "app_mentions:read", "commands", "im:history", "im:read", "im:write", "channels:history", "groups:history", "channels:read", "groups:read", "mpim:read"];
