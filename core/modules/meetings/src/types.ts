// The matcher's shapes (legacy ops-mcp matching/types.ts). The kernel checks tool arguments against each tool's
// declared input schema before the worker sees them, so these are the shapes the schemas in worker.ts describe.

export type CalendarEvent = {
  id: string;
  series_id?: string;
  title: string;
  start: string;
  end: string;
  timezone?: string;
  all_day?: boolean;
  status?: string;
  organizer?: { email?: string; self?: boolean };
  attendees: { name?: string; email?: string; self?: boolean; response_status?: string }[];
  location?: string;
  meet_link?: string;
  attachments: { file_id?: string; title?: string; url?: string }[];
  html_link?: string;
};

export type MatchHints = { title_guesses: string[]; people: string[] };

type ScoreComponents = { temporal: number; title: number; attendees: number; filename: number; link: number };

export type ScoredCandidate = {
  event_id: string;
  title: string;
  start: string;
  end: string;
  score: number;
  components: ScoreComponents;
  explicit_link: boolean;
  notes: string[];
};

export type MatchDecision = {
  status: "matched" | "needs_review" | "unmatched";
  score: number;
  chosen?: ScoredCandidate | undefined;
  candidates: ScoredCandidate[];
  explanation: string;
};

export type SourceEvidence = {
  // The start time the document's title names, and when it was last modified.
  startMs?: number;
  endMs?: number;
  // The owner's local date the title names.
  dateHint?: string;
  titleHints: string[];
  filenameTitle?: string;
  // A bounded prefix of the source's text.
  text: string;
  driveFileId?: string;
  peopleHints: string[];
};
