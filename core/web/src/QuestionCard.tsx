// A module's short question to the owner (`owner.question`): its words, what it quotes, and its one to three buttons. Shown in
// the chat with the lead agent and in Needs you. Every word is plain text: no link or formatting in it is drawn as one.
import { useEffect, useState } from "react";
import type { OwnerQuestion } from "./kernel-home";
import { clockOpts } from "./time-format";
import { Button } from "./ui";
import { errText } from "./util";

const clock = (at: string) => new Date(at).toLocaleTimeString(undefined, clockOpts());

/** Whether its deadline has passed, told as it passes (never, with no deadline). */
export function usePast(at: string | undefined): boolean {
  const [past, setPast] = useState(() => !!at && Date.parse(at) <= Date.now());
  useEffect(() => {
    if (!at) return;
    const left = Date.parse(at) - Date.now();
    setPast(left <= 0);
    if (left <= 0) return;
    const t = window.setTimeout(() => setPast(true), left);
    return () => clearTimeout(t);
  }, [at]);
  return past;
}

/** `bare`: its heading already says the question. `hold`: an earlier visit's cached copy, not answerable until the fresh one lands. */
export function QuestionCard({ q, bare, hold, onAnswer }: { q: OwnerQuestion; bare?: boolean; hold?: boolean; onAnswer: (option: number) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const past = usePast(q.expiresAt);
  const open = q.state === "open" && !past;
  const answer = (option: number) => {
    setBusy(true);
    setError("");
    onAnswer(option).catch((e: unknown) => setError(errText(e))).finally(() => setBusy(false));
  };
  const ended = q.state === "answered" ? `Answered: ${q.answer ?? ""}` : q.state === "withdrawn" ? "No longer needed" : "Expired: not answered in time";
  return (
    <section className={`question-card${open ? "" : " ended"}${bare ? " bare" : ""}`} aria-label="A question for you">
      {!bare && <p className="question-text">{q.text}</p>}
      {q.quote && <blockquote className="question-quote">{q.quote.text}</blockquote>}
      {open ? (
        <div className="question-foot">
          {q.options.map((o, i) => <Button key={o} variant={i === 0 ? "primary" : "default"} disabled={busy || hold} onClick={() => answer(i)}>{o}</Button>)}
          <span className="question-until">Open until {clock(q.expiresAt)}</span>
        </div>
      ) : (
        <p className="question-ended" role="status">{ended}</p>
      )}
      {error && <p className="q-error" role="alert">{error}</p>}
    </section>
  );
}
