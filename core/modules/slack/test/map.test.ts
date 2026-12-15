import { expect, test } from "bun:test";
import { bodyText, carriesCode, eventId, eventOf, messageOf, messageWrite, permalink, retryAfterMs } from "../src/map.ts";
import { toSlackMrkdwn } from "../src/mrkdwn.ts";

// An event's identity is its channel and ts inside the Slack team (the event's `ns`); a revision follows. A planner finds the message in it.
test("the message of an event id is found whatever transition or revision follows it", () => {
  for (const id of ["C1:1701000300.000100", "C1:1701000300.000100:deleted", "T1:C1:1701000300.000100", eventId("D0AB12", "1701000300.000100")]) {
    expect(messageOf(id)).toEqual({ channel: id.includes("D0AB12") ? "D0AB12" : "C1", ts: "1701000300.000100" });
  }
  expect(messageOf("command:123.456.abc")).toBeUndefined();
});

test("a live message and its later edit are one id with two revisions; an unfurl-only change is the original's", () => {
  const base = { team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", user: "U1", ts: "1701000300.000100", text: "ask" } };
  const original = eventOf(base, "UOWNER", undefined)?.event;
  const unfurl = eventOf({ ...base, event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ...base.event, text: "ask" } } }, "UOWNER", undefined)?.event;
  const edit = eventOf({ ...base, event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ...base.event, text: "ask, now with detail", edited: { user: "U1", ts: "1701000500.000000" } } } }, "UOWNER", undefined)?.event;
  expect(original).toMatchObject({ ns: "T1", id: "C1:1701000300.000100", object: "C1:1701000300.000100" });
  expect(original?.revision).toBeUndefined();
  // A message is at its own time through its edits (Intake orders by it: an owner's edit of an old post is no later reply).
  expect(original?.data).toEqual({ sent_at: "2023-11-26T12:05:00.000Z" });
  expect(edit?.data).toEqual({ sent_at: "2023-11-26T12:05:00.000Z" });
  expect(unfurl).toEqual(original);
  expect(edit).toMatchObject({ ns: "T1", id: "C1:1701000300.000100", revision: "1701000500.000000", text: "ask, now with detail" });
});

test("a deletion is the message's last revision, so Intake can retire what it made of it", () => {
  const gone = eventOf({ team_id: "T1", event: { type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "1701000300.000100" } }, "UOWNER", undefined);
  expect(gone?.event).toMatchObject({ ns: "T1", id: "C1:1701000300.000100:deleted", object: "C1:1701000300.000100", kind: "message", deleted: true });
  expect(gone?.event.text).toBeUndefined();
});

test("the owner's task emoji is an event with its target; another person's or another emoji is none", () => {
  const react = (o: Record<string, string>) => eventOf({ team_id: "T1", event: { type: "reaction_added", user: "UOWNER", reaction: "pushpin", item: { type: "message", channel: "C1", ts: "1701000300.000100" }, event_ts: "1701000600.000200", ...o } }, "UOWNER", undefined);
  expect(react({})?.event.object).toBeUndefined();
  expect(react({})).toMatchObject({ needed: true, event: { ns: "T1", id: "C1:1701000300.000100:reaction_added:1701000600.000200", kind: "reaction_added", thread: "1701000300.000100", data: { emoji: "pushpin", sent_at: "2023-11-26T12:05:00.000Z", target: { channel: "C1", ts: "1701000300.000100" } } } });
  expect(react({ user: "UOTHER" })).toBeNull();
  expect(react({ reaction: "eyes" })).toBeNull();
});

