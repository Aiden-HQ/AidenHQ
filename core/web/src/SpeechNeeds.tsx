// What speech is missing, said where the owner tried to use it, with the way out of each.
import { useState } from "react";
import { speechApi, type SpeechState } from "./kernel-speech";
import { errText } from "./util";

export function SpeechNeeds({ needs, offerServer, chosen }: { needs: NonNullable<SpeechState["needs"]>; /** Dictation can run on this server instead; reading aloud can't. */ offerServer?: boolean; chosen?: () => void }) {
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  if (needs === "addon")
    return (
      <>
        Speech is set to On this server, which needs the Voice notes add-on. <a href="#/agents/modules/voice">Turn it on</a>
      </>
    );
  return (
    <>
      Speech needs an OpenRouter key. <a href="#/settings/model">Add a key</a>
      {offerServer && (
        <>
          {" or "}
          <button
            type="button"
            className="link-btn"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              speechApi.useServer().then(chosen, (e: unknown) => setProblem(errText(e))).finally(() => setBusy(false));
            }}
          >
            use this server
          </button>
        </>
      )}
      {problem && <> {problem}</>}
    </>
  );
}
