import { expect, test } from "bun:test";
import { eventId, eventOf, messageOf } from "../src/map.ts";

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
  expect(react({})).toMatchObject({ needed: true, event: { ns: "T1", id: "C1:1701000300.000100:reaction_added:1701000600.000200", data: { target: { channel: "C1", ts: "1701000300.000100" } } } });
  expect(react({ user: "UOTHER" })).toBeNull();
  expect(react({ reaction: "eyes" })).toBeNull();
});