test("addressing facts come from Slack's own fields: the kind by channel_type, the owner by user id, an unknown as null", () => {
  const msg = (o: Record<string, unknown>) => ({ team_id: "T1", event: { type: "message", channel: "C0BIG", channel_type: "mpim", user: "U1", text: "A long update; <@U2> owns the rollout.", ts: "1701000300.000100", ...o } });
  const seven = ["UOWNER", "U1", "U2", "U3", "U4", "U5", "U6"];
  // A seven-person group DM whose id starts with C: a group by its type, its size from Slack's member list, nobody it names is the owner.
  expect(eventOf(msg({}), "UOWNER", { team: "T1", members: seven })?.event.addressing).toEqual({
    conversation: "group", conversation_size: 7, mentions_owner: false, mentions_others: true, group_mention: false, reply_to_owner: false, owner_in_thread: false, owner_active_recent: null, external: null,
  });
  // A channel reply to the owner's own message, a group handle, and an author from another workspace.
  const reply = eventOf(msg({ channel: "C9", channel_type: "channel", text: "<!subteam^S1> see above", thread_ts: "1701000200.000100", parent_user_id: "UOWNER", user_team: "T2" }), "UOWNER", { team: "T1" })?.event.addressing;
  expect(reply).toMatchObject({ conversation: "channel", conversation_size: null, mentions_owner: false, group_mention: true, reply_to_owner: true, owner_in_thread: true, external: true });
  // The owner named by id; a DM is two people.
  expect(eventOf(msg({ channel: "D1", channel_type: "im", text: "<@UOWNER> can you sign off?" }), "UOWNER", { team: "T1" })?.event.addressing).toMatchObject({ conversation: "direct", conversation_size: 2, mentions_owner: true, mentions_others: false });
  // With no verified owner, nothing about the owner is known.
  expect(eventOf(msg({}), undefined, { team: "T1" })?.event.addressing).toMatchObject({ mentions_owner: null, reply_to_owner: null, owner_in_thread: null, owner_active_recent: null, mentions_others: null, conversation_size: null });
  // No channel_type: the kind is unknown, whatever the id says.
  expect(eventOf(msg({ channel_type: undefined }), "UOWNER", undefined)?.event.addressing?.conversation).toBeNull();
});

test("a block-only user message keeps its text on the row and event, and classification sees its mentions", () => {
  const ts = "1701000300.000100";
  const blocks = [
    {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_section",
          elements: [
            { type: "text", text: "Heads up " },
            { type: "user", user_id: "UOWNER" },
            { type: "text", text: " " },
            { type: "link", url: "https://example.com/doc", text: "doc" },
            { type: "text", text: " " },
            { type: "emoji", name: "pushpin" },
            { type: "text", text: " " },
            { type: "channel", channel_id: "C1" },
            { type: "text", text: " " },
            { type: "usergroup", usergroup_id: "S1" },
            { type: "text", text: " " },
            { type: "broadcast", range: "here" },
            { type: "text", text: " " },
            { type: "date", timestamp: 0, format: "{date}", fallback: "today" },
          ],
        },
        {
          type: "rich_text_list",
          style: "ordered",
          elements: [
            { type: "rich_text_section", elements: [{ type: "text", text: "first" }] },
            { type: "rich_text_section", elements: [{ type: "text", text: "second" }] },
          ],
        },
        { type: "rich_text_quote", elements: [{ type: "text", text: "quoted" }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: "line1\nline2" }] },
      ],
    },
    { type: "header", text: { type: "plain_text", text: "Deploy" } },
    { type: "section", text: { type: "mrkdwn", text: "Summary" }, fields: [{ type: "mrkdwn", text: "*Owner*\nMudit" }, { type: "mrkdwn", text: "*State*\nReady" }] },
    { type: "context", elements: [{ type: "mrkdwn", text: "posted" }, { type: "image", image_url: "https://example.com/a.png", alt_text: "ignored" }, { type: "plain_text", text: "now" }] },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "ignored" } }] },
    { type: "divider" },
  ];
  const message = { ts, user: "U1", subtype: null, text: "", blocks };
  const expected = "Heads up <@UOWNER> <https://example.com/doc|doc> :pushpin: <#C1> <!subteam^S1> <!here> today\nfirst\nsecond\nquoted\nline1\nline2\nDeploy\nSummary\n*Owner*\nMudit\n*State*\nReady\nposted\nnow";
  const write = messageWrite({ team: "T1", domain: "acme.slack.com" }, "C1", message, "public", false);
  expect(write.row).toMatchObject({ text: expected, text_truncated: false });
  const mapped = eventOf({ team_id: "T1", event: { ...message, type: "message", channel: "C1", channel_type: "channel" } }, "UOWNER", undefined);
  expect(mapped?.event).toMatchObject({ text: expected, addressing: { mentions_owner: true, mentions_others: false, group_mention: true } });
  expect(mapped?.needed).toBe(true);

  // Slack's top-level text is the plain-text fallback for blocks; it is not duplicated.
  const fallback = { ...message, text: "fallback" };
  expect(messageWrite({ team: "T1", domain: "acme.slack.com" }, "C1", fallback, "public", false).row.text).toBe("fallback");
  expect(eventOf({ team_id: "T1", event: { ...fallback, type: "message", channel: "C1", channel_type: "channel" } }, "UOWNER", undefined)?.event.text).toBe("fallback");

  const literal = {
    ts: "1701000300.000200",
    user: "U1",
    subtype: null,
    text: "",
    blocks: [
      { type: "header", text: { type: "plain_text", text: "Deploy <@UBOT>" } },
      {
        type: "rich_text",
        elements: [
          { type: "rich_text_preformatted", elements: [{ type: "text", text: "use <@UBOT> here" }] },
          { type: "rich_text_section", elements: [{ type: "text", text: "split <" }, { type: "text", text: "@UBOT>" }] },
        ],
      },
    ],
  };
  const literalMapped = eventOf({ team_id: "T1", event: { ...literal, type: "message", channel: "C1", channel_type: "channel" } }, "UOWNER", { team: "T1", bots: { UBOT: { to: "*", entry: "slack:bot" } } });
  expect(literalMapped?.event).toMatchObject({ text: "Deploy <@UBOT>\nuse <@UBOT> here\nsplit <@UBOT>", addressing: { mentions_owner: false, mentions_others: false } });
  expect(literalMapped?.event.to_agent).toBeUndefined();
});

