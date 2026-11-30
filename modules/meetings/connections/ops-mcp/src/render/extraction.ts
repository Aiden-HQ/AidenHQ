import { z } from "zod";

const line = (max: number) => z.string().trim().min(1).max(max);

export const ExtractionSchema = z.object({
  summary: z.string().trim().min(1).max(4000).describe("Brief neutral summary (one paragraph)"),
  decisions: z
    .array(
      z.object({
        text: line(600),
        kind: z.enum(["explicit", "probable"]).describe("explicit = clearly stated as decided; probable = likely conclusion, not confirmed"),
      }),
    )
    .max(30)
    .default([]),
  actions: z
    .array(
      z.object({
        owner: z.string().trim().max(120).nullable().describe("Person responsible; null if unclear. Never guess."),
        action: line(600),
        deadline: z.string().trim().max(120).nullable().describe("Only if explicitly stated in the source; else null"),
        source_quote: z.string().trim().max(400).optional().describe("Short supporting quote from the source"),
      }),
    )
    .max(40)
    .default([]),
  open_questions: z.array(line(600)).max(30).default([]),
  context: z.array(line(800)).max(20).default([]).describe("Important background context"),
  people: z.array(line(120)).max(60).default([]),
  topics: z.array(line(120)).max(20).default([]),
});

export type Extraction = z.infer<typeof ExtractionSchema>;

/** Neutralizes model-supplied text before it enters markdown: HTML comments are removed (so markers can't be forged), newlines flattened (no injected headings or frontmatter), leading heading/quote/list syntax escaped. */
export function inline(text: string): string {
  return text
    .replace(/<!--|-->/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^([#>]|-{3,}|\*{3,})/, "\\$1");
}

export function paragraph(text: string): string {
  return text
    .replace(/<!--|-->/g, "")
    .split(/\n{2,}/)
    .map((p) => inline(p))
    .filter(Boolean)
    .join("\n\n");
}

export const NO_CONTENT_SUMMARY = "No content captured in this recording; the source document was empty or contained no usable transcript.";

/** The stub published when a matched source's document has no usable text, so the meeting stays in `src_meetings`. Never produced from source text. */
export function stubExtraction(summary = NO_CONTENT_SUMMARY): Extraction {
  return { summary: summary || NO_CONTENT_SUMMARY, decisions: [], actions: [], open_questions: [], context: [], people: [], topics: [] };
}

export function hasUsableText(text: string | undefined): boolean {
  return (text ?? "").trim().length > 0;
}
