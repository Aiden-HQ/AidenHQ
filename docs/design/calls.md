# Aiden in calls (module `calls`, Preview)

The assistant joins the owner's Google Meet calls as a guest with its own Google account, answers when it is spoken to and takes the notes. Off by default;
requires `google` and `meetings`. Code: `core/modules/calls/`; the Board page: `core/web/src/modules/calls/`.

The meeting service (`services.meet`, built from `core/modules/calls/service/`) knows Meet and sound. The module knows calendars,
agents and people. Everything the service says about a call is web page text, so it is untrusted.

## Which calls

Each minute the work pass reads the next seven days as the internal agent `calls-reader`. Aiden goes where the owner said
(`wanted`, per event or whole series), and otherwise where it is a guest of an event the owner organised. A guest of somebody
else's event is asked about once per series. Owed calls (`calls`, one row per occurrence) are read again just before joining.
One call at a time; a start more than five minutes old is missed, never joined late; a finished row is never owed again.

Adding Aiden to an event and the "Try a call" event are the calendar's two gated writes (`calendar_set_guest`,
`calendar_create_call` in `google`): their arguments can only name one guest, and they email nobody, so a module makes them
with no review. An agent calling them itself is reviewed. Where the owner may not add guests, Aiden joins by the link.

## In the call

The `calls` source holds a long poll on the service's events: final caption and chat lines are kept in `lines` (30 days,
never audio), with the service's line or message id and the speaker's `ref`; `calls.people` is who is there now, null when
unknown. "<name>, pause notes" and "resume notes" take effect in the order things were said, in the same
transaction as the lines and the listener's place in the events. Nothing said in between is kept: no line, no question for the owner, and no
look-up, which would put it in a task. Of what the assistant says, only sentences that finished playing are kept.

**Breaking off.** When the connection, the browser or the service fails in mid-call, the work pass asks the service back in, up to three times a
call, in the same row and transcript, with nothing new said. Never after "<name>, leave", a removal, or Remove or Leave on the page.
A sign-out found on the way back ends it. Two refusals in a row pause joining until the owner resumes. Each problem is one message with
what a person can do about it: for a refusal or a check, ask the host, or open the assistant's screen on the Calls page and do the check;
the assistant never answers one itself. For a page the service has no step for, one tool-free `model.answer` picks one of the buttons it
listed (`src/unstick.ts`).

## Answering

`src/listen.ts` hands each finished line, who is still talking, the people list and a tick twice a second to `answering()` (`src/answer/`), plain
state with no clock and no I/O. `src/live.ts` holds it for the current call, in the memory of the worker that listens: a restart forgets
what was being answered and shares nothing.

- **Spoken to:** code decides whether a line calls the name, by its sound, since transcripts mishear it; the line is kept with the name as it is. "Hey AI" and "AI, what's …?" work
  too, unless somebody in the call has AI in their name. A plain question right after an ordinary word that is
  close to the name ("either" for "Aiden") goes to the model too, told that it may be for someone else.
- **Without its name:** with one other person in the call, by Meet's own count, everything they say may be for it; the model lets thinking
  aloud go. With more people, only a question within 15 seconds of its answer, from the person it answered and with nobody else speaking in
  between, goes to the model, told to leave alone whatever could be meant for somebody else.
- **A short pause** doesn't end a question: what the same person says in the next 4 seconds, before anything was said back, is added to it.
- **Its name alone** gets "Yes?", and that person's next line within 15 seconds is what they want. The few things it says in every call are
  made into speech as the call begins, so they are heard at once.
- **The owner there or not** is checked for each question. Only their own "Yes, that's me" tap in their own chat proves which participant
  they are. Their Google account picture is kept with it (`control.owner_photo`), so in later calls that picture under their name is enough; "No" settles that this one is somebody else. It says in the call that it waits for the tap. While they are away the model gets neither memory nor a look-up, and what needs them is noted. A large call may not
  draw their tile, which counts as away.
- **The model call** is one `model.answer`; the memory of the lead agent is lent only while the owner is there.
- **Look-ups** are a task that can only read (`create_task` with `reads`): for the Researcher, or for the lead when it is about the server,
  the agents or their tasks. The assistant says at once that it is looking, and again every 15 s while everybody waits in silence. Others are
  answered meanwhile.
- **Sensitive answers** the owner asked for are given at once. When somebody else asks, the owner decides: in their own chat, which shows the
  exact words (`owner.question`: Share in call, Don't share, two minutes), or by saying yes or no in the call: with the assistant's name, or without it
  within 20 seconds of being asked and before anybody else speaks. Only the participant known to be the owner is heeded.
- **Typed is answered typed, aloud is answered aloud,** a sentence at a time, each one's speech made while the last is heard; somebody
  talking stops it. The service plays it at `calls_speed` (1.25 by default) at the same pitch, whatever the voice. Links and long answers go to the chat. Where the chat takes nothing, all is spoken, and links and long answers go to the
  owner's own chat; the chat is tried again once somebody else comes in. With neither chat nor voice it leaves.
- **The write path:** everything said or typed is a recorded write (`calls_say`, which only the module's own work pass calls). That adds
  about 50 ms.
- **The owner's own chat is a private line:** the lead agent reads the call so far (`calls_heard`) and has something said there
  (`calls_tell`) only on the owner's own message (`owner.words`). In a chat where the call has been read (`calls.read_in`), whose words
  could steer what is said, the owner sees the exact words first and taps Share in call.
- **When it can't hear** (the service reports no captions and no words of its own for 20 seconds) it says so in the call, or tells the owner once where it can't.

Questions to the owner are rows in `cards`, asked under the row's own key. Those still open close when the call ends.

## After the call

A call with lines becomes `calls.ended`; `meetings` (if on) keeps it as a source matched to the calendar event by id, so
notes and tasks are filed once, and Google's own transcript lands on the same meeting. When the meeting is published,
`meetings.call_noted` gives this module the recap (only from what was said) for the Calls page. The owner gets a message only when questions asked in the call
were left for them, as it ends, with those questions and nothing else.

Limits: only the calendar of the default Google account is read (the listing tool is not swept across accounts). A guest
change that fails is said once and Aiden joins by the link instead.
