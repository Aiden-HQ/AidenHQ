// A published meeting's note: the markdown stored on the
// meeting's row and served from src_meetings.notes. The row holds the note's metadata.
import { type Action, type Extraction, inline, paragraph } from "./extraction.ts";
import { localParts } from "./time.ts";

type NoteMeeting = { title: string; start_at: string; end_at: string; timezone: string; attendees: string[]; html_link?: string | null };
type NoteSource = { label: string; link?: string | null };

/** What `meeting_note_correct` can edit, and what `renderNote` generates around it. */
export const NOTE_EDIT_SURFACE = {
  editable: ["title", "summary", "decisions", "actions", "open_questions", "context", "people"],
  generated: [
    "date/time/timezone/attendees header",
    "## Source section",
    "section headings",
    "list/checkbox/em-dash formatting",
    "(probable) prefixes",
    "None recorded",
  ],
} as const;

const bullets = (items: string[], empty = "- None recorded"): string => (items.length ? items.map((i) => `- ${inline(i)}`).join("\n") : empty);

export function headerLine(m: Pick<NoteMeeting, "start_at" | "end_at" | "timezone" | "attendees">): string {
  const start = localParts(Date.parse(m.start_at), m.timezone);
  const end = localParts(Date.parse(m.end_at), m.timezone);
  return `${start.date} ${start.time}–${end.time} (${m.timezone})${m.attendees.length ? ` · ${m.attendees.map(inline).join(", ")}` : ""}`;
}

/** The line `renderNote` writes for one action. */
export function actionLine(a: Action): string {
  return `- [ ] ${a.owner ? inline(a.owner) : "Unassigned"} — ${inline(a.action)}${a.deadline ? ` (due: ${inline(a.deadline)})` : ""}`;
}

export function actionLines(x: Extraction): string[] {
  return x.actions.map(actionLine);
}

/** A line's text for comparison: any list marker and check state drop out, so a plain keep_as_prose entry matches its bullet. */
export function comparableActionLine(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/^\[[ xX]\]\s*/, "");
}

/** The bullet lines of a stored note's `## Actions` section, trimmed; the section ends at the next `## ` heading. */
export function noteActionLines(note: string): string[] {
  const lines = note.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "## Actions");
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim().startsWith("## ")) break;
    const bullet = line.trim();
    if (/^[-*+] /.test(bullet) && comparableActionLine(bullet) !== "None recorded") out.push(bullet);
  }
  return out;
}

export function renderNote(m: NoteMeeting, x: Extraction, sources: NoteSource[]): string {
  const actions = actionLines(x);
  const sourceLines = sources.map((s) => `- Google Drive: ${inline(s.label)}${s.link ? ` — ${s.link}` : ""}`);
  if (m.html_link) sourceLines.push(`- calendar: ${m.html_link}`);
  return [
    `# ${inline(m.title)}`,
    "",
    headerLine(m),
    "",
    "## Summary",
    "",
    paragraph(x.summary),
    "",
    "## Decisions",
    "",
    bullets(x.decisions.map((d) => (d.kind === "probable" ? `(probable) ${d.text}` : d.text))),
    "",
    "## Actions",
    "",
    actions.length ? actions.join("\n") : "- None recorded",
    "",
    "## Open Questions",
    "",
    bullets(x.open_questions),
    ...(x.context.length ? ["", "## Context", "", bullets(x.context)] : []),
    ...(x.people.length ? ["", "## People", "", bullets(x.people)] : []),
    "",
    "## Source",
    "",
    sourceLines.join("\n") || "- None recorded",
    "",
  ].join("\n");
}

const SECTION_FIELDS: Record<string, string> = {
  "## Summary": "summary",
  "## Decisions": "decisions",
  "## Actions": "actions",
  "## Open Questions": "open_questions",
  "## Context": "context",
  "## People": "people",
  "## Source": "Source section",
};

function sectionAt(lines: string[], index: number): { heading: string; field: string } | undefined {
  for (let i = index; i >= 0; i--) {
    const heading = lines[i]?.trim() ?? "";
    if (heading.startsWith("## ")) return { heading, field: SECTION_FIELDS[heading] ?? heading.slice(3).toLowerCase() };
  }
  return undefined;
}

