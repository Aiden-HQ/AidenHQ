// The side chat beside a task (the task page): ask about the task without posting on it or waking its agent. The first question
// makes the chat (with Aiden, one per task); after that it is a chat like any other, kept with the task and listed on it.
import { useRef, useState } from "react";
import { Composer, Conversation, PendingBubble, UnconfirmedSend, carryDraft, dropDraft, useMates, type Pending } from "./ChatPane";
import { HttpStatusError, SignInRequired } from "./kernel";
import { chatApi } from "./kernel-chat";
import type { IssueView } from "./kernel-tasks";

const FRONT = "chief-of-staff";

type Props = { issue: IssueView; mobile: boolean; go: (h: string) => void; onSignIn: () => void; toast: (t: string) => void; onChanged: () => void };

export function SideChat({ issue, mobile, go, onSignIn, toast, onChanged }: Props) {
  const [open, setOpen] = useState(!!issue.aside);
  const mates = useMates(onSignIn);
  const aiden = { key: FRONT, name: mates.find((m) => m.key === FRONT)?.name ?? "Aiden" };
  const who = issue.assigneeName ?? "its agent";
  // The question on its way: a refusal keeps it as "Not sent" with Retry; an unanswered request leaves it to the composer.
  const [pending, setPending] = useState<Pending | null>(null);
  // A retry has no composer send to carry its note, so it says here when the answer can't be confirmed.
  const [notice, setNotice] = useState("");
  // The words the kernel has taken: a Retry sends outside the composer, so its own success must clear the live box too.
  const [accepted, setAccepted] = useState<{ text: string; n: number } | undefined>(undefined);
  const acceptedN = useRef(0);
  // Retry sits outside the composer's own busy state, so both share this guard: one question is on its way at a time.
  const inflight = useRef(false);
  const ask = async (text: string, files: File[], retried = false) => {
    if (!text.trim()) return;
    // The side chat doesn't exist until this question makes it, so a file has nowhere to go yet.
    if (files.length) throw new Error("Ask first; files can go with the next message.");
    if (inflight.current) throw new Error("Wait for the question already on its way.");
    inflight.current = true;
    const p: Pending = { id: Date.now() + Math.random(), text, files, attached: 0, state: "sending" };
    setPending(p);
    setNotice("");
    try {
      const made = await chatApi.ask(issue.id, text, FRONT);
      carryDraft(`draft:aside:${issue.id}`, `draft:${made.task}`, text);
      dropDraft(`draft:aside:${issue.id}`, text);
      setAccepted({ text, n: ++acceptedN.current });
      // The question is the chat's now: unlock, and say so if the page can't switch to it.
      setPending(null);
      setNotice("Your question was sent.");
      onChanged();
    } catch (e) {
      if (e instanceof SignInRequired) (setPending(null), onSignIn());
      // A refusal did not post the question, so Retry is safe; with no answer it may have landed, so the words go back to the
      // composer to be checked rather than posted twice.
      else if (e instanceof HttpStatusError && e.status < 500) setPending((now) => (now?.id === p.id ? { ...now, state: "failed", error: e.message } : now));
      else {
        // An unconfirmed Retry has no composer copy to fall back on: keep its question beside the newer draft instead.
        setPending((now) => (retried && now?.id === p.id ? { ...now, state: "unconfirmed" } : null));
        throw new UnconfirmedSend("Couldn't confirm it reached Aiden; check the task before sending again.");
      }
      throw e;
    } finally {
      inflight.current = false;
    }
  };
  const retry = (p: Pending) =>
    void ask(p.text, [], true).catch((e: Error) => {
      if (e instanceof UnconfirmedSend) setNotice(e.message);
    });
  return (
    <section className="tk-area side-chat" aria-label="Side chat">
      <h3>Ask about this task</h3>
      <p className="muted small">Questions here stay out of the task's thread, and {who} isn't woken. {aiden.name} answers from what the task says.</p>
      {!open && !issue.aside ? (
        <div className="tk-acts"><button type="button" className="btn" onClick={() => setOpen(true)}>Ask {aiden.name}…</button></div>
      ) : (
        <div className="side-chat-box">
          {issue.aside ? (
            <Conversation key={issue.aside.id} task={issue.aside.id} agent={aiden} mobile={mobile} mates={mates} go={go} onSignIn={onSignIn} toast={toast} compact empty="Ask what is going on, or why it stopped." />
          ) : (
            <div className="chatpane">
              <section className="ws-main conv">
                <div className="conv-scroll">
                  <div className="conv-inner">
                    {pending ? (
                      <PendingBubble text={pending.text} files={[]} state={pending.state} error={pending.error} retry={() => retry(pending)} />
                    ) : (
                      <p className="conv-empty muted">Ask what is going on, or why it stopped.</p>
                    )}
                  </div>
                </div>
                {notice && <div className="alert" role="status">{notice}</div>}
                <Composer placeholder="Ask about this task" draftKey={`draft:aside:${issue.id}`} mobile={mobile} autoFocus={!mobile} onSend={ask} accepted={accepted} locked={pending?.state === "sending"} />
              </section>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
