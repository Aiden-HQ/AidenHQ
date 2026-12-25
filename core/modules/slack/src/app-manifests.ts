// The sign-in app: the owner's own scopes, read only. The instance's app is that and a bot: its socket, buttons and live events.
const basic = {
  "display_information": {
    "name": "AidenHQ",
    "description": "Your AI chief of staff. Reads the Slack you can see; posts only as a labelled bot, or as you when you allow it.",
    "background_color": "#1a1a2e"
  },
  "oauth_config": {
    "redirect_urls": [
      "http://localhost:3121/slack/callback"
    ],
    "pkce_enabled": true,
    "scopes": {
      "user": [
        "search:read.public",
        "search:read.private",
        "search:read.im",
        "search:read.mpim",
        "search:read.users",
        "search:read.files",
        "channels:history",
        "groups:history",
        "im:history",
        "mpim:history",
        "channels:read",
        "groups:read",
        "im:read",
        "mpim:read",
        "users:read",
        "users:read.email",
        "users.profile:read",
        "usergroups:read",
        "emoji:read",
        "files:read",
        "canvases:read",
        "lists:read",
        "reactions:read",
        "chat:write",
        "im:write",
        "mpim:write"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": false,
    "socket_mode_enabled": false,
    "token_rotation_enabled": false,
    "is_mcp_enabled": true
  }
};

const advanced = {
  ...basic,
  oauth_config: {
    ...basic.oauth_config,
    scopes: {
      user: [...basic.oauth_config.scopes.user, "reactions:write"],
      bot: [
        "chat:write",
        "chat:write.public",
        "chat:write.customize",
        "users:read",
        // Who is on the owner's team is answered with their email (src/identity.ts).
        "users:read.email",
        // Files shared in conversations the bot is in, which the owner's sign-in may not see.
        "files:read",
        "reactions:write",
        "app_mentions:read",
        "im:history",
        "im:read",
        "im:write",
        "channels:history",
        "groups:history",
        "channels:read",
        "groups:read",
        "mpim:read",
        "mpim:history",
      ],
    },
  },
  settings: {
    ...basic.settings,
    socket_mode_enabled: true,
    interactivity: { is_enabled: true },
    event_subscriptions: {
      bot_events: ["app_mention", "message.im", "member_joined_channel", "channel_left"],
      user_events: ["message.channels", "message.groups", "message.im", "message.mpim", "reaction_added", "reaction_removed"],
    },
  },
  features: {
    bot_user: { display_name: "AidenHQ (AI)", always_online: true },
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
  },
};

export const MANIFESTS = { basic, advanced };