/** An actionable refusal for text in the rendered note that the editable title and extraction fields do not own. */
export function generatedNoteRefusal(note: string, find: string, header: string): string {
  const lines = note.split(/\r?\n/);
  const titleIndex = lines.findIndex((line) => line.trim().startsWith("# "));
  const headerIndex = titleIndex >= 0 ? lines.findIndex((line, i) => i > titleIndex && line.trim().length > 0) : -1;
  const noteHeader = headerIndex >= 0 && !(lines[headerIndex] ?? "").trim().startsWith("#") ? (lines[headerIndex] ?? "").trim() : "";
  if (header.includes(find) || (noteHeader.length > 0 && noteHeader.includes(find))) {
    return "that text is in the generated date/time/timezone/attendees header. It follows the meeting record and calendar event; update the calendar event, then call `meeting_refresh` to re-render the note.";
  }
  const formattingOnly = /^(?:[-*+]\s+|-\s*\[[ xX]\]\s*|—|\s*—\s*)$/.test(find);
  if (formattingOnly) {
    return "list, checkbox and em-dash formatting is generated by the note renderer. Edit the wording (and for actions the owner, action or deadline) in the matching extraction field without the list marker instead.";
  }
  const sourceHeading = lines.findIndex((line) => line.trim() === "## Source");
  if (sourceHeading >= 0) {
    const sourceEnd = lines.findIndex((line, i) => i > sourceHeading && line.trim().startsWith("## "));
    const sourceLines = lines.slice(sourceHeading + 1, sourceEnd < 0 ? undefined : sourceEnd);
    const sourceText = [lines[sourceHeading] ?? "", ...sourceLines].join("\n");
    if (sourceText.includes(find)) {
      const line = sourceLines.find((l) => l.includes(find))?.trim() ?? "";
      if (line.startsWith("- calendar:")) {
        return "that text is in the generated `## Source` calendar line. It follows the meeting record/calendar event; update the calendar event's link, then call `meeting_refresh` to re-render the note.";
      }
      return "that text is in the generated `## Source` section (linked Google Drive sources and the calendar link). It is not editable in the note: unlink the linked source with `meeting_source_unlink` (use the `source_id` from `meeting_note_read`'s `sources` field), or update the meeting's calendar event.";
    }
  }
  const hitIndex = lines.findIndex((line) => line.includes(find));
  const hit = hitIndex >= 0 ? (lines[hitIndex]?.trim() ?? "") : "";
  const section = hitIndex >= 0 ? sectionAt(lines, hitIndex) : undefined;
  if (hit.startsWith("## ")) {
    return `that text is a generated section heading. Edit the \`${section?.field ?? "matching extraction"}\` wording instead; headings are generated from the section.`;
  }
  if (hit.startsWith("# ")) {
    return "that text is the generated note title line (`# ...`). Edit the meeting title itself without the `# ` marker instead.";
  }
  if (hit.includes("(probable)")) {
    return "the `(probable)` prefix is generated from the decision's kind. Edit the decision wording (without the prefix) or publish the extraction with the intended kind instead.";
  }
  if (hit.includes("None recorded")) {
    return `\`None recorded\` is generated for an empty${section?.field ? ` \`${section.field}\`` : ""} section. Add an item to the matching extraction field instead.`;
  }
  if (/^(?:[-*+] |-\s*\[[ xX]\] )/.test(hit)) {
    const field = section?.field ?? "matching extraction field";
    const formatting = section?.heading === "## Actions" ? "list, checkbox and em-dash formatting" : "list and em-dash formatting";
    return `the ${formatting} in \`${field}\` is generated. Edit the wording${section?.heading === "## Actions" ? " (or the owner, action or deadline)" : ""} without the list marker instead.`;
  }
  if (hit && section && section.heading !== "## Source") {
    return `that rendered text is in the \`${section.field}\` section, but its wrapping or formatting is generated. Edit the \`${section.field}\` wording in the extraction (or title) instead.`;
  }
  return "that text is generated by the note renderer (for example section headings, list/checkbox/em-dash formatting, `(probable)` prefixes or `None recorded`). Edit the owning title or extraction wording instead; the header follows the meeting record/calendar event and Source lines follow linked sources.";
}
