import type { Expected } from "./source-suite.ts";

// What a gap sync of the slack tape (modules/slack/test/tapes/gap.json: the owner's DM with Uma, a #general channel, one thread, one
// edit, one bot post) leaves: each table's row count and its rows, then every event it raises (`<connection>:<channel>:<ts>[:<revision>]`).
// Written from that scenario by hand, never from the declaration. `views` are not tables: they hold no rows of their own.
export const slack: Expected = {
  rows: {
    // No bot of ours is in a DM on this tape.
    bot_dm: { n: 0, has: [] },
    // Who the owner is in the workspace: the sign-in's own user.
    owner: { n: 1, has: [{team_id: "T1", user_id: "UOWNER"}] },
    users: { n: 3, has: [
      {team_id: "T1", user_id: "UOWNER", handle: "owner", display_name: "olive", email: "olive@acme.test", is_bot: false, tz: "Asia/Dubai", tz_offset: 14400, title: "CTO", deleted: false},
      {team_id: "T1", user_id: "U2", handle: "uma", display_name: "Uma Two", email: null, is_bot: false, tz: null, tz_offset: null, title: null, deleted: false},
      {team_id: "T1", user_id: "B9", handle: "deploybot", display_name: "Deploy Bot", email: null, is_bot: true, tz: null, tz_offset: null, title: null, deleted: true},
    ] },
    channel: { n: 2, has: [
      {team_id: "T1", channel_id: "D1", channel_type: "im", name: "U2"},
      {team_id: "T1", channel_id: "C1", channel_type: "public", name: "general"},
    ] },
    // The thread root arrives twice (in the history and in its replies) and is one row; the edit keeps its original ts.
    message: { n: 7, has: [
      {team_id: "T1", channel_id: "D1", ts: "1701000300.000100", channel_type: "im", user_id: "U2", bot_id: null, subtype: null, text: "hello owner", text_truncated: false, thread_ts: "1701000300.000100", source_ts: "2023-11-26T12:05:00.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/D1/p1701000300000100"},
      {team_id: "T1", channel_id: "D1", ts: "1701000200.000100", channel_type: "im", user_id: "UOWNER", bot_id: null, subtype: null, text: "my answer", text_truncated: false, thread_ts: null, source_ts: "2023-11-26T12:03:20.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/D1/p1701000200000100"},
      {team_id: "T1", channel_id: "D1", ts: "1701000100.000100", channel_type: "im", user_id: "U2", bot_id: null, subtype: null, text: "first words", text_truncated: false, thread_ts: null, source_ts: "2023-11-26T12:01:40.000Z", edited_at: "2023-11-26T12:02:00.000Z", deleted: false, permalink: "https://acme.slack.com/archives/D1/p1701000100000100"},
      {team_id: "T1", channel_id: "D1", ts: "1701000350.000100", channel_type: "im", user_id: "UOWNER", bot_id: null, subtype: null, text: "thread answer", text_truncated: false, thread_ts: "1701000300.000100", source_ts: "2023-11-26T12:05:50.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/D1/p1701000350000100"},
      {team_id: "T1", channel_id: "C1", ts: "1701000400.000100", channel_type: "public", user_id: "U3", bot_id: null, subtype: null, text: "<@UOWNER> can you look at this?", text_truncated: false, thread_ts: null, source_ts: "2023-11-26T12:06:40.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/C1/p1701000400000100"},
      {team_id: "T1", channel_id: "C1", ts: "1701000250.000100", channel_type: "public", user_id: null, bot_id: "B9", subtype: "bot_message", text: "Deploy\nv1.2 released", text_truncated: false, thread_ts: null, source_ts: "2023-11-26T12:04:10.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/C1/p1701000250000100"},
      {team_id: "T1", channel_id: "C1", ts: "1701000060.000100", channel_type: "public", user_id: "U2", bot_id: null, subtype: null, text: "plain chatter", text_truncated: false, thread_ts: null, source_ts: "2023-11-26T12:01:00.000Z", edited_at: null, deleted: false, permalink: "https://acme.slack.com/archives/C1/p1701000060000100"},
    ] },
  },
  // The bot post raises none (a bot's text is stored, not news); the edit is its own revision, named by the edit's time.
  events: [
    "slack:D1:1701000300.000100", "slack:D1:1701000200.000100", "slack:D1:1701000100.000100:1701000120.000000", "slack:D1:1701000350.000100",
    "slack:C1:1701000400.000100", "slack:C1:1701000060.000100",
  ],
};
