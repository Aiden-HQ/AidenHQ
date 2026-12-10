// A published meeting's note: the markdown the legacy canonical vault note carried (render/notes.ts), now stored on the
// meeting's row and served from src_meetings.notes. The row holds the metadata the vault note's frontmatter did.
import { type Action, type Extraction, inline, paragraph } from "./extraction.ts";
import { localParts } from "./time.ts";

type NoteMeeting = { title: string; start_at: string; end_at: string; timezone: string; attendees: string[]; html_link?: string | null };
type NoteSource = { label: string; link?: string | null };

const bullets = (items: string[], empty = "- None recorded"): string => (items.length ? items.map((i) => `- ${inline(i)}`).join("\n") : empty);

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
  const start = localParts(Date.parse(m.start_at), m.timezone);
  const end = localParts(Date.parse(m.end_at), m.timezone);
  const actions = actionLines(x);
  const sourceLines = sources.map((s) => `- Google Drive: ${inline(s.label)}${s.link ? ` — ${s.link}` : ""}`);
  if (m.html_link) sourceLines.push(`- calendar: ${m.html_link}`);
  return [
    `# ${inline(m.title)}`,
    "",
    `${start.date} ${start.time}–${end.time} (${m.timezone})${m.attendees.length ? ` · ${m.attendees.map(inline).join(", ")}` : ""}`,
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
