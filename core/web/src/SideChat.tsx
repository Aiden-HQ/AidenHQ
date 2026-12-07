// The side chat beside a task (the task page): ask about the task without posting on it or waking its agent. The first question
// makes the chat (with Aiden, one per task); after that it is a chat like any other, kept with the task and listed on it.
import { useState } from "react";
import { Composer, Conversation, useMates } from "./ChatPane";
import { SignInRequired } from "./kernel";
import { chatApi } from "./kernel-chat";
import type { IssueView } from "./kernel-tasks";

const FRONT = "chief-of-staff";

type Props = { issue: IssueView; mobile: boolean; go: (h: string) => void; onSignIn: () => void; toast: (t: string) => void; onChanged: () => void };

export function SideChat({ issue, mobile, go, onSignIn, toast, onChanged }: Props) {
  const [open, setOpen] = useState(!!issue.aside);
  const mates = useMates(onSignIn);
  const aiden = { key: FRONT, name: mates.find((m) => m.key === FRONT)?.name ?? "Aiden" };
  const who = issue.assigneeName ?? "its agent";
  const ask = async (text: string, files: File[]) => {
    if (!text.trim()) return;
    try {
      // The side chat doesn't exist until this question makes it, so a file has nowhere to go yet.
      if (files.length) throw new Error("Ask first; files can go with the next message.");
      await chatApi.ask(issue.id, text, FRONT);
      onChanged();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      throw e;
    }
  };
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
                <div className="conv-scroll"><div className="conv-inner"><p className="conv-empty muted">Ask what is going on, or why it stopped.</p></div></div>
                <Composer placeholder="Ask about this task" draftKey={`draft:aside:${issue.id}`} mobile={mobile} autoFocus={!mobile} onSend={ask} />
              </section>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
