# The Meet service

What sits in a Google Meet call for the agent: it joins with the agent's own Google account, hears what is said, reads the captions, the
chat and who is there, writes in the chat, speaks, and leaves. Module `core/modules/calls` (official), service `meet`; paths are relative to the module.
It knows Meet and sound. The module knows calendars, agents and people, and asks everything through `src/contract.ts`. The service
calls neither the kernel nor a model over the network: the speech model runs inside it.

## What it runs

- The live browser's image (`docs/design/browser.md`) with a second start command, so the browser's start and stop, its live screen and
  its credential check are one code (`core/modules/browser/service/src`). The profile, volume, network, credential and limits are its
  own (`core/release-pins.json`, `calls`): agents that use the live browser never reach this account.
- The service answers all the time. Chromium and the sound server (PulseAudio) run only during a sign-in or a call.
- `service/nl.c` is loaded into Chromium here and nowhere else. gVisor refuses one kind of network notice Chromium asks for, and without a
  list of networks no call connects.
- Nothing disguises the browser: no changed user agent, no flag that hides automation, no imitated hand, no answer to a bot check. A
  refusal or a check ends the attempt and is reported.

## Signing in

A person signs the account in by hand on the live screen; only then do keys and clicks pass. No debugger port is open. The
service watches a copy of the profile's cookie file, and once Google has written a session there it closes the browser itself (Chromium
writes within 30 s); `POST /signin/done` closes it at once. The quit is SIGINT: on SIGTERM Chromium drops its newest cookies.
After that it opens Google's account page once to read the account's address, and leaves the address out when the page does not name exactly one.
A sign-in nobody finishes closes after 15 minutes. With a call's `url`, `POST /signin` opens that call instead, for a person to do a
check Google asks for; only `/signin/done` closes that one.

## In a call

1. It opens the link, turns the microphone on (so speech needs no click) and the camera off, and presses Join, then Join again where Meet asks a second
   time because the call is recorded or written down. It never joins as a guest: Meet asking for a name, or "Verify it's you", means
   the account is signed out.
