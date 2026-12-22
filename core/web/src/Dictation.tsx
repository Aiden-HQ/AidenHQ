// The chat box's microphone: press to start, press to stop, and the words land in the box. Nothing is sent by itself, and a
// recording that failed to transcribe is kept so it can be tried again without speaking.
import { useEffect, useRef, useState } from "react";
import { useQuery } from "./cache";
import type * as C from "../../src/board/contract";
import { speechApi, type SpeechState } from "./kernel-speech";
import { speechQuery } from "./queries";
import { SpeechNeeds } from "./SpeechNeeds";
import { stopReading } from "./read-aloud-player";
import { errText } from "./util";

const MAX_SECONDS: typeof C.AUDIO_MAX_SECONDS = 300;
const TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

type Clip = { audio: Blob; /** Where it was recorded to go. */ engine: SpeechState["engine"] };
type State =
  | { at: "idle" }
  | { at: "asking" }
  | { at: "recording"; seconds: number }
  | { at: "writing" }
  | { at: "problem"; why: string; clip?: Clip }
  | { at: "needs" }
  | { at: "chose-server" };

async function base64(clip: Blob): Promise<string> {
  const bytes = new Uint8Array(await clip.arrayBuffer());
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

function refusedWhy(e: unknown): string {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone is blocked. Allow it for this site in your browser's settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found. Connect one and try again.";
  return "The microphone couldn't start. Close other apps that use it and try again.";
}

export function Dictation({ disabled, onText }: { disabled: boolean; onText: (words: string) => void }) {
  const speech = useQuery(speechQuery);
  const [state, setState] = useState<State>({ at: "idle" });
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // Each start, cancel and leave is a new turn: what an older one hears later is dropped.
  const turn = useRef(0);

  function release() {
    clearInterval(timer.current);
    const r = recorder.current;
    recorder.current = null;
    r?.stream.getTracks().forEach((t) => t.stop());
  }
  function cancel() {
    turn.current++;
    release();
    setState({ at: "idle" });
  }
  useEffect(
    () => () => {
      turn.current++;
      release();
    },
    [],
  );

  async function write(clip: Clip) {
    const mine = ++turn.current;
    setState({ at: "writing" });
    try {
      const audio = await base64(clip.audio);
      // Cancelled while encoding: nothing is uploaded.
      if (mine !== turn.current) return;
      const { text } = await speechApi.transcribe(audio, clip.audio.type, clip.engine);
      if (mine !== turn.current) return;
      if (!text) return setState({ at: "problem", why: "Nothing was heard. Speak closer to the microphone and try again." });
      onText(text);
      setState({ at: "idle" });
    } catch (e) {
      if (mine === turn.current) setState({ at: "problem", why: errText(e), clip });
    }
  }

  async function start() {
    const engine = speech.data?.engine;
    if (!engine) return void speech.reload(), setState({ at: "problem", why: "Speech couldn't be checked. Try again in a moment." });
    if (speech.data?.needs) return setState({ at: "needs" });
    if (!window.isSecureContext) return setState({ at: "problem", why: "The microphone only works on a secure address. Open the board at its https:// address, or on localhost." });
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return setState({ at: "problem", why: "This browser can't record audio." });
    stopReading();
    const mine = ++turn.current;
    setState({ at: "asking" });
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (mine !== turn.current) return stream.getTracks().forEach((t) => t.stop());
      const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
      const r = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
      const heard: Blob[] = [];
      r.ondataavailable = (e) => void (e.data.size && heard.push(e.data));
      r.onstop = () => {
        // A cancelled recording's turn has passed.
        if (mine !== turn.current) return;
        release();
        const clip = new Blob(heard, { type: r.mimeType || heard[0]?.type || "audio/webm" });
        if (!clip.size) return setState({ at: "problem", why: "Nothing was recorded. Try again." });
        void write({ audio: clip, engine });
      };
      recorder.current = r;
      r.start(1000);
      const startedAt = Date.now();
      setState({ at: "recording", seconds: 0 });
      timer.current = setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        setState({ at: "recording", seconds: Math.min(seconds, MAX_SECONDS) });
        // The longest a dictation runs: it stops by itself and is written out.
        if (seconds >= MAX_SECONDS) stop();
      }, 250);
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      if (mine === turn.current) setState({ at: "problem", why: refusedWhy(e) });
    }
  }
  function stop() {
    clearInterval(timer.current);
    if (recorder.current?.state === "recording") recorder.current.stop();
  }

  const recording = state.at === "recording";
  const busy = state.at === "writing" || state.at === "asking";
  return (
    <>
      <button type="button" className={`icon-btn mic-btn${recording ? " on" : ""}`} title={recording ? "Stop and write it out" : "Dictate"} aria-label={recording ? "Stop recording" : "Dictate"} aria-pressed={recording} disabled={!recording && (disabled || busy || (!speech.data && !speech.error))} onClick={() => (recording ? stop() : void start())}>
        {recording ? <StopIcon /> : <MicIcon />}
      </button>
      {state.at !== "idle" && (
        <div className={`dictation${state.at === "problem" ? " problem" : ""}`} role="status">
          {recording && (
            <>
              <span className="rec-dot" aria-hidden />
              <span>
                Recording <span className="rec-clock" aria-hidden>{clock(state.seconds)}</span>
              </span>
              <span className="muted small">stops at {clock(MAX_SECONDS)}</span>
            </>
          )}
          {state.at === "asking" && <span>Allow the microphone to start.</span>}
          {state.at === "writing" && <span>Writing it out…</span>}
          {state.at === "problem" && <span>{state.why}</span>}
          {state.at === "needs" && speech.data?.needs && (
            <span>
              <SpeechNeeds needs={speech.data.needs} offerServer chosen={() => (void speech.reload(), setState({ at: "chose-server" }))} />
            </span>
          )}
          {state.at === "chose-server" && <span>Speech now runs on this server. The first time, it takes a few minutes to download and start.</span>}
          <span className="dictation-actions">
            {state.at === "problem" && state.clip && (
              <button type="button" className="btn sm" disabled={disabled} onClick={() => void write(state.clip!)}>
                Try again
              </button>
            )}
            <button type="button" className="btn quiet sm" onClick={cancel}>
              {recording || busy ? "Cancel" : "Dismiss"}
            </button>
          </span>
        </div>
      )}
    </>
  );
}

const MicIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
    <rect x="5.8" y="1.8" width="4.4" height="8" rx="2.2" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.2" />
  </svg>
);
const StopIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
    <rect x="2.5" y="2.5" width="9" height="9" rx="2" fill="currentColor" />
  </svg>
);
