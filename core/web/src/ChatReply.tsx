// A chat's parts around a reply: what is happening now, why a run stopped and its one fix, copying an answer, and the
// files the run attached. All words are chosen in code; file bytes come only from the signed-in attachment route, which
// serves them with `Content-Security-Policy: sandbox`, so nothing in a file runs in the board's origin.
import { useState } from "react";
import { displayName } from "./connection-groups";
import type { Thread } from "./kernel-chat";
import { Button, LinkButton } from "./ui";

export type Step = { connection: string; tool: string; access: "read" | "write" | "destructive" };

/** The running tool as one plain line. Only its name is read; its arguments never reach the board. */
export function stepWords(s: Step): string {
  const parts = s.tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.:-]+/);
  const has = (...v: string[]) => v.some((x) => parts.includes(x));
  if (s.connection === "web") return has("search") ? "Searching the web" : "Reading a web page";
  if (s.connection === "core") return has("memory") ? "Checking its notes" : has("advisor") ? "Asking the advisor" : has("task", "tasks") ? "Updating the task" : "Working";
  const verb = has("search", "find", "query") ? "Searching" : has("get", "list", "read", "fetch") ? "Reading" : has("send", "post", "reply", "forward") ? "Writing in" : has("delete", "remove", "trash") ? "Removing from" : s.access === "read" ? "Reading" : s.access === "write" ? "Updating" : "Changing";
  return `${verb} ${displayName(s.connection)}`;
}

type Failure = NonNullable<Thread["failure"]>;
const FIX: Record<Exclude<Failure["fix"], "retry">, { label: string; href: (f: Failure) => string }> = {
  signin: { label: "Sign in again", href: () => "#/settings/model" },
  credit: { label: "Add credit", href: () => "#/settings/model" },
  limit: { label: "Raise the limit", href: () => "#/settings/spend" },
  connection: { label: "Open the connection", href: (f) => `#/connections?connect=${encodeURIComponent(f.connection ?? "")}` },
};

/** A stopped run: the cause in plain words, one action for it, and the raw reason one click away. */
export function FailedRun({ name, failure, why, retry }: { name: string; failure: Failure | null | undefined; why?: string | null; retry: () => void }) {
  const fix = failure && failure.fix !== "retry" ? FIX[failure.fix] : null;
  return (
    <div className="chat-failed" role="alert">
      <p><b>{name} stopped: {failure?.says ?? "something went wrong"}.</b></p>
      <div className="chat-failed-acts">
        {fix && failure ? (
          <>
            <LinkButton size="sm" variant="primary" href={fix.href(failure)}>{fix.label}</LinkButton>
            <Button size="sm" variant="quiet" onClick={retry}>Try again</Button>
          </>
        ) : <Button size="sm" variant="primary" onClick={retry}>Try again</Button>}
      </div>
      {why && <details><summary>Technical details</summary><pre className="home-pre">{why}</pre></details>}
    </div>
  );
}

/** Copies the reply's Markdown. */
export function CopyReply({ text }: { text: string }) {
  const [state, setState] = useState("Copy");
  const copy = () => {
    const done = (word: string) => (setState(word), setTimeout(() => setState("Copy"), 2000));
    // The clipboard is missing outside a secure page.
    void (navigator.clipboard ? navigator.clipboard.writeText(text).then(() => done("Copied"), () => done("Couldn't copy")) : done("Couldn't copy"));
  };
  return <button type="button" className="link-btn small" onClick={copy} aria-live="polite">{state}</button>;
}

const IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const sized = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const kindOf = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? "file").toUpperCase();

/** The files of one reply: images shown, everything else a chip that downloads. */
export function ReplyFiles({ task, files }: { task: string; files: Thread["files"] }) {
  if (!files.length) return null;
  return (
    <div className="reply-files">
      {files.map((f) => {
        const href = `/api/tasks/${encodeURIComponent(task)}/attachments/${encodeURIComponent(f.id)}`;
        return IMAGE.has(f.type) ? (
          <figure key={f.id} className="reply-image">
            <a href={href} target="_blank" rel="noopener noreferrer"><img src={href} alt={f.name} loading="lazy" /></a>
            <figcaption>{f.name}</figcaption>
          </figure>
        ) : (
          <a key={f.id} className="reply-file" href={href} target="_blank" rel="noopener noreferrer">
            <b>{f.name}</b>
            <span>{kindOf(f.name)} · {sized(f.size)} · Open</span>
          </a>
        );
      })}
    </div>
  );
}
