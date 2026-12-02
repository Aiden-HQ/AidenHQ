# channel-telegram

## What it does

Your Telegram: chat with Aiden (typed, photos and files up to 10 MB, and voice notes with the `voice` module), decide approval cards with single-use
tokens, and receive owner-channel's notify messages. When 2 or more cards wait, it offers Approve all / Reject all. That
is all or nothing: if any card was decided, expired or re-filed since the list was shown, nothing is decided and each such
card is named. Each card stays its own record. After your message is delivered it shows "typing…" in your chat for as long
as that task's run is live (`src/typing.ts`: a chat action every 4 s, the task's state read every 5 s; it ends with the run, on
`/stop`, or after 2 h).

## Connect

Board, Settings, "Aiden on your phone" (`#/setup/channel-telegram`): about 2 minutes, needs the Telegram app. Make a bot
with BotFather, paste its token (`telegram_notify_bot_token`), then tap the pairing link in Telegram. The board mints the
link through the kernel (`/v1/signin/channel-telegram/pair`, which sends the pair token to `POST /pair` on the module's listener). A `GET /pair` only says whether a chat is paired; inside the container, which has
no `curl`, check the service with `docker compose exec telegram node -e "fetch('http://127.0.0.1:8089/healthz').then(r=>r.text()).then(console.log)"`.
Every card it is sent can be decided here.

## What agents get

No tools: owner messages go through owner-channel's `notify`, and the connection `telegram` lists none.

## New installs

In the default bundle, but Telegram itself is optional. Until paired, the board and Slack are the
channels: a private text message to the bot is answered once (at most every 10 minutes per chat, no more than four
notices out at a time, and six a minute for the whole bot) with how to pair it, and nothing from it reaches your
agents.
