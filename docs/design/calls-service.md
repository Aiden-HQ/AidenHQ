# The Meet service

What sits in a Google Meet call for the agent: it joins with the agent's own Google account, reads the captions, the chat and who is
there, writes in the chat, speaks, and leaves. Module `core/modules/calls` (official), service `meet`; paths are relative to the module.
It knows Meet and sound. The module knows calendars, agents and people, and asks everything through `src/contract.ts`. The service
calls neither the kernel nor a model.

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
A sign-in nobody finishes closes after 15 minutes.

## In a call

1. It opens the link, turns the microphone on (so speech needs no click) and the camera off, and presses Join. It never joins as a guest: Meet asking for a
   name means the account is signed out.
2. It posts the notice, and leaves if that does not show. Captions are turned on, and chat and people read, only after. A message
   written before the notice is never passed on.
3. It follows the call by reading the page four times a second. A caption is revised until 1.5 s pass with no change; what the same person
   says next is a new line. The agent's own captions and messages are left out.
4. "<name>, leave" in the chat, from anyone, is obeyed here. So is being alone for five minutes.

Every step looks for its effect: a message counts as sent only once it shows, and one sent that never shows is `unknown` and not sent again.
After a restart the seat is empty and events number from 1 under a new `boot`; it never rejoins by itself.

**Who is there** decides what the agent may say. `people` is `{people, complete}`: everybody whose tile Meet draws, and whether they are as many
as the number on its people button. In a large call Meet draws only some, so `complete` is false and somebody missing from the list may
still be there. `people` is `null` when nothing can be read (the page hangs, or shows no tiles). Meet's own list of people is not
used: it takes the place of the chat panel, which must stay open for messages to be read.
A `ref` is Meet's id for one device, the same for as long as it stays in the call, also when its tile goes and comes back. A caption or message carries one only when the page ties it to that device (the id itself, or a
picture only that person's tile shows), never because the names match.

**Sound.** What the call plays is measured for loudness and dropped: nothing is recorded. Speech waits for 0.6 s of quiet and stops when somebody
talks (about 100 ms of sound above -45 dB, so steady loud noise counts as talking too). When the host mutes the agent it stays muted.

## When Meet changes

All code that knows Meet's page is in `service/src/meet/`. It looks for stable attributes first, then structure, then the icon's name, which is the same
in every language, and English words last. A page it does not recognise ends the call as `page_changed`.
`core/test/sandbox/calls-meet.test.ts` runs the image against a pretend Meet, so it proves the service and not Meet's page of today.
