import { useRef, useState } from "react";
import { readClientFile } from "./client-file";
import { Banner, Button } from "./ui";

/** Drop, paste or choose the downloaded client file; `save` stores its two values and throws with why it could not. */
export function ClientFileDrop({ redirect, save }: { redirect: string | undefined; save: (id: string, secret: string) => Promise<void> }) {
  const [wrong, setWrong] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const take = async (text: string) => {
    // One file at a time: two saves would leave one client's ID beside another's secret.
    if (busy) return;
    const read = readClientFile(text, redirect);
    if ("wrong" in read) return setWrong(read.wrong);
    setWrong("");
    setBusy(true);
    try {
      await save(read.id, read.secret);
    } catch (e) {
      setWrong(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const file = (f: File | undefined) => void (f && f.text().then(take));
  return (
    <>
      <div
        className="setup-drop"
        tabIndex={0}
        role="group"
        aria-label="Downloaded client file"
        aria-busy={busy}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => (e.preventDefault(), file(e.dataTransfer.files[0]))}
        onPaste={(e) => {
          e.preventDefault();
          if (e.clipboardData.files[0]) file(e.clipboardData.files[0]);
          else void take(e.clipboardData.getData("text"));
        }}
      >
        <p><strong>Drop the downloaded file here</strong> or paste its contents</p>
        <Button size="sm" disabled={busy} onClick={() => input.current?.click()}>{busy ? "Saving…" : "Choose file"}</Button>
        <input ref={input} type="file" accept=".json,application/json" hidden onChange={(e) => (file(e.target.files?.[0]), (e.target.value = ""))} />
      </div>
      {wrong && <Banner tone="danger">{wrong}</Banner>}
    </>
  );
}