2. It types the notice in the chat, and never says it aloud. Where the chat takes nothing (the host turned it off, or Meet delivers
   nothing from an account outside the host's organisation), it joins without one. Then captions are turned on, and chat and people read.
   A message written before is never passed on.
3. It follows the call by reading the page four times a second. A caption is revised until 1.5 s pass with no change; what the same person
   says next is a new line. A chat message waits up to 3 s for words that had not settled when it came, so events are
   in the order things happened. The agent's own captions and messages are left out.
4. Captions that have been off for 20 seconds, while no words are written here either, are reported once (`deaf`) each time.
5. "<name>, leave" in the chat, from anyone, is obeyed here. It also leaves a minute after everybody else has, or after five minutes in a call nobody came to.

Every step looks for its effect: a message counts as sent only once it shows, and one sent that never shows is `unknown` and not sent again.
After a restart the seat is empty and events number from 1 under a new `boot`; it never rejoins by itself. A call whose connection or
page is gone for ten seconds ends as `lost`; the module may ask it back in with `again`, and then nothing is typed on the way in.

**A page it does not know** on the way in, once it has stood for five seconds, is reported as `stuck` with its words and buttons, five
times a call at most. `POST /press` presses one of those buttons, and only while the page is still none of the known ones: never on a
refusal, a check, a sign-in or anything outside Meet. Each press is logged with the buttons it chose from, so the step can be added here.

**Who is there** decides what the agent may say. `people` is everybody whose tile Meet draws. In a large call it draws only some, so
somebody missing from the list may still be there. It is `null` when nothing can be read: the page hangs, or the agent's own tile is not
known. Meet marks that tile with nothing but the account's name, which the page before joining shows under "Camera is off". Google's
account page, read after a sign-in, gives it where that page does not. Meet's own list of people is not used: it takes the place of the chat panel, which must stay open for messages to be read.
A `ref` is Meet's id for one device, the same for as long as it stays in the call, also when its tile goes and comes back. A caption or message carries one only when the page ties it to that device (the id itself, or a
picture only that person's tile shows), never because the names match. The list also carries each account's own picture address, and `pair`:
one other person is drawn and Meet's count says two.

**Hearing** (`service/src/hear/`). Meet's live captions lose words: in the first real call most sentences to the agent came through as its
name alone. So the service also writes down what the call plays, in its own container: no sound is stored or sent anywhere. Two sources make
one line for each thing said (`together.ts`):

- **Our words** come about a second after a stretch of speech ends (half a second of quiet, then the model). `words.ts` is a program of its
  own that lives as long as the call and gets sound only once the agent is in the call. The model is told to expect the agent's name.
- **The captions** say who is speaking: the person whose caption changed meanwhile, by its words when there are several. Where none shows
  it, each stretch is "Someone", a new person each time, so nobody's words go on with another's. The name counts when
  either source caught it. A caption we did not hear ourselves is kept as a line of its own; one that repeats our words is dropped.
- **Captions alone** carry the call while the model is not there yet (670 MB, fetched once in the background into the service's volume, each file pinned and
  checked), and for as long as its words come more than 4 s late. Speech already too late is let go, so it catches up by itself; a model that
  ended is started again. The service has no processor limit. A minute of talk without a pause costs about 40 s
  of one processor, the same in the first minute as in the thirtieth, and memory stays at 1.4 GB.

**Speaking** waits up to 20 s for a gap: 0.6 s in which the model hears no speech, whatever other noise there is. About a second of speech
stops it, so a "yeah", a cough or typing doesn't. Words of which no sentence was heard whole are started over twice, then typed. Before the
model is there, loudness alone decides.

The model is NVIDIA's Parakeet TDT 0.6B v3 (25 European languages) through sherpa-onnx, with Silero VAD 6.3 finding the speech. Measured on
23 December 2026 on two processor threads, with 96 short requests in 8 voices over noise and 88 real clips of accented video calls and meetings:

| Model | Typical wait | Wrong words, real clips | Requests to the agent noticed, of 72 |
| --- | --- | --- | --- |
| Parakeet v3, told the name | 0.6 s | 17.7% | 69 |
| Parakeet v3 | 0.5 s | 16.3% | 64 |
| Cohere Transcribe 2.0 nano | 0.4 s | 15.9% | 63 |
| Parakeet Unified (English) | 0.5 s | 19.0% | 58 |
| Parakeet Ultra | 0.6 s | 19.6% | 48 |
| Nemotron Speech Streaming (English) | 0.7 s | 22.0% | 51 |
| Nemotron 3.5 Streaming | 0.5 s | 25.8% | 26 |

Rumble 2 Flash (1.1 s), Qwen3-ASR 0.6B (1.5 s), Moonshine Base and Parakeet Redux did worse in a first round. Cohere's is worth another look
once a released sherpa-onnx runs it (2.0.4 does not) and it can be told a name.

Telegram's TinyASR (its English model, told the name) was measured beside Parakeet on 30 December 2026, with a rebuilt set of the same
kind. On two processor threads of a busy server its typical wait is 0.07 s against 0.76 s, in 0.15 GB of memory against 1.1 GB. It has
28.7% wrong words on real clips against 16.4%, mostly words left out, and 67 of 72 requests noticed against 69. More threads
do not make Parakeet faster there. TinyASR also knows languages Parakeet does not, such as Hindi and Arabic; those are not measured here.

**Sound.** What the call plays is also measured for loudness. Speech waits for 0.6 s of quiet and stops when somebody
talks (about 100 ms of sound above -45 dB, so steady loud noise counts as talking too). When the host mutes the agent it stays muted.

## When Meet changes

All code that knows Meet's page is in `service/src/meet/`. It looks for stable attributes first, then structure, then the icon's name, which is the same
in every language, and English words last. A page it does not recognise ends the call as `page_changed`.
`core/test/sandbox/calls-meet.test.ts` runs the image against a pretend Meet, so it proves the service and not Meet's page of today.
