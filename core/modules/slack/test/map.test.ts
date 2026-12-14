import { expect, test } from "bun:test";
import { eventId, eventOf, messageOf, permalink, retryAfterMs } from "../src/map.ts";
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

test("a 429 without a usable Retry-After waits the one fallback; the header is read in any case", () => {
  expect(retryAfterMs({})).toBe(30_000);
  expect(retryAfterMs({ "retry-after": "soon" })).toBe(30_000);
  expect(retryAfterMs({ "Retry-After": "7" })).toBe(7000);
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
