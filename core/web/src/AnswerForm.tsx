// The one control for answering an agent's questions: chat replies, asks from delegated work and My day's Needs-you rows.
// A single single-choice question answers on one tap; a typed reply sends on Enter or Send; several questions or a multi-select
// pick, then Send (Enter there sends nothing). Answers are only words: they never approve anything. The control is locked while sending; a failure keeps the typed
// text and shows under the control.
import { useState } from "react";

/** One question an agent asks: its text, the options it offers (the first is its recommendation) and whether several may be picked. */
export type Question = { question: string; options: string[]; multi?: boolean };

/** One answer on its way: locked while sending, the error said under the control. */
function useSending(onAnswer: (text: string) => Promise<unknown>) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState("");
  const submit = (text: string) => {
    setState("sending");
    setError("");
    onAnswer(text).then(
      () => setState("sent"),
      (e: Error) => (setError(e.message), setState("idle")),
    );
  };
  return { state, error, submit };
}

/**
 * A single question as a sheet: large options, the recommended one picked, and a primary button that says which answer it
 * sends. An answer cannot be taken back, so picking and sending are two taps.
 */
export function AnswerSheet({ options, onAnswer, extra, children }: { options: string[]; onAnswer: (text: string) => Promise<unknown>; /** The sheet's other foot controls. */ extra?: React.ReactNode; /** Above the options: the question's own text. */ children?: React.ReactNode }) {
  const [picked, setPicked] = useState(options[0]!);
  const [own, setOwn] = useState("");
  const { state, error, submit } = useSending(onAnswer);
  if (state === "sent") return <p className="q-sent" role="status">Sent</p>;
  const busy = state === "sending";
  return (
    <div className="qsheet">
      {children}
      <div className="qsheet-opts" role="group" aria-label="Answers">
        {options.map((o, i) => (
          <button key={o} type="button" className={`q-opt${picked === o ? " on" : ""}`} aria-pressed={picked === o} disabled={busy} onClick={() => setPicked(o)}>
            <span className="q-label">{o}</span>
            {i === 0 && <span className="q-rec">Recommended</span>}
          </button>
        ))}
      </div>
      <form className="qsheet-own" onSubmit={(e) => (e.preventDefault(), own.trim() && submit(own.trim()))}>
        <input className="q-own" aria-label="Type your answer" placeholder="Or type your answer" value={own} disabled={busy} onChange={(e) => setOwn(e.target.value)} />
        <button type="submit" className="btn" disabled={busy || !own.trim()}>Send</button>
      </form>
      {error && <p className="q-error" role="alert">{error}</p>}
      <div className="qsheet-foot">
        <button type="button" className="btn primary" disabled={busy} onClick={() => submit(picked)}>Send: {picked}</button>
        {extra}
      </div>
    </div>
  );
}

export function AnswerForm({ questions, onAnswer, autoFocus, askedAbove }: { questions: Question[]; onAnswer: (text: string) => Promise<unknown>; autoFocus?: boolean; /** The question is already shown above: a single one drops its own heading. */ askedAbove?: boolean }) {
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [own, setOwn] = useState<string[]>(() => questions.map(() => ""));
  const { state, error, submit } = useSending(onAnswer);
  const one = questions.length === 1 ? questions[0]! : undefined;
  const tap = Boolean(one && !one.multi && one.options.length);
  const typed = Boolean(one && !one.options.length);
  const pick = (n: number, o: string, multi?: boolean) =>
    setPicked((p) => p.map((cur, i) => (i !== n ? cur : multi ? (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o]) : cur[0] === o ? [] : [o])));
  const reply = (n: number) => [...(tap ? [] : picked[n]!), own[n]!.trim()].filter(Boolean).join(", ");
  const ready = questions.some((_, n) => reply(n));
  const send = () => submit(questions.map((q, n) => (questions.length === 1 ? reply(n) : `**${q.question}**\n${reply(n) || "(skipped)"}`)).join("\n\n"));
  if (state === "sent") return <p className="q-sent" role="status">Sent</p>;
  return (
    <div className="qform">
      {questions.map((q, n) => (
        <fieldset key={n} className="q" disabled={state === "sending"}>
          {!(askedAbove && one) && (
            <legend>
              {questions.length > 1 && <span className="q-num">{n + 1}</span>}
              {q.question}
              {q.multi && <span className="muted small"> · pick any</span>}
            </legend>
          )}
          <div className={tap ? "q-tap" : "q-opts"}>
            {q.options.map((o, i) => {
              const on = picked[n]!.includes(o);
              return (
                <button key={o} type="button" className={`q-opt${on ? " on" : ""}`} aria-pressed={tap ? undefined : on} autoFocus={autoFocus && i === 0} onClick={() => (tap ? submit(o) : pick(n, o, q.multi))}>
                  {!tap && <span className={`q-mark${q.multi ? " box" : ""}`} />}
                  <span className="q-label">{o}</span>
                  {i === 0 && <span className="q-rec">Recommended</span>}
                </button>
              );
            })}
          </div>
          <input
            className="q-own"
            aria-label={tap || typed ? "Type your answer" : `Your own answer to: ${q.question}`}
            placeholder={tap || typed ? "Type your answer" : "Or in your own words…"}
            value={own[n]}
            autoFocus={autoFocus && !q.options.length && n === 0}
            onChange={(e) => setOwn((p) => p.map((x, i) => (i === n ? e.target.value : x)))}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && (tap || typed) && ready && submit(reply(0))}
          />
        </fieldset>
      ))}
      {error && <p className="q-error" role="alert">{error}</p>}
      {!tap && (
        <div className="row-end">
          <button className="btn primary" disabled={!ready || state === "sending"} onClick={send}>
            Send {questions.length > 1 ? "answers" : "answer"}
          </button>
        </div>
      )}
    </div>
  );
}
