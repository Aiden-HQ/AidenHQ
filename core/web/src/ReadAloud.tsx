// Listen on an agent's finished reply: plays its words, one reply at a time, and stops them.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useQuery } from "./cache";
import { speechQuery } from "./queries";
import { readAloud, reading, stopReading } from "./read-aloud-player";
import { speakable } from "./speakable";
import { SpeechNeeds } from "./SpeechNeeds";
import { errText } from "./util";

export function ReadAloud({ id, text }: { id: string; text: string }) {
  const speech = useQuery(speechQuery).data;
  const now = useSyncExternalStore(reading.subscribe, reading.get);
  const [problem, setProblem] = useState("");
  const [needs, setNeeds] = useState(false);
  // Leaving the reply's chat stops it.
  useEffect(() => () => stopReading(id), [id]);
  if (!speech?.reads) return null;
  const mine = now?.id === id ? now : null;
  const press = () => {
    setProblem("");
    if (mine) return stopReading(id);
    if (speech.needs) return setNeeds(!needs);
    const words = speakable(text);
    if (!words) return setProblem("There are no words to read in this reply.");
    readAloud(id, words).catch((e: unknown) => setProblem(errText(e)));
  };
  return (
    <>
      <button type="button" className={`link-btn small${mine ? " reading" : ""}`} onClick={press} title={mine ? "Stop reading" : "Read this reply aloud"}>
        {mine ? (mine.playing ? "Stop" : "Stop (loading…)") : "Listen"}
      </button>
      {(problem || (needs && speech.needs)) && (
        <span className="muted small" role="status">
          {problem || <SpeechNeeds needs={speech.needs!} />}
        </span>
      )}
    </>
  );
}
