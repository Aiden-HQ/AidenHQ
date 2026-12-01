import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type DriveFile, type DriveSearch, type NormalizedEvent, pageText } from "./workspace.js";

interface FixtureDoc extends DriveFile {
  text: string;
}

/** Serves calendar events and Drive documents from JSON fixtures: <dir>/calendar/*.json (NormalizedEvent[]), <dir>/drive/*.json ({id, name, mimeType, modifiedTime, webViewLink, text}[]). */
export class FixtureWorkspace {
  private readonly events: NormalizedEvent[];
  private readonly docs: FixtureDoc[];

  constructor(dir: string) {
    this.events = readJsonArrays<Partial<NormalizedEvent>>(join(dir, "calendar")).map((e) => ({ all_day: false, attendees: [], attachments: [], description: "", ...e }) as NormalizedEvent);
    this.docs = readJsonArrays<FixtureDoc>(join(dir, "drive"));
  }

  async listEvents(start: string, end: string, query?: string, max = 100): Promise<NormalizedEvent[]> {
    const s = Date.parse(start);
    const e = Date.parse(end);
    return this.events
      .filter((ev) => Date.parse(ev.end) > s && Date.parse(ev.start) < e)
      .filter((ev) => !query || ev.title.toLowerCase().includes(query.toLowerCase()))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .slice(0, max);
  }

  async getEvent(id: string): Promise<NormalizedEvent> {
    const ev = this.events.find((x) => x.id === id);
    if (!ev) throw new Error(`fixture event not found: ${id}`);
    return ev;
  }

  async recentFiles(since: string, max = 50, _pageToken?: string): Promise<DriveFile[]> {
    return this.docs.filter((d) => !d.modifiedTime || d.modifiedTime > since).slice(0, max).map(strip);
  }

  async recentFilesPaged(since: string, max = 50, pageToken?: string) {
    const files = await this.recentFiles(since, max, pageToken);
    return { files, truncated: false };
  }

  async meetingDocuments(since: string, nameHints: string[], max = 50, _pageToken?: string) {
    const files = (await this.recentFiles(since, 500)).filter((d) => nameHints.some((h) => d.name.includes(h))).slice(0, max);
    return { files, truncated: false };
  }

  async searchFiles(query: string | DriveSearch | { query?: string; q?: string; max_results?: number }, max = 25, _pageToken?: string) {
    const s = typeof query === "string" ? { text: query } : query;
    const text = (("text" in s ? s.text : undefined) ?? ("query" in s ? s.query : undefined) ?? s.q ?? "").toLowerCase();
    const limit = "max_results" in s && typeof s.max_results === "number" ? s.max_results : max;
    const files = this.docs.filter((d) => d.name.toLowerCase().includes(text) || d.text.toLowerCase().includes(text)).slice(0, limit).map(strip);
    return { files, truncated: false };
  }

  async readFile(id: string, maxChars = 400_000, offset = 0, expectVersion?: string): Promise<{ file: DriveFile; revision: string; text: string; truncated: boolean; next_offset?: number }> {
    const d = this.docs.find((x) => x.id === id);
    if (!d) throw new Error(`fixture document not found: ${id}`);
    const revision = String(d.version ?? d.modifiedTime ?? "");
    if (expectVersion !== undefined && revision !== expectVersion) throw new Error("The document changed while it was being read: call drive_read_file again with offset 0");
    return { file: strip(d), revision, ...pageText(d.text, Math.max(0, Math.floor(offset)), maxChars) };
  }
}

function strip({ text: _text, ...file }: FixtureDoc): DriveFile {
  return file;
}

function readJsonArrays<T>(dir: string): T[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files.flatMap((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T[]);
}
