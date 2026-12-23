# Aiden in calls (module `calls`, Preview)

The assistant joins the owner's Google Meet calls as a guest with its own Google account and takes the notes. Off by default;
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
unknown. "<name>, pause notes" and "resume notes" stop and restart what is kept. `listen(ctx, hear)` passes every finished
line, who is still talking and the people list to whoever answers in the call.

A new `boot` id means the service restarted: a call it no longer names ends as broken, with the transcript so far kept. Two
refusals in a row pause joining until the owner resumes. Each problem is one message.

## After the call

A call with lines becomes `calls.ended`; `meetings` (if on) keeps it as a source matched to the calendar event by id, so
notes and tasks are filed once, and Google's own transcript lands on the same meeting. When the meeting is published,
`meetings.call_noted` gives this module the recap (only from what was said) and the owner's one message.

Limits: only the calendar of the default Google account is read (the listing tool is not swept across accounts). A guest
change that fails is said once and Aiden joins by the link instead.
