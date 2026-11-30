// The user scope that makes Slack's MCP server list each write or destructive tool (probed 2026-11-18), kept free of imports so
// the product's manifest test (scripts/test/setup-flows.test.ts) reads the same table this service answers with. Slack only
// serves a tool its token's scopes cover, so a tool this connection declares and the kernel grants can be absent upstream: the
// app must declare the scope (slack-app-manifest.yml) and the owner must grant it on Connect.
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
