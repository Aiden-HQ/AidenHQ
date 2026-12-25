// The rule cases, on the copied pure helpers.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { BUILTIN, conv, hit, keysOf, learnedKinds, matchOf, matches, messageAt, ownerRemainder, settle, sourceOf, taskText, type Ctx, type Ev, type Marker, type Rule, type SourceDecl } from "../src/rules.ts";

const SOURCES: SourceDecl[] = [
  { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, conv: "{thread}" },
  { connection: "slack", prefix: "slack", label: "Slack" },
  { connection: "telegram_account", prefix: "telegram", label: "Telegram" },
];
const ctx = (o: { rules?: Rule[]; markers?: Marker[]; refuse?: () => string | undefined } = {}): Ctx => ({
  rules: [...(o.rules ?? []), { origin: "module", match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", source: "module:aria:leave" }, ...BUILTIN],
  marker: (c) => o.markers?.find((m) => m.conv === c),
  refuse: o.refuse ?? (() => "it is not on the team"),
  sources: SOURCES,
  labels: ["aiden"],
});
const mail = (over: Partial<Ev> = {}): Ev => ({ connection: "google_workspace", resource: "owner@example.com", kind: "message", thread: "t1", author: "dana@acme.com", author_name: "Dana", text: "Renewal terms\nCan you sign off?", ...over, id: `owner@example.com:${over.id ?? "m1"}` });
const owner = (key: string, action: string): Rule => {
  const [connection = "", field, v = ""] = key.split("|");
  return { origin: "owner", match: field === "author" ? { connection, author: [v] } : { connection, resource: [v] }, action, key, source: `page:${key}` };
};
const label = (thread: string, kind: "label_added" | "label_removed"): Ev => ({ connection: "google_workspace", resource: "owner@example.com", id: `a:${thread}:label:5`, object: `owner@example.com:${thread}`, thread, kind, data: { label: "Aiden" } });

test("rules settle in order: owner, signals, module, builtin, judgment", () => {
  expect(settle({ connection: "intake", resource: "queue", id: "x", kind: "judgment" }, ctx()).action).toBe("leave");
  const l = settle(label("t9", "label_added"), ctx());
  expect([l.action, l.target, l.source]).toEqual(["route", "owner", "gmail:label:t9"]);
  expect(settle(mail({ data: { automated: "list" } }), ctx()).action).toBe("drop");
  expect(settle(mail({ kind: "calendar_reply" }), ctx())).toMatchObject({ action: "leave", rule: "module:aria:leave" });
  expect(settle(mail(), ctx()).action).toBe("judge");
  // A conversation whose task closed gets no second task from code: re-labelling it is judged.
  expect(settle(label("t8", "label_added"), ctx({ markers: [{ conv: "gmail:t8", task: "8", number: 8, key: null, author: null, open: false, keys: [] }] })).action).toBe("judge");
  // An owner sender rule with no kind targets messages, so another kind's module leave still settles it.
  expect(settle(mail({ kind: "calendar_reply" }), ctx({ rules: [owner("google_workspace|author|dana@acme.com", "drop")] }))).toMatchObject({ action: "leave", rule: "module:aria:leave" });
  // An owner rule scoped to the event's kind comes before the module's rule.
  const scoped: Rule = { ...owner("google_workspace|author|dana@acme.com", "drop"), match: { connection: "google_workspace", kind: ["calendar_reply"], author: ["dana@acme.com"] } };
  expect(settle(mail({ kind: "calendar_reply" }), ctx({ rules: [scoped] }))).toMatchObject({ action: "drop", rule: "page:google_workspace|author|dana@acme.com" });
  // A route to an agent happens in code only when the agent can take it; otherwise the item is judged.
  const sl: Ev = { connection: "slack", resource: "C1", id: "C1:1.1", kind: "message", author: "U1", text: "the build broke" };
  const route = owner("slack|resource|C1", "route:engineer");
  // A target that can't take it now sends the item to judgment, with the rule, target and reason.
  expect(settle(sl, ctx({ rules: [route], refuse: () => "it is disabled" }))).toEqual({ action: "judge", rule: "page:slack|resource|C1", why: "owner rule routes to engineer, but it is disabled.", missed: { target: "engineer", reason: "it is disabled" } });
  expect(settle(sl, ctx({ rules: [route], refuse: () => undefined }))).toMatchObject({ action: "route", target: "engineer" });
});

test("a message addressed to another bot files nothing, even under a module route:owner rule", () => {
  const learned: Rule = { origin: "module", match: { connection: "slack", author: ["U_DANA"] }, action: "route:owner", key: "slack|author|U_DANA", source: "module:x:dana" };
  const ask: Ev = { connection: "slack", resource: "C13", id: "C13:1796229458.000100", kind: "message", author: "U_DANA", text: "<@U0OTHERBT> can you take this?", data: { other_bot: true } };
  expect(settle(ask, ctx({ rules: [learned] }))).toEqual({ action: "leave", why: "a message addressed to another bot" });
  // A flagged reply in a conversation with an open task is still judged with that task named.
  expect(settle(ask, ctx({ rules: [learned], markers: [{ conv: "slack:C13:1796229458.000100", task: "9", number: 9, key: null, author: "U_DANA", open: true, keys: [] }] }))).toEqual({ action: "judge", why: "In a conversation with an open task." });
  const direct: Ev = { ...ask, id: "C13:1796229458.000200", text: "Can you sign off?", data: {} };
  expect(settle(direct, ctx({ rules: [learned] }))).toMatchObject({ action: "route", target: "owner" });
  expect(settle(ask, ctx({ rules: [owner("slack|author|U_DANA", "drop"), learned] })).action).toBe("drop");
});

test("signals: a removed label closes, the task emoji pins, a held item is left before an owner rule", () => {
  const open: Marker = { conv: "gmail:t3", task: "3", number: 3, key: null, author: null, open: true, keys: [] };
  expect(settle(label("t3", "label_removed"), ctx({ markers: [open] }))).toMatchObject({ action: "close", task: "3" });
  expect(settle(label("t4", "label_removed"), ctx())).toMatchObject({ action: "close", source: "gmail:label:t4" });
  const pin: Ev = { connection: "slack", resource: "C2", id: "C2:1700000000.000100:reaction_added:1", kind: "reaction_added", thread: "1700000000.000100", author: "U_OWNER" };
  expect(conv(pin, { sources: SOURCES })).toBe("slack:pin:C2:1700000000.000100");
  expect(settle(pin, ctx())).toMatchObject({ action: "route", target: "owner", labels: ["todo"] });
  expect(settle(pin, ctx({ markers: [{ conv: "slack:C2:1700000000.000100", task: "4", number: 4, key: null, author: null, open: true, keys: [] }] })).action).toBe("leave");
  // An extra workspace's resource is <team>:<channel>: the pinned message's ts follows it.
  const team: Ev = { connection: "slack", resource: "T2:C2", id: "C2:1700000000.000200:reaction_added:1", kind: "reaction_added", thread: "1700000000.000200", author: "U_OWNER" };
  expect(conv(team, { sources: SOURCES })).toBe("slack:pin:T2:C2:1700000000.000200");
  // An edit is the same message's revision: its conversation is the message's, and it is news at the message's own time.
  const dm: Ev = { connection: "slack", resource: "D1", id: "D1:1700000000.000100", object: "D1:1700000000.000100", kind: "message", author: "U1", data: { sent_at: "2023-11-14T22:13:20.000Z" } };
  const edited: Ev = { ...dm, revision: "1700000500.000000" };
  expect(conv(edited, { sources: SOURCES })).toBe(conv(dm, { sources: SOURCES }));
  expect(messageAt(dm)).toBe(1700000000000);
  expect(messageAt(edited)).toBe(1700000000000);
  const held: Ev = { connection: "slack", resource: "C1", id: "C1:2.2", kind: "message", author: "U1", held: true };
  expect(settle(held, ctx({ rules: [owner("slack|author|U1", "route:owner")] })).action).toBe("leave");
});

test("an ordinary reaction is never routed as an ask, whatever rule its chat has", () => {
  const react: Ev = { connection: "slack", resource: "C2", id: "C2:1700000000.000100:reaction:tada:1", kind: "reaction", thread: "1700000000.000100", author: "U_OWNER" };
  expect(settle(react, ctx({ rules: [owner("slack|resource|C2", "route:owner")] })).action).toBe("drop");
});

test("a message in an open conversation is judged, never noted bare: the owner, its asker, or another participant whose ask is its own", () => {
  const m: Marker = { conv: "gmail:t1", task: "7", number: 7, key: null, author: "dana@acme.com", open: true, keys: [] };
  expect(settle(mail({ author: "eve@acme.com" }), ctx({ markers: [m] }))).toEqual({ action: "judge", why: "In a conversation with an open task." });
  expect(settle(mail(), ctx({ markers: [m] }))).toMatchObject({ action: "judge" });
  expect(settle(mail({ author: "me@example.com", data: { from_owner: true } }), ctx({ markers: [m] }))).toMatchObject({ action: "judge" });
});

test("the selector matches as the legacy one does", () => {
  const e = { connection: "slack", resource: "C1", kind: "message", author: "U1", labels: ["mentions_me"], text: "Invoice due", bot: false, data: { team: "T1" } };
  expect(matches({ connection: "*", resource: "*" }, e)).toBe(true);
  expect(matches({ connection: "slack", resource: ["c1"] }, e)).toBe(true);
  expect(matches({ connection: "slack", resource: "*", contains: ["invoice"] }, e)).toBe(true);
  expect(matches({ connection: "slack", resource: "*", data: { team: "T2" } }, e)).toBe(false);
  expect(matches({ connection: "slack", resource: "*", bot: true }, e)).toBe(false);
  expect(hit({ present: ["automated"] }, { ...e, id: "x", data: { automated: "list" } })).toBe(true);
});

// What a module declares for Intake (`contributes: intake.sources? / intake.rules?`), read from its real manifest and shaped as the store does.
const declared = (module: string) => {
  const y = z.object({ contributes: z.object({ "intake.sources?": z.array(z.looseObject({})).default([]), "intake.rules?": z.array(z.looseObject({ match: z.looseObject({}), action: z.string(), id: z.string() })).default([]) }).partial() }).parse(Bun.YAML.parse(readFileSync(new URL(`../../${module}/manifest.yaml`, import.meta.url), "utf8")));
  const rules: Rule[] = (y.contributes["intake.rules?"] ?? []).map((r) => ({ origin: "module", match: r.match, action: r.action, source: `module:${module}:${r.id}` }));
  const sources: SourceDecl[] = z.array(z.object({ connection: z.string(), prefix: z.string(), label: z.string(), channels: z.boolean().optional(), conv: z.string().optional(), kind: z.array(z.string()).optional() })).parse(y.contributes["intake.sources?"] ?? []).map(({ channels, conv, kind, ...rest }) => ({ ...rest, ...(channels === undefined ? {} : { channels }), ...(conv === undefined ? {} : { conv }), ...(kind === undefined ? {} : { kind }) }));
  return { rules, sources };
};

test("microsoft declares its mail source and leaves OneDrive file changes, so a file is never judged as mail", () => {
  const { rules, sources } = declared("microsoft");
  expect(sources).toEqual([
    { connection: "microsoft_365", prefix: "outlook", label: "Email", channels: false, kind: ["message"] },
    { connection: "microsoft_365", prefix: "drive", label: "Drive", channels: false, conv: "{thread}", kind: ["drive_file"] },
  ]);
  const c: Ctx = { rules: [...rules, ...BUILTIN], marker: () => undefined, refuse: () => "it is not on the team", sources, labels: ["aiden"] };
  const file: Ev = { connection: "microsoft_365", resource: "owner@example.com", id: "owner@example.com:f1", kind: "drive_file", text: "Budget.xlsx" };
  expect(settle(file, c)).toMatchObject({ action: "leave", rule: "module:microsoft:microsoft-drive-files" });
  const mailEv: Ev = { connection: "microsoft_365", resource: "owner@example.com", id: "owner@example.com:m1", kind: "message", thread: "AAQk1", author: "dana@acme.com", text: "Renewal\nSign off?" };
  expect(settle(mailEv, c).action).toBe("judge");
  expect(conv(mailEv, { sources })).toBe("outlook:owner_example.com:AAQk1");
});

test("an owner sender rule does not match a Drive file on the same connection; a message from that sender still routes", () => {
  for (const [module, connection, fileRule] of [
    ["google", "google_workspace", "module:google:google-drive-files"],
    ["microsoft", "microsoft_365", "module:microsoft:microsoft-drive-files"],
  ] as const) {
    const { rules, sources } = declared(module);
    const senderRule = owner(`${connection}|author|dana@acme.com`, "route:chief-of-staff");
    const c: Ctx = { rules: [senderRule, ...rules, ...BUILTIN], marker: () => undefined, refuse: () => undefined, sources, labels: ["aiden"] };
    const file: Ev = { connection, resource: "owner@example.com", id: "owner@example.com:doc1", kind: "drive_file", thread: "doc1", author: "dana@acme.com", author_name: "Dana", at: "2026-12-24T19:52:11.484Z", data: { modified_time: "2026-02-12T10:00:00Z" } };
    expect(settle(file, c)).toMatchObject({ action: "leave", rule: fileRule });
    // The connection's Drive source names Drive files: a Drive file is never an Email/gmail item.
    expect(conv(file, { sources })).toBe("drive:doc1");
    expect(taskText(file, settle(file, c), { sources }).title).toBe("Drive from Dana");
    const message: Ev = { connection, resource: "owner@example.com", id: "owner@example.com:m1", kind: "message", thread: "t1", author: "dana@acme.com", author_name: "Dana", text: "Can you sign off?" };
    expect(settle(message, c)).toMatchObject({ action: "route", target: "chief-of-staff", rule: senderRule.source });
    // A rule explicitly scoped to the event kind still runs before the module's leave.
    const explicit: Rule = { ...senderRule, match: { ...senderRule.match, kind: ["drive_file"] } };
    expect(settle(file, { ...c, rules: [explicit, ...rules, ...BUILTIN] })).toMatchObject({ action: "route", target: "chief-of-staff", rule: explicit.source });
  }
});

test("owner sender/channel rules and learned keys carry the event kind", () => {
  expect(matchOf("google_workspace|author|dana@acme.com")).toEqual({ connection: "google_workspace", author: ["dana@acme.com"] });
  expect(matchOf("google_workspace|resource|C1")).toEqual({ connection: "google_workspace", resource: ["C1"] });
  expect(matchOf("google_workspace|author|dana@acme.com", "drive_file")).toEqual({ connection: "google_workspace", kind: ["drive_file"], author: ["dana@acme.com"] });
  const file: Ev = { connection: "google_workspace", resource: "owner@example.com", id: "owner@example.com:doc1", kind: "drive_file", thread: "doc1", author: "dana@acme.com" };
  expect(keysOf(file, { sources: SOURCES })[0]).toEqual({ key: "google_workspace|author|dana@acme.com", match: { connection: "google_workspace", kind: ["drive_file"], author: ["dana@acme.com"] } });
});

test("source identity picks a declaration by event kind, prefers an exact one, and falls back for an undeclared kind", () => {
  const sources: SourceDecl[] = [
    { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, conv: "{thread}", kind: ["message", "label_added"] },
    { connection: "google_workspace", prefix: "drive", label: "Drive", kind: ["drive_file"] },
  ];
  const ev = (kind: string): Ev => ({ connection: "google_workspace", resource: "owner@example.com", id: "x", kind, thread: "t1" });
  expect(conv(ev("message"), { sources })).toBe("gmail:t1");
  expect(conv(ev("drive_file"), { sources })).toBe("drive:owner_example.com:t1");
  expect(conv(ev("other"), { sources })).toBe("google_workspace:owner_example.com:t1");
  // An unqualified declaration names the kinds no exact declaration names, never overriding an exact one.
  const mixed = [...sources, { connection: "google_workspace", prefix: "misc", label: "Misc" }];
  expect(conv(ev("message"), { sources: mixed })).toBe("gmail:t1");
  expect(conv(ev("other"), { sources: mixed })).toBe("misc:owner_example.com:t1");
  expect(sourceOf({ sources }, "google_workspace", "other")).toMatchObject({ prefix: "google_workspace", type: "google_workspace" });
});

test("an owner rule covers an unqualified source's events but not a kind a module leaves", () => {
  const sources: SourceDecl[] = [
    { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, kind: ["message"] },
    { connection: "google_workspace", prefix: "misc", label: "Misc", channels: false },
  ];
  const left: Rule = { origin: "module", match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", source: "module:x:leave-drive" };
  const senderRule = owner("google_workspace|author|dana@acme.com", "route:chief-of-staff");
  const c: Ctx = { rules: [senderRule, left, ...BUILTIN], marker: () => undefined, refuse: () => undefined, sources, labels: [] };
  const ev = (kind: string): Ev => ({ connection: "google_workspace", resource: "owner@example.com", id: "x", kind, author: "dana@acme.com", thread: "t1" });
  expect(settle(ev("message"), c)).toMatchObject({ action: "route", target: "chief-of-staff" });
  expect(settle(ev("other"), c)).toMatchObject({ action: "route", target: "chief-of-staff" });
  expect(settle(ev("drive_file"), c)).toMatchObject({ action: "leave", rule: "module:x:leave-drive" });
});

test("learned rules cover the source's kinds, keeping multi-kind sources whole and not taking over a kind a module leaves", () => {
  const sources: SourceDecl[] = [
    { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, conv: "{thread}", kind: ["message", "calendar_reply", "label_added", "label_removed"] },
    { connection: "google_workspace", prefix: "drive", label: "Drive", channels: false, conv: "{thread}", kind: ["drive_file"] },
    { connection: "linear", prefix: "linear", label: "Linear" },
  ];
  const rules: Rule[] = [
    { origin: "module", match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", source: "module:aria:leave-calendar-replies" },
    { origin: "module", match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", source: "module:google:google-drive-files" },
  ];
  const c = { sources, rules };
  expect(learnedKinds("google_workspace", "message", c)).toEqual(["message", "label_added", "label_removed"]);
  expect(learnedKinds("google_workspace", "drive_file", c)).toEqual(["drive_file"]);
  expect(learnedKinds("google_workspace", "other", c)).toEqual(["other"]);
  expect(learnedKinds("linear", "issue_assigned", c)).toBeUndefined();
  // A source that names several kinds keeps them together.
  const named: Rule[] = [];
  expect(learnedKinds("linear", "issue_assigned", { sources: [{ connection: "linear", prefix: "linear", label: "Linear", kind: ["issue_assigned", "comment"] }], rules: named })).toEqual(["issue_assigned", "comment"]);
});

test("ownerRemainder keeps the kinds a newer rule does not replace, ignoring conditional leaves", () => {
  const sources: SourceDecl[] = [
    { connection: "google_workspace", prefix: "gmail", label: "Email", channels: false, conv: "{thread}", kind: ["message", "calendar_reply", "label_added", "label_removed"] },
    { connection: "google_workspace", prefix: "drive", label: "Drive", channels: false, conv: "{thread}", kind: ["drive_file"] },
  ];
  const rules: Rule[] = [
    { origin: "module", match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", source: "module:aria:leave-calendar-replies" },
    { origin: "module", match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", source: "module:google:google-drive-files" },
    // A conditional leave narrows only its own items; it never excludes the whole kind from an owner rule.
    { origin: "module", match: { connection: "google_workspace", kind: ["message"], resource: ["noise"] }, action: "leave", source: "module:x:leave-noise" },
  ];
  const c = { sources, rules };
  const old = { connection: "google_workspace", author: ["dana@acme.com"] };
  const next = { connection: "google_workspace", kind: ["message"], author: ["dana@acme.com"] };
  expect(ownerRemainder(old, next, "google_workspace", c)).toEqual({ narrowed: true, match: { ...old, kind: ["label_added", "label_removed"] } });
  const explicit = { ...old, kind: ["message", "label_added"] };
  expect(ownerRemainder(explicit, next, "google_workspace", c)).toEqual({ narrowed: true, match: { ...old, kind: ["label_added"] } });
  expect(ownerRemainder({ ...old, kind: ["message"] }, next, "google_workspace", c)).toBeNull();
  expect(ownerRemainder({ ...old, kind: ["drive_file"] }, next, "google_workspace", c)).toEqual({ narrowed: false, match: { ...old, kind: ["drive_file"] } });
  // A module leave-all does not let an older kind-scoped rule outlive a newer unscoped owner rule.
  const leaveAll: Rule[] = [{ origin: "module", match: { connection: "google_workspace" }, action: "leave", source: "module:x:leave-all" }];
  const page = { connection: "google_workspace", author: ["dana@acme.com"] };
  expect(ownerRemainder({ ...page, kind: ["message"] }, page, "google_workspace", { sources, rules: leaveAll })).toBeNull();
});

test("a kind-scoped owner rule wins over an older unscoped rule for the same key", () => {
  const sources: SourceDecl[] = [{ connection: "linear", prefix: "linear", label: "Linear" }];
  const old: Rule = { origin: "owner", match: { connection: "linear", resource: ["T1"] }, action: "route:owner", key: "linear|resource|T1", source: "page:linear|resource|T1" };
  const next: Rule = { origin: "owner", match: { connection: "linear", kind: ["comment"], resource: ["T1"] }, action: "route:engineer", key: "linear|resource|T1", source: "assign:1" };
  const c: Ctx = { rules: [old, next, ...BUILTIN], marker: () => undefined, refuse: () => undefined, sources, labels: [] };
  const comment: Ev = { connection: "linear", resource: "T1", id: "comment:c1", kind: "comment", author: "U1", thread: "ENG-1" };
  const assigned: Ev = { connection: "linear", resource: "T1", id: "assigned:i1", kind: "issue_assigned", thread: "ENG-1" };
  expect(settle(comment, c)).toMatchObject({ action: "route", target: "engineer", rule: next.source });
  expect(settle(assigned, c)).toMatchObject({ action: "route", target: "owner", rule: old.source });
});

test("Outlook items are ordered by their own sent time", () => {
  const ev: Ev = { connection: "microsoft_365", resource: "o", id: "o:m1", kind: "message", at: "2026-12-06T10:00:00Z", data: { sent_at: "2026-12-01T08:30:00Z" } };
  expect(messageAt(ev)).toBe(Date.parse("2026-12-01T08:30:00Z"));
  expect(messageAt({ ...ev, data: {} })).toBe(Date.parse("2026-12-06T10:00:00Z"));
});

test("a Linear issue assigned to the owner routes to the owner through linear's own declared rule", () => {
  const { rules, sources } = declared("linear");
  const c: Ctx = { rules: [...rules, ...BUILTIN], marker: () => undefined, refuse: () => undefined, sources, labels: ["aiden"] };
  const ev: Ev = { connection: "linear", resource: "ENG", id: "ENG:issue-1:assigned", kind: "issue_assigned", text: "Fix the build" };
  expect(settle(ev, c)).toMatchObject({ action: "route", target: "owner", rule: "module:linear:route-owner" });
});

test("an owner's ignore takes everything it matches, an @mention in an ignored channel included; nothing else drops by sender or channel", () => {
  const msg = (over: Partial<Ev>): Ev => ({ connection: "slack", resource: "C1", id: "C1:1.1", kind: "message", author: "U_GB", ...over });
  expect(settle(msg({}), ctx()).action).toBe("judge");
  expect(settle(msg({}), ctx({ rules: [owner("slack|resource|C1", "drop")] })).action).toBe("drop");
  expect(settle(msg({ data: { catch_up: true } }), ctx({ rules: [owner("slack|resource|C1", "drop")] })).action).toBe("drop");
  expect(settle(msg({}), ctx({ rules: [owner("slack|author|U_GB", "drop")] })).action).toBe("drop");
});

test("a Gmail message without `object` keys the same conversation as its thread", () => {
  expect(conv(mail({ thread: "t5", id: "m9" }), { sources: SOURCES })).toBe("gmail:t5");
  expect(conv(label("t5", "label_added"), { sources: SOURCES })).toBe("gmail:t5");
});