test("block text keeps pairing-code redaction, unfurl exclusion and the row text cap", () => {
  const code = "AbCdEfGhIjKlMnOpQrStUv";
  const blockMessage = (text: string, ts: string) => ({
    ts,
    user: "U1",
    subtype: null,
    text: "",
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }],
  });
  const coded = blockMessage(code, "1701000300.000200");
  expect(carriesCode(coded)).toBe(true);
  expect(messageWrite({ team: "T1", domain: "acme.slack.com" }, "D1", coded, "im", true).row).toMatchObject({ text: null, text_truncated: false });
  const padded = {
    ...blockMessage(code, "1701000300.000225"),
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: code }] }, { type: "rich_text_section", elements: [{ type: "text", text: " " }] }] }],
  };
  expect(carriesCode(padded)).toBe(true);
  expect(messageWrite({ team: "T1", domain: "acme.slack.com" }, "D1", padded, "im", true).row).toMatchObject({ text: null, text_truncated: false });

  const formatted = [
    [{ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: code }] }] }],
    [{ type: "rich_text", elements: [{ type: "rich_text_quote", elements: [{ type: "text", text: code }] }] }],
    [{ type: "rich_text", elements: [{ type: "rich_text_list", style: "bullet", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: code }] }] }] }],
    [{ type: "header", text: { type: "plain_text", text: code } }],
    [{ type: "context", elements: [{ type: "mrkdwn", text: code }] }],
  ];
  for (const blocks of formatted) {
    const formattedMessage = { ...blockMessage(code, "1701000300.000250"), blocks };
    expect(bodyText(formattedMessage)).toBe(code);
    expect(carriesCode(formattedMessage)).toBe(true);
    expect(messageWrite({ team: "T1", domain: "acme.slack.com" }, "D1", formattedMessage, "im", true).row).toMatchObject({ text: null, text_truncated: false });
  }

  const attachment = {
    ts: "1701000300.000300",
    user: "U1",
    text: "",
    attachments: [{ from_url: "https://example.com", text: "unfurl" }, { is_msg_unfurl: true, text: "unfurl too" }, { title: "Deploy", text: "v1.2 released" }],
  };
  expect(messageWrite({ team: "T1", domain: "acme.slack.com" }, "C1", attachment, "public", false).row.text).toBe("Deploy\nv1.2 released");
  expect(eventOf({ team_id: "T1", event: { ...attachment, type: "message", channel: "C1", channel_type: "channel" } }, "UOWNER", undefined)).toBeNull();

  const long = messageWrite({ team: "T1", domain: "acme.slack.com" }, "C1", blockMessage("x".repeat(5000), "1701000300.000400"), "public", false).row;
  expect(long.text_truncated).toBe(true);
  expect(Buffer.byteLength(String(long.text))).toBeLessThanOrEqual(4096);
});

test("a 429 without a usable Retry-After waits the one fallback; the header is read in any case", () => {
  expect(retryAfterMs({})).toBe(30_000);
  expect(retryAfterMs({ "retry-after": "soon" })).toBe(30_000);
  expect(retryAfterMs({ "Retry-After": "7" })).toBe(7000);
});

