import { expect, test } from "bun:test";
import { eventId, messageOf, toSourceEvent } from "../src/map.ts";

// An event's identity is the Slack team, channel and ts, with an edit's revision after them; a planner finds the message in it.
test("the message of an event id is found whatever the team prefix and edit revision around it", () => {
  for (const id of ["T1:C1:1701000300.000100", "C1:1701000300.000100", "T1:C1:1701000300.000100:edit:1701000500.000000", eventId("T9", "D0AB12", "1701000300.000100", "1701000500.000000")]) {
    expect(messageOf(id)).toEqual({ channel: id.includes("D0AB12") ? "D0AB12" : "C1", ts: "1701000300.000100" });
  }
  expect(messageOf("command:123.456.abc")).toBeUndefined();
});

test("a live message and its later edit are two keys; an unfurl-only change is the original's key", () => {
  const base = { team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", user: "U1", ts: "1701000300.000100", text: "ask" } };
  const original = toSourceEvent(base, "UOWNER");
  const unfurl = toSourceEvent({ ...base, event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ...base.event, text: "ask" } } }, "UOWNER");
  const edit = toSourceEvent({ ...base, event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ...base.event, text: "ask, now with detail", edited: { user: "U1", ts: "1701000500.000000" } } } }, "UOWNER");
  expect(original?.id).toBe("T1:C1:1701000300.000100");
  expect(unfurl?.id).toBe(original?.id);
  expect(edit?.id).toBe("T1:C1:1701000300.000100:edit:1701000500.000000");
  expect(edit?.text).toBe("ask, now with detail");
});
