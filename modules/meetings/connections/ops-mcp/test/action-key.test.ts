import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { shortHash } from "../src/util/ids.js";
import { syncMeetings } from "../src/warehouse.js";
import { EXTRACTION, makeEnv, OMS_PRIVY, writeAt } from "./helpers.js";

const TRANSCRIPT = "[Them] Alice here. Bob, can you hear me?\n[Me] Yes. Let's go through the Nimbus wallet integration.\n";
const ACTION = { owner: "Alice", action: "Send the bank strategy note to the board", deadline: null };
const extraction = (actions: unknown[]) => ({ ...EXTRACTION, actions });

async function publishMeeting() {
  return publishMeetingWith(ACTION);
}

async function publishMeetingWith(action: { owner: string; action: string; deadline: null }) {
  const env = makeEnv();
  writeFileSync(join(env.vault, "Projects", "Open Merchant Stack.md"), "# Open Merchant Stack\n\n## Meeting Log\n\n## Links\n");
  writeAt(join(env.transcripts, "2026-10-04_1401.md"), TRANSCRIPT);
  const scan = (await env.app.meetings.scan()) as { work: { source_id: string }[] };
  const sourceId = scan.work[0]!.source_id;
  const m = (await env.app.meetings.match({ source_id: sourceId, calendar_status: "ok", events: [OMS_PRIVY], hints: { title_guesses: ["Nimbus wallet integration"], people: [] } })) as { status: string };
  expect(m.status).toBe("matched");
  const pub = (await env.app.meetings.publish(sourceId, extraction([action]))) as { meeting_id: string };
  return { env, sourceId, meetingId: pub.meeting_id };
}

function storedActions(env: ReturnType<typeof makeEnv>, meetingId: string): { owner: string | null; action: string; key: string }[] {
  const row = env.app.db.prepare("SELECT extraction_json FROM meetings WHERE id = ?").get(meetingId) as { extraction_json: string };
  return JSON.parse(row.extraction_json).actions;
}

