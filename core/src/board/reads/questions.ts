import type { OwnerQuestionRow } from "../../notify/index.ts";
import type { OwnerQuestion } from "../contract.ts";
import { iso } from "./common.ts";

/** A module's question as the Board shows it. */
export const questionView = (q: OwnerQuestionRow): OwnerQuestion => ({ id: q.id, text: q.text, quote: q.quote === null ? null : { text: q.quote, untrusted: true }, options: q.options, state: q.state, answer: q.answer, expiresAt: iso(q.expires_at) });
