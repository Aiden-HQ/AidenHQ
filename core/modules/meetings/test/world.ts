// Loads the real Meetings module beside the real tasks module and stand-ins for the others it names (google and the chief of staff), whose own
// ports land in their phases. Google's stand-in serves synthetic Meet documents: `doc-1` in two pages, and `doc-rev`,
// whose text differs from one read to the next.
import { holdModule, type HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleRoot as root, moduleWorld, type Stub } from "../../../test/module-world.ts";

const TRANSCRIPT = [
  "Launch review transcript.",
  "Dana Example: The launch checklist is ready for review.",
  "Sam Owner: I will send the budget to finance by Friday.",
  "Dana Example: I will book the venue for the offsite.",
  "Sam Owner: Agreed, we ship the beta on Monday.",
].join("\n");
const DOC_TITLE = "Launch review (2026-12-07 10:00 GMT+04:00) - Transcript";
const ALL_HANDS = "All Hands - 2026/12/14 08:28 MST - Notes by Gemini";
const WEEKLY = "Weekly sync - 2026-01-06 09:55 PST - Notes by Gemini";
const lateDoc = (title: string, modifiedTime: string, text: string) => ({ title, modifiedTime, text });
// Dated recurring-series Notes-by-Gemini documents whose revisions are read in order (unique file ids keep each test's read count).
const LATE_DOCS: Record<string, ReturnType<typeof lateDoc>[]> = {
  "doc-all-hands-late": [
    lateDoc(ALL_HANDS, "2026-12-14T17:10:00.000Z", "All Hands notes: the team agreed the launch plan."),
    lateDoc(ALL_HANDS, "2026-12-18T10:00:00.000Z", "All Hands notes: the team agreed the launch plan. Sam Owner will finalize the Q1 roadmap by Friday."),
  ],
  "doc-all-hands-moved": [
    lateDoc(ALL_HANDS, "2026-12-14T17:10:00.000Z", "All Hands notes: the team agreed the launch plan."),
    lateDoc(ALL_HANDS, "2026-12-18T10:00:00.000Z", "All Hands notes, moved occurrence: the team agreed the launch plan. Sam Owner will finalize the Q1 roadmap by Friday."),
  ],
  "doc-late-rematch": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, updated: the rollout plan is agreed."),
  ],
  "doc-late-distinct": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, revised: the rollout plan is approved."),
  ],
  "doc-late-reuse": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, reused: the rollout plan is approved."),
  ],
  "doc-late-future": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-03T12:00:00.000Z", "Weekly sync notes, updated: the rollout plan is approved."),
  ],
  "doc-late-fit": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T10:00:00.000Z", "Weekly sync notes, refitted: the rollout plan is approved."),
  ],
  "doc-late-ignore": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T10:00:00.000Z", "Weekly sync notes, ignored events: the rollout plan is approved."),
  ],
  "doc-late-unavailable": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, pending: the rollout plan is approved."),
  ],
  "doc-late-title": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc("Weekly sync - 2026-01-07 09:55 PST - Notes by Gemini", "2026-02-10T09:00:00.000Z", "Weekly sync notes, new title date: the rollout plan is approved."),
  ],
  "doc-late-time": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc("Weekly sync - 2026-01-06 14:00 PST - Notes by Gemini", "2026-02-10T09:00:00.000Z", "Weekly sync notes, new title time: the rollout plan is approved."),
  ],
  "doc-late-reschedule": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, rescheduled: the rollout plan is approved."),
  ],
  "doc-late-moved-near-edit": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-01-20T09:00:00.000Z", "Weekly sync notes, moved near the edit: the rollout plan is approved."),
  ],
  "doc-late-subsequent-near-edit": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-01-20T09:00:00.000Z", "Weekly sync notes, moved near the edit: the rollout plan is approved."),
    lateDoc(WEEKLY, "2026-01-20T09:40:00.000Z", "Weekly sync notes, moved near the edit, corrected: the rollout plan is approved."),
  ],
  "doc-late-deleted": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, deleted occurrence: the rollout plan is approved."),
  ],
  "doc-late-unreadable": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, unreadable occurrence: the rollout plan is approved."),
  ],
  "doc-all-hands-fetched": [
    lateDoc(ALL_HANDS, "2026-12-14T17:10:00.000Z", "All Hands notes: the team agreed the launch plan."),
    lateDoc(ALL_HANDS, "2026-12-18T10:00:00.000Z", "All Hands notes, moved outside the window: the team agreed the launch plan. Sam Owner will finalize the Q1 roadmap by Friday."),
  ],
  "doc-late-no-series": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, no series: the rollout plan is approved."),
  ],
  "doc-late-cancelled": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, cancelled occurrence: the rollout plan is approved."),
  ],
  "doc-late-tz": [
    lateDoc(ALL_HANDS, "2026-12-14T22:40:00.000Z", "All Hands notes: the team agreed the launch plan."),
    lateDoc(ALL_HANDS, "2026-12-18T10:00:00.000Z", "All Hands notes, later: the team agreed the launch plan."),
  ],
  "doc-late-diff": [
    lateDoc(ALL_HANDS, "2026-12-14T17:10:00.000Z", "All Hands notes: the team agreed the launch plan."),
    lateDoc("All Hands - 2026/12/21 08:28 MST - Notes by Gemini", "2026-12-21T17:10:00.000Z", "All Hands notes, next week: the team agreed the launch plan."),
    lateDoc("All Hands - 2026/12/21 08:28 MST - Notes by Gemini", "2026-12-28T10:00:00.000Z", "All Hands notes, third revision: the team agreed the launch plan."),
  ],
  "doc-late-invalidate": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, invalidated later: the rollout plan is approved."),
  ],
  "doc-late-inherited": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-03T12:00:00.000Z", "Weekly sync notes, inherited series attachment: the rollout plan is approved."),
  ],
  "doc-late-outside-series": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-03T12:00:00.000Z", "Weekly sync notes, outside series: the rollout plan is approved."),
  ],
  "doc-late-direct": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-03T12:00:00.000Z", "Weekly sync notes, attached later only: the rollout plan is approved."),
  ],
  "doc-late-series-title": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, another series names it too: the rollout plan is approved."),
  ],
  "doc-late-incomplete": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-10T09:00:00.000Z", "Weekly sync notes, incomplete calendar: the rollout plan is approved."),
  ],
  "doc-late-refresh": [
    lateDoc(WEEKLY, "2026-01-06T18:30:00.000Z", "Weekly sync notes: the rollout plan is agreed."),
    lateDoc(WEEKLY, "2026-02-03T12:00:00.000Z", "Weekly sync notes, refreshed occurrence: the rollout plan is approved."),
  ],
};

