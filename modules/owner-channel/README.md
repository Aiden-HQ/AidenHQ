# owner-channel

## What it does

The one way a message reaches you: agents' `notify`, and everything the kernel, board and runner have for you. Each
lands once on its chat on the board and on the first channel that delivers it. Duplicates drop, routine messages wait for
the board or the digest, and a message waits while every channel is down. Each approval card newly waiting for you is
one of these messages (a `decision` carrying the card), so it reaches one channel; that channel fetches the card's
decision tokens (`GET /v1/channel/cards?card=<id>`) and shows its buttons.

## Connect

Nothing to set up. Slack, Telegram, the phone app (`channel-push`) and WhatsApp are its channels, each with its own setup.

## What agents get

The `owner_channel` connection: write `notify`, and the named read tool `notify_recent`, a ledger of what the owner was
already told (delivered, 14 days, plus the lines waiting in the next digest; granted by name, today to the chief of staff and the Fleet
Steward) so news reaches them once, not once per task. Settings:

- `notify_transports` (default `slack`, `channel-telegram`, `channel-push`, `whatsapp`): channels tried in order. A silent
  channel (`providers.channel.silent`, e.g. WhatsApp, which never rings you for your own account's messages) goes last for
  decisions, cards and alerts, even when you last wrote from it.
- `notify_fyi` (`send` or `mute`): FYI messages; decisions, results and alerts are never muted.

Routine messages go out as one digest a day at 9:00 owner-local: a crew agent's done/fyi, and every kernel, board or runner
notice that is a done, fyi or digest (routine, detector, backlog and release notices). A decision or alert always goes out at
once, and so does the chief of staff's own message. An unchanged connection need is not listed again until its state changes or
a day passes.

The push test (onboarding's "Send a test") bypasses this routing on purpose: the board asks the kernel
(`POST /v1/notify/test`) to send one fixed decision card, with two buttons that do nothing, to exactly the channel picked,
and shows that channel's own answer ("not set up yet", "the transport answered 502").

## New installs

In the default bundle. With no channel connected, messages show on the board. Attention control starts in `observe`: it logs
what it would block and lets everything through.
