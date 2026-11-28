# channel-push

## What it does

Notifications on your phone and computer (Web Push): Aiden's questions, results and alerts, and approval cards with
**Approve** and **Reject** on the notification itself. It is a transport of owner-channel's router, like Telegram.

## Connect

Board, Settings, **Phone app** (also the setup flow of the same name, done once a device is enrolled): press **Turn on notifications** on each device. On an iPhone, add the board to the Home Screen
first (iOS only allows push for an installed app). Until a device is enrolled the module reports itself off and the router
uses its next channel.

## How a card is decided

A routed approval card arrives with its id. The module fetches that card's approve and reject tokens (bound to this channel
and the card's digest) and keeps them from the first issue, so a resend reuses them. A tap sends the token to the board, which
calls `/decide`; the kernel stamps the decision `via: push`. `push_decide` (`all`, `standard`, `none`) limits what the buttons
may decide. A card whose text does not fit the 3,993-byte push payload is sent link-only (no buttons, never truncated).

## Details

- Silent (no sound): done, fyi and digest. Decisions and alerts are high urgency. TTL 24 hours.
- Each push sets the app icon's plain badge (no count); Home clears it. The approval push carries the same text as Telegram's card (sentence, changes, reads, cost).
- A push service answering 404 or 410 deletes that device.
- VAPID keys are made on first start in the data dir (`vapid.json`); delete the file and every device must enrol again.