describe("a meeting action keeps one key", () => {
  it("assigns the key at first publish and keeps it when a re-extraction rewords the action", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    const [first] = storedActions(env, meetingId);
    expect(first!.key).toBe(shortHash("alice|send the bank strategy note to the board"));

    // The same action, reworded by a re-extraction: same owner and ask, different words.
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Communicate the bank strategy note to the board", deadline: null }]));
    const [again] = storedActions(env, meetingId);
    expect(again!.key).toBe(first!.key);

    // A new action from the same owner that does not restate the old one gets a key of its own.
    await env.app.meetings.publish(sourceId, extraction([
      { owner: "Alice", action: "Communicate the bank strategy note to the board", deadline: null },
      { owner: "Alice", action: "Renew the office lease", deadline: null },
    ]));
    const added = storedActions(env, meetingId);
    expect(added[0]!.key).toBe(first!.key);
    expect(added[1]!.key).toBe(shortHash("alice|renew the office lease"));

    // A genuinely new action gets a key of its own.
    await env.app.meetings.publish(sourceId, extraction([
      { owner: "Alice", action: "Communicate the bank strategy note to the board", deadline: null },
      { owner: "Bob", action: "Book the offsite venue for January", deadline: null },
    ]));
    const next = storedActions(env, meetingId);
    expect(next[0]!.key).toBe(first!.key);
    expect(next[1]!.key).toBe(shortHash("bob|book the offsite venue for january"));
    expect(new Set(next.map((a) => a.key)).size).toBe(2);
  });

  it("keeps the key through a meeting_note_correct", async () => {
    const { env, meetingId } = await publishMeeting();
    const [before] = storedActions(env, meetingId);
    env.app.meetings.correctMeeting({ calendar_event_id: OMS_PRIVY.id, find: "Alice", replace: "Alicia" });
    const [after] = storedActions(env, meetingId);
    expect(after!.owner).toBe("Alicia");
    expect(after!.key).toBe(before!.key);
  });

  it("writes the stored key into the src_meetings action", async () => {
    const { env, meetingId } = await publishMeeting();
    const [stored] = storedActions(env, meetingId);
    const writes: { row: Record<string, unknown> }[] = [];
    const store = {
      migrate: async () => undefined,
      scope: async () => ({ baselined: false, cursor: null }),
      saveScope: async () => undefined,
      upsert: async (_t: unknown, row: Record<string, unknown>, _o: unknown) => (writes.push({ row }), "new"),
      run: async (_s: string, _sc: string, fn: () => Promise<number>) => fn(),
    };
    await syncMeetings(store as never, { db: env.app.db, vault: { exists: () => false, read: () => ({ path: "", content: "", version: "" }) } } as never);
    expect(writes[0]!.row.actions).toEqual([expect.objectContaining({ key: stored!.key, action: ACTION.action })]);
  });

  it("keeps a legacy action's synthesized key when its wording is reworded", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    // A meeting published before keys were persisted: no key on its stored action.
    const legacy = JSON.stringify({ ...EXTRACTION, actions: [ACTION] });
    env.app.db.prepare("UPDATE meetings SET extraction_json = ? WHERE id = ?").run(legacy, meetingId);

    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Communicate the bank strategy note to the board", deadline: null }]));
    const [kept] = storedActions(env, meetingId);
    expect(kept!.key).toBe(shortHash("alice|send the bank strategy note to the board"));
  });

  it("does not give a different ask the same key", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    const [first] = storedActions(env, meetingId);
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Approve the bank strategy budget", deadline: null }]));
    const [next] = storedActions(env, meetingId);
    expect(next!.key).not.toBe(first!.key);
  });

  it("does not match an action to its capitalized negation", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    const [first] = storedActions(env, meetingId);
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Never send the bank strategy note to the board", deadline: null }]));
    const [next] = storedActions(env, meetingId);
    expect(next!.key).not.toBe(first!.key);
  });

  it("distinguishes numbered identifiers such as Q1 and Q2", async () => {
    const { env, sourceId, meetingId } = await publishMeetingWith({ owner: "Alice", action: "Communicate the Q1 bank strategy note to the board", deadline: null });
    const [first] = storedActions(env, meetingId);
    expect(first!.key).toBe(shortHash("alice|communicate the q1 bank strategy note to the board"));
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Send the Q1 bank strategy note to the board", deadline: null }]));
    const [q1] = storedActions(env, meetingId);
    expect(q1!.key).toBe(first!.key);
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Send the Q2 bank strategy note to the board", deadline: null }]));
    const [q2] = storedActions(env, meetingId);
    expect(q2!.key).not.toBe(first!.key);
  });

  it("does not match opposite verbs that share their context", async () => {
    const { env, sourceId, meetingId } = await publishMeetingWith({ owner: "Alice", action: "Approve the bank strategy report for the board", deadline: null });
    const [first] = storedActions(env, meetingId);
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Accept the bank strategy report for the board", deadline: null }]));
    const [approved] = storedActions(env, meetingId);
    expect(approved!.key).toBe(first!.key);
    await env.app.meetings.publish(sourceId, extraction([{ owner: "Alice", action: "Reject the bank strategy report for the board", deadline: null }]));
    const [rejected] = storedActions(env, meetingId);
    expect(rejected!.key).not.toBe(first!.key);
  });

  it("reserves an exact match before a reworded one claims it", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    const [first] = storedActions(env, meetingId);
    await env.app.meetings.publish(sourceId, extraction([
      { owner: "Alice", action: "Send the bank strategy note to the board", deadline: null },
      { owner: "Alice", action: "Send the bank strategy note to the board review", deadline: null },
    ]));
    const next = storedActions(env, meetingId);
    expect(next[0]!.key).toBe(first!.key);
    expect(next[1]!.key).not.toBe(first!.key);
  });

  it("never trusts a key supplied by the extraction", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    const [first] = storedActions(env, meetingId);
    await env.app.meetings.publish(sourceId, extraction([
      { owner: "Alice", action: "Send the bank strategy note to the board", deadline: null, key: "forged" },
    ]));
    const [next] = storedActions(env, meetingId);
    expect(next!.key).toBe(first!.key);
  });

  it("does not call persisting a legacy key an extraction edit", async () => {
    const { env, sourceId, meetingId } = await publishMeeting();
    // A meeting published before keys were persisted, with a note the owner has since edited.
    env.app.db.prepare("UPDATE meetings SET extraction_json = ? WHERE id = ?").run(JSON.stringify(extraction([ACTION])), meetingId);
    env.app.db.prepare("UPDATE meetings SET canonical_note_hash = 'owner-edited' WHERE id = ?").run(meetingId);
    await env.app.meetings.publish(sourceId, extraction([ACTION]));
    expect(env.paperclip.issues.size).toBe(0);
  });

  it("synthesizes a key only for a legacy row that stored none", async () => {
    const env = makeEnv();
    env.app.db.prepare(
      `INSERT INTO meetings (id, calendar_provider, calendar_event_id, title, start_at, end_at, attendees_json, match_status, extraction_json, created_at, updated_at)
       VALUES ('mtg_legacy', 'google', 'evt_legacy', 'Legacy', '2026-10-04T12:00:00Z', '2026-10-04T12:30:00Z', '[]', 'matched', '{"summary":"s","actions":[{"owner":"Alice","action":"Send the note"}]}', 'x', 'x')`,
    ).run();
    const writes: { row: Record<string, any> }[] = [];
    const store = {
      migrate: async () => undefined,
      scope: async () => ({ baselined: false, cursor: null }),
      saveScope: async () => undefined,
      upsert: async (_t: unknown, row: Record<string, any>, _o: unknown) => (writes.push({ row }), "new"),
      run: async (_s: string, _sc: string, fn: () => Promise<number>) => fn(),
    };
    await syncMeetings(store as never, { db: env.app.db, vault: { exists: () => false, read: () => ({ path: "", content: "", version: "" }) } } as never);
    expect(writes[0]!.row.actions).toEqual([expect.objectContaining({ key: shortHash("alice|send the note") })]);
  });
});