test("a file_share message maps its files: staged keys with a caption, omitted entries without, and file names as text", () => {
  const ts = "1701000300.000500";
  const files = [
    { id: "F1", name: "shot.png", title: "Shot", mimetype: "image/png", size: 1234 },
    { id: "F2", name: "big.mov", title: "Big", mimetype: "video/quicktime", size: 20 * 1024 * 1024 },
  ];
  const media = {
    staged: [{ key: `slack:C1:${ts}:F1`, name: "shot.png" }],
    omitted: [{ key: `slack:C1:${ts}:F2`, name: "big.mov", why: "over 10 MB, the most a task can hold" }],
  };
  const body = (text: string, extra: Record<string, unknown> = {}) => ({
    team_id: "T1",
    ...extra,
    event: { type: "message", subtype: "file_share", channel: "C1", channel_type: "channel", user: "U1", ts, text, files },
  });
  const expectFiles = [{ key: `slack:C1:${ts}:F1`, name: "shot.png" }, { name: "big.mov", why: "over 10 MB, the most a task can hold" }];
  // With a caption the caption stays the text; the files ride in the event's data.
  expect(eventOf(body("look at this", { media }), "UOWNER", undefined)?.event).toMatchObject({ id: `C1:${ts}`, text: "look at this", data: { files: expectFiles } });
  // Without a caption the file names become the text, and the message is not dropped.
  expect(eventOf(body("", { media }), "UOWNER", undefined)?.event).toMatchObject({ id: `C1:${ts}`, text: "shot.png\nbig.mov", data: { files: expectFiles } });
  // A human's file share in an agent's DM is addressed to that agent.
  const dm = eventOf({ ...body("", { media }), event: { ...body("", { media }).event, channel: "D5", channel_type: "im", user: "U12345" } }, "UOWNER", { team: "T1", dm: { to: "ada", entry: "slack:app:A2APP" } });
  expect(dm?.event).toMatchObject({ to_agent: "ada", entry: "slack:app:A2APP" });
  // The signed HTTP route cannot stage: every file is named as omitted, with why.
  expect(eventOf(body("look at this"), "UOWNER", undefined)?.event.data?.files).toEqual([
    { name: "shot.png", why: "not downloaded from Slack" },
    { name: "big.mov", why: "not downloaded from Slack" },
  ]);
  // The warehouse row falls back to the file's name when it has no title.
  const write = messageWrite({ team: "T1", domain: "acme.slack.com" }, "C1", { ts, user: "U1", subtype: "file_share", text: "", files: [{ id: "F3", name: "notes.txt", size: 10 }] }, "public", false);
  expect(write.row.text).toBe("notes.txt");
});

test("a permalink uses the workspace's own address, or slack.com when none is known", () => {
  const ts = "1700000000.000100";
  const rows: [string | undefined, string][] = [
    ["acme.enterprise.slack.com", "https://acme.enterprise.slack.com/archives/C1/p1700000000000100"],
    ["acme.chat.example.org", "https://acme.chat.example.org/archives/C1/p1700000000000100"],
    [undefined, "https://slack.com/archives/C1/p1700000000000100"],
  ];
  for (const [domain, want] of rows) expect(permalink("C1", ts, domain)).toBe(want);
});

test("bold around inline code is one bold span, and the code inside is left as written", () => {
  expect(toSlackMrkdwn("**Verified: needs `Aiden-HQ/AidenHQ`.**")).toBe("*Verified: needs `Aiden-HQ/AidenHQ`.*");
  expect(toSlackMrkdwn("a `**b**` and **`c`**")).toBe("a `**b**` and *`c`*");
  expect(toSlackMrkdwn("`__x__` and __`y`__")).toBe("`__x__` and _`y`_");
});

test("inline code inside a link label or destination leaves no placeholder behind", () => {
  expect(toSlackMrkdwn("[Run `make`](https://example.com/a)", { labelled: true })).toBe("<https://example.com/a|Run `make`>");
  expect(toSlackMrkdwn("[Run `make`](https://example.com/a)")).toBe("Run `make` (<https://example.com/a>)");
  expect(toSlackMrkdwn("[x](https://example.com/`a`)")).not.toContain("\u0000");
});

test("an empty table cell keeps its position under its heading", () => {
  expect(toSlackMrkdwn("| Region | Planned | Actual |\n|---|---|---|\n| East | | 8 |")).toBe("Region · Planned · Actual\nEast · — · 8");
});