const GOOGLE_MAIN = `const T = ${JSON.stringify(TRANSCRIPT)};
const LATE = ${JSON.stringify(LATE_DOCS)};
const half = Math.floor(T.length / 2);
let revReads = 0;
let reusedReads = 0;
let samedayReads = 0;
let lgFixReads = 0;
let recurringNotesFixReads = 0;
let recurringNotesReuseReads = 0;
let recurringNotesFixEditReads = 0;
let undatedRevReads = 0;
let attachedRevReads = 0;
let runningFixReads = 0;
const lateReads = {};
const file = (id, name) => ({ id, name, modifiedTime: "2026-12-07T06:50:00Z", webViewLink: "https://docs.example.test/" + id });
const read = () => ({ events: [] });
export default { tools: { google_workspace: {
  calendar_list_events: read,
  calendar_get_event: async (a, ctx) => {
    const r = (await ctx.db.query("select event from calendar_events where id = $1", [a.id])).rows[0];
    if (!r) throw new Error("Google API 404: File not found");
    return r.event;
  },
  // What Drive lists as changed: the transcript and its Gemini notes, at the time their reads report.
  drive_list_meeting_documents: () => ({ files: ["doc-1", "doc-notes", "doc-gone"].map((id) => ({ id, name: id, mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-07T06:50:00Z", version: "3" })) }),
  drive_read_file: (a) => {
    if (a.account === "lost@example.test") throw new Error("Google API 403: the caller does not have permission");
    if (LATE[a.id]) {
      lateReads[a.id] = (lateReads[a.id] ?? 0) + 1;
      const d = LATE[a.id][Math.min(lateReads[a.id] - 1, LATE[a.id].length - 1)];
      return { file: { ...file(a.id, d.title), modifiedTime: d.modifiedTime }, revision: "r" + lateReads[a.id], text: d.text, truncated: false };
    }
    if (a.id === "doc-1") return a.offset === 0
      ? { file: file("doc-1", ${JSON.stringify(DOC_TITLE)}), revision: "r1", text: T.slice(0, half), truncated: true, next_offset: half }
      : { file: file("doc-1", ${JSON.stringify(DOC_TITLE)}), revision: "r1", text: T.slice(half), truncated: false };
    if (a.id === "doc-ist") return { file: { ...file("doc-ist", "Atlas (2026-06-16 22:29 IST) - Notes by Gemini"), modifiedTime: "2026-06-16T17:10:00.000Z" }, revision: "r1", text: "Atlas notes: Dana Example agreed the launch plan.", truncated: false };
    if (a.id === "doc-rev") {
      revReads++;
      const text = revReads === 1 ? T : T + "\\nSam Owner: I will also draft the press note. (read " + revReads + ")";
      return { file: file("doc-rev", ${JSON.stringify(DOC_TITLE)}), revision: "r" + revReads, text, truncated: false };
    }
    if (a.id === "doc-notes") return { file: file("doc-notes", "Launch review (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Notes: the beta ships on Monday. Sam Owner sends the budget to finance by Friday.", truncated: false };
    if (a.id === "doc-inflight") return { file: file("doc-inflight", ${JSON.stringify(DOC_TITLE)}), revision: "r1", text: T, truncated: false };
    if (a.id === "doc-undated") return { file: file("doc-undated", "Coffee chat - Notes by Gemini"), revision: "r1", text: "Coffee chat notes. Sam Owner will send the budget to finance.", truncated: false };
    if (a.id === "doc-meet-code") return { file: file("doc-meet-code", "Coffee chat - Notes by Gemini"), revision: "r1", text: "Coffee chat notes. Join abc-defg-hij.", truncated: false };
    if (a.id === "doc-weak-overlap") return { file: file("doc-weak-overlap", "Launch budget planning (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Launch budget planning notes. Dana Example agreed the rollout plan.", truncated: false };
    if (a.id === "doc-weak-overlap-link") return { file: file("doc-weak-overlap-link", "Launch budget planning (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Launch budget planning notes. Join abc-defg-hij.", truncated: false };
    if (a.id === "doc-boundary-review") return { file: file("doc-boundary-review", "Launch planning (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Launch planning notes: the rollout plan is agreed.", truncated: false };
    if (a.id === "doc-off-calendar-dated") return { file: { ...file("doc-off-calendar-dated", "Budget planning (2026-12-08 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-08T06:50:00.000Z" }, revision: "r1", text: "Budget planning notes. Sam Owner will send the budget to finance.", truncated: false };
    if (a.id === "doc-running-fix") {
      runningFixReads++;
      return { file: { ...file("doc-running-fix", "Cascade session (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: runningFixReads === 1 ? "2026-12-07T06:50:00Z" : "2026-12-07T06:55:00Z" }, revision: "r" + runningFixReads, text: runningFixReads === 1 ? "Cascade session notes. Dana Example will send the budget." : "Cascade session notes, corrected. Dana Example will send the budget." };
    }
    if (a.id === "doc-unattached-late") return { file: { ...file("doc-unattached-late", "Cascade session (2026-12-06 14:57 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T07:26:00Z" }, revision: "r1", text: "Cascade session notes. Dana Example: the rollout plan is agreed." };
    if (a.id === "doc-unattached-review") return { file: { ...file("doc-unattached-review", "Cascade session (2026-12-06 14:57 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T07:26:00Z" }, revision: "r1", text: "Cascade session notes: the rollout plan is agreed." };
    if (a.id === "doc-attached-rev") {
      attachedRevReads++;
      return { file: { ...file("doc-attached-rev", "Cascade session (2026-12-06 14:57 GMT+04:00) - Notes by Gemini"), modifiedTime: attachedRevReads === 1 ? "2026-12-07T07:26:00Z" : "2026-12-07T08:10:00Z" }, revision: "r" + attachedRevReads, text: attachedRevReads === 1 ? "Cascade session notes: the rollout plan is agreed." : "Cascade session notes, corrected: the rollout plan is agreed.", truncated: false };
    }
    if (a.id === "doc-undated-rev") {
      undatedRevReads++;
      return { file: { ...file("doc-undated-rev", "Coffee chat - Notes by Gemini"), modifiedTime: undatedRevReads === 1 ? "2026-12-07T06:50:00Z" : "2026-12-07T09:30:00Z" }, revision: "r" + undatedRevReads, text: undatedRevReads === 1 ? "Coffee chat notes. Sam Owner will send the budget to finance." : "Coffee chat notes, revised. Sam Owner will send the budget to finance.", truncated: false };
    }
    if (a.id === "doc-empty-notes") return { file: file("doc-empty-notes", "Launch review (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "", truncated: false };
    // A Gemini notes document holding only its generated-notes boilerplate, and one with a real summary.
    if (a.id === "doc-boilerplate-notes") return { file: file("doc-boilerplate-notes", "Launch review (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Summary\\nNo summary, details, or next steps were generated because there was not enough conversation in a supported language.\\n\\nDetails\\nNo details were generated because there was not enough conversation in a supported language.\\n\\nNext steps\\nNo next steps were generated because there was not enough conversation in a supported language.", truncated: false };
    if (a.id === "doc-boilerplate-second") return { file: { ...file("doc-boilerplate-second", "Board sync (2026-12-08 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-08T06:50:00Z" }, revision: "r1", text: "Summary\\nNo summary, details, or next steps were generated because there was not enough conversation in a supported language.\\n\\nDetails\\nNo details were generated because there was not enough conversation in a supported language.\\n\\nNext steps\\nNo next steps were generated because there was not enough conversation in a supported language.", truncated: false };
    if (a.id === "doc-summary-notes") return { file: file("doc-summary-notes", "Launch review (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "Summary: The team agreed to ship the beta on Monday.\\nDetails: Sam Owner sends the budget to finance.\\nNext steps: Ship on Monday.", truncated: false };
    if (a.id === "doc-none-but-action") return { file: file("doc-none-but-action", "Launch review (2026-12-07 10:00 GMT+04:00) - Notes by Gemini"), revision: "r1", text: "No summary was generated, but Sam Owner will send the budget to finance by Friday.", truncated: false };
    // A running notes document whose title still names last week's occurrence, edited this week.
    if (a.id === "doc-weekly") return { file: { ...file("doc-weekly", "Launch review (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "This week: the beta ships on Monday.", truncated: false };
    // Notes saved the day after their meeting, attached to it, a file reused the next day, and an all-stopword title.
    if (a.id === "doc-attached") return { file: { ...file("doc-attached", "Cascade session (2026-12-06 14:57 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T07:26:00Z" }, revision: "r1", text: "Cascade session notes: the rollout plan is agreed.", truncated: false };
    if (a.id === "doc-recurring") return { file: { ...file("doc-recurring", "Global BD Priority (2026-12-06 14:57 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T07:26:00Z" }, revision: "r1", text: "Global BD Priority notes: the pipeline review is agreed.", truncated: false };
    // A first-ever per-occurrence Gemini notes document of a recurring series, edited four weeks after its occurrence.
    if (a.id === "doc-recurring-notes-late") return { file: { ...file("doc-recurring-notes-late", "Weekly sync - 2026-01-06 09:55 PST - Notes by Gemini"), modifiedTime: "2026-02-03T12:00:00Z" }, revision: "r1", text: "Weekly sync notes: the rollout plan is agreed.", truncated: false };
    if (a.id === "doc-reused") {
      reusedReads++;
      return reusedReads === 1
        ? { file: { ...file("doc-reused", "Cascade session (2026-12-06 14:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-06T11:06:00Z" }, revision: "r1", text: "Cascade session notes: the rollout plan is agreed.", truncated: false }
        : { file: { ...file("doc-reused", "Cascade session (2026-12-06 14:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:10:00Z" }, revision: "r2", text: "Cascade session notes: the rollout plan is agreed.\\nTuesday notes.", truncated: false };
    }
    if (a.id === "doc-sameday") {
      samedayReads++;
      return { file: { ...file("doc-sameday", "Cascade session (2026-12-06 13:00 GMT+04:00) - Notes by Gemini"), modifiedTime: samedayReads === 1 ? "2026-12-06T10:06:00Z" : "2026-12-06T13:05:00Z" }, revision: "r" + samedayReads, text: samedayReads === 1 ? "Cascade session notes." : "Afternoon notes.", truncated: false };
    }
    if (a.id === "doc-sync") return { file: { ...file("doc-sync", "Weekly Sync (2026-12-06 14:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:00:00Z" }, revision: "r1", text: "Dana Example and Bob Example joined. Next day notes.", truncated: false };
    // A first-ever transcript ingested long after its meeting, and a first-seen reused document still titled for an
    // earlier occurrence of a recurring series.
    if (a.id === "doc-late") return { file: { ...file("doc-late", "Cascade session (2026-11-20 10:00 GMT+04:00) - Transcript"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "Cascade session transcript. Dana Example: the rollout plan is agreed, and Dana Example will send it.", truncated: false };
    if (a.id === "doc-late-sync") return { file: { ...file("doc-late-sync", "Cascade Sync (2026-11-20 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T08:10:00Z" }, revision: "r1", text: "Cascade sync notes for the team.", truncated: false };
    if (a.id === "doc-stale-inlag") return { file: { ...file("doc-stale-inlag", "Cascade Sync (2026-12-06 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T08:10:00Z" }, revision: "r1", text: "Cascade sync notes for the team.", truncated: false };
    if (a.id === "doc-late-shared") return { file: { ...file("doc-late-shared", "Cascade rollout readiness (2026-11-20 10:00 GMT+04:00) - Transcript"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "Cascade rollout readiness transcript. Dana Example: the rollout plan is agreed.", truncated: false };
    if (a.id === "doc-reused-guess") return { file: { ...file("doc-reused-guess", "Cascade session (2026-11-20 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "Cascade session notes. Dana Example: the rollout plan is agreed.", truncated: false };
    if (a.id === "doc-late-unrelated") return { file: { ...file("doc-late-unrelated", "Sales review (2026-11-20 10:00 GMT+04:00) - Transcript"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "Sales review transcript. Dana Example: the pipeline is agreed.", truncated: false };
    if (a.id === "doc-series-late") return { file: { ...file("doc-series-late", "Product Weekly (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:00:00Z" }, revision: "r1", text: "Product Weekly notes. Dana Example joined.", truncated: false };
    // An unattached late transcript whose title shares one word with an unrelated same-time calendar event.
    if (a.id === "doc-budget-late") return { file: { ...file("doc-budget-late", "Budget planning (2025-02-10 11:56 EST) - Transcript"), modifiedTime: "2025-03-12T16:45:18.849Z" }, revision: "r1", text: "Budget planning transcript. Dana Example: the plan is agreed.", truncated: false };
    // An unattached late transcript whose one-word title is exactly its occurrence's title.
    if (a.id === "doc-standup-late") return { file: { ...file("doc-standup-late", "Standup (2025-02-10 11:56 EST) - Transcript"), modifiedTime: "2025-03-12T16:45:18.849Z" }, revision: "r1", text: "Standup transcript. Dana Example: the plan is agreed.", truncated: false };
    // A transcript of one occurrence of a recurring series, uploaded weeks after that occurrence.
    if (a.id === "doc-lg") return { file: { ...file("doc-lg", "L-Group Staff Meeting (bi-weekly) - 2025/02/10 11:56 EST - Transcript"), modifiedTime: "2025-03-12T16:45:18.849Z" }, revision: "r1", text: "L-Group staff meeting transcript. Dana Example: the staffing plan is agreed.", truncated: false };
    // The Gemini notes of that same occurrence, saved right after it.
    if (a.id === "doc-lg-notes") return { file: { ...file("doc-lg-notes", "L-Group Staff Meeting (bi-weekly) - 2025/02/10 11:56 EST - Notes by Gemini"), modifiedTime: "2025-02-10T18:10:00.000Z" }, revision: "r1", text: "Notes: the staffing plan is agreed.", truncated: false };
    if (a.id === "doc-lg-during") return { file: { ...file("doc-lg-during", "L-Group Staff Meeting (bi-weekly) - 2025/02/10 11:56 EST - Transcript"), modifiedTime: "2025-03-10T18:20:00.000Z" }, revision: "r1", text: "L-Group staff meeting transcript. Dana Example: the staffing plan is agreed.", truncated: false };
    // A daily series' transcript first registered during the next day's occurrence, both instances carrying the attachment.
    if (a.id === "doc-lg-next") return { file: { ...file("doc-lg-next", "L-Group Staff Meeting (daily) - 2025/02/10 11:56 EST - Transcript"), modifiedTime: "2025-02-11T17:30:00.000Z" }, revision: "r1", text: "L-Group staff meeting transcript. Dana Example: the staffing plan is agreed.", truncated: false };
    // A Meet meeting that runs past midnight, its transcript titled with the next day's recording time.
    if (a.id === "doc-midnight") return { file: { ...file("doc-midnight", "Late review - 2026/12/02 00:05 UTC - Transcript"), modifiedTime: "2026-12-16T09:00:00Z" }, revision: "r1", text: "Late review transcript. Dana Example: the handover is agreed.", truncated: false };
    // A late recurring-series notes document matched to its occurrence, then corrected weeks after it.
    if (a.id === "doc-recurring-notes-fix") {
      recurringNotesFixReads++;
      return {
        file: { ...file("doc-recurring-notes-fix", "Weekly sync - 2026-01-06 09:55 PST - Notes by Gemini"), modifiedTime: recurringNotesFixReads === 1 ? "2026-02-03T12:00:00Z" : "2026-02-10T09:00:00Z" },
        revision: "r" + recurringNotesFixReads,
        text: recurringNotesFixReads === 1 ? "Weekly sync notes: the rollout plan is agreed." : "Weekly sync notes, corrected: the rollout plan is approved.",
        truncated: false,
      };
    }
    if (a.id === "doc-recurring-notes-fix-edit") {
      recurringNotesFixEditReads++;
      return {
        file: { ...file("doc-recurring-notes-fix-edit", "Weekly sync - 2026-01-06 09:55 PST - Notes by Gemini"), modifiedTime: "2026-02-03T12:00:00Z" },
        revision: "r" + recurringNotesFixEditReads,
        text: recurringNotesFixEditReads === 1 ? "Weekly sync notes: the rollout plan is agreed." : "Weekly sync notes, corrected: the rollout plan is approved.",
        truncated: false,
      };
    }
    if (a.id === "doc-recurring-notes-reuse") {
      recurringNotesReuseReads++;
      return {
        file: { ...file("doc-recurring-notes-reuse", "Weekly sync - 2026-01-06 09:55 PST - Notes by Gemini"), modifiedTime: recurringNotesReuseReads === 1 ? "2026-02-03T12:00:00Z" : "2026-02-10T18:30:00Z" },
        revision: "r" + recurringNotesReuseReads,
        text: recurringNotesReuseReads === 1 ? "Weekly sync notes: the rollout plan is agreed." : "Weekly sync notes, now for a later meeting: the rollout plan is approved.",
        truncated: false,
      };
    }
    // A late transcript first matched to its occurrence, then corrected weeks after that occurrence.
    if (a.id === "doc-lg-fix") {
      lgFixReads++;
      return {
        file: { ...file("doc-lg-fix", "L-Group Staff Meeting (bi-weekly) - 2025/02/10 11:56 EST - Transcript"), modifiedTime: lgFixReads === 1 ? "2025-03-12T16:45:18.849Z" : "2025-03-20T09:10:00.000Z" },
        revision: "r" + lgFixReads,
        text: lgFixReads === 1 ? "L-Group staff meeting transcript. Dana Example: the staffing plan is agreed." : "L-Group staff meeting transcript, corrected. Dana Example: the staffing plan is approved.",
        truncated: false,
      };
    }
    if (a.id === "doc-sync-late") return { file: { ...file("doc-sync-late", "Weekly Sync (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:00:00Z" }, revision: "r1", text: "Weekly sync notes for the team.", truncated: false };
    if (a.id === "doc-sync-one-word") return { file: { ...file("doc-sync-one-word", "Weekly Sync (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:00:00Z" }, revision: "r1", text: "Weekly sync notes for the team.", truncated: false };
    if (a.id === "doc-stopword-shared") return { file: { ...file("doc-stopword-shared", "Cascade Sync (2026-11-30 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T10:00:00Z" }, revision: "r1", text: "Cascade sync notes for the team.", truncated: false };
    // A meeting whose transcript is already published, then a first-seen notes document saved the next day.
    if (a.id === "doc-held-first") return { file: { ...file("doc-held-first", "Launch review (2026-12-06 10:00 GMT+04:00) - Transcript"), modifiedTime: "2026-12-06T07:10:00Z" }, revision: "r1", text: "Launch review transcript. Dana Example: the launch checklist is ready.", truncated: false };
    if (a.id === "doc-late-held") return { file: { ...file("doc-late-held", "Launch review (2026-12-06 10:00 GMT+04:00) - Notes by Gemini"), modifiedTime: "2026-12-07T06:50:00Z" }, revision: "r1", text: "Notes for the launch review.", truncated: false };
    if (a.id === "doc-empty") return { file: file("doc-empty", "Untitled - Notes by Gemini"), revision: "r1", text: "", truncated: false };
    if (a.id === "doc-empty-second") return { file: file("doc-empty-second", "Untitled - Notes by Gemini"), revision: "r1", text: "", truncated: false };
    if (a.id === "doc-gone") throw new Error("Google API 404: File not found");
    if (a.id === "doc-limited") throw new Error("Google API 403: User rate limit exceeded");
    throw new Error("no such file");
  },
} } };`;

export const STUBS: Record<string, Stub> = {
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [calendar_list_events, calendar_get_event, drive_list_meeting_documents, drive_read_file] }
migrations: true
worker: { entry: src/main.ts }`,
    main: GOOGLE_MAIN,
    // The calendar the stand-in serves by event id: what a test seeds and what meeting_match's offered events update.
    migration: "create table calendar_events (id text primary key, event jsonb not null);\n",
  },
  "chief-of-staff": CHIEF_OF_STAFF,
};

export const moduleRoot = (): string => root({ module: "meetings", stubs: STUBS, real: ["tasks"] });

export async function meetingsWorld(): Promise<HostWorld> {
  const h = await moduleWorld({ module: "meetings", stubs: STUBS, real: ["tasks"], review: async () => ({ decision: "approve", reason: "test" }) });
  await holdModule(h, "meetings");
  return h;
}
