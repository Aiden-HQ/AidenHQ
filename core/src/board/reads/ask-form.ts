import { z } from "zod";
import type { Question } from "../contract.ts";

// The form an ask offers: `<!-- aidenhq-questions:[{"question","options","multi"?}] -->` in its question, at most four
// questions of five options. An option that reads like an approval is dropped (only a card or the owner's own words
// approve), and a question left without options goes with it.
const QUESTIONS = /<!-- aidenhq-questions:(\[[^\n]*?\]) -->/;
const RawQuestion = z.object({ question: z.string().min(1), options: z.array(z.unknown()), multi: z.boolean().optional() });
// `options` are the ask's first question's own, for one-tap answers; none when that question was dropped.
export function askForm(body: string): { text: string; options: string[]; questions: Question[] } {
  const m = QUESTIONS.exec(body);
  const text = body.replace(QUESTIONS, "").trim();
  let raw: unknown;
  try {
    raw = m?.[1] ? JSON.parse(m[1]) : undefined;
  } catch {
    raw = undefined;
  }
  const kept = (Array.isArray(raw) ? raw : []).slice(0, 4).map((q): Question | undefined => {
    const r = RawQuestion.safeParse(q);
    if (!r.success) return undefined;
    const options = r.data.options.filter((o): o is string => typeof o === "string" && o.length > 0 && !/^\s*(apply|approve|reject)\b/i.test(o)).slice(0, 5);
    return options.length ? { question: r.data.question, options, ...(r.data.multi ? { multi: true } : {}) } : undefined;
  });
  const questions = kept.filter((q): q is Question => q !== undefined);
  return { text, options: kept[0]?.options ?? [], questions: questions.length ? questions : [{ question: text, options: [] }] };
}
