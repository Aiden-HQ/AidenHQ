# Set up your own AidenHQ

The easy way is one paste. Your own AI coding agent does the install and shows its progress; you open one link.

## 1. Paste the prompt

Paste this into your AI coding agent (Claude Code, Codex or similar):

```text
Set up AidenHQ on my server by following https://aidenhq.ai/prompt.md
```

It asks where to install (a server you can SSH into, or your Mac) and your email, then installs everything and tells
you how far along it is. Nothing else is needed from you. On a Mac, keep it awake and on power so your agents keep
working.

## 2. Open the link

When the install reaches 100% your agent prints one setup link (one use, valid 24 hours). Open it and:

1. create your account (email, name, password),
2. set up an authenticator app and enter its 6 digits.

That's all the setup page asks. No key and no recovery key page.

Lost the link, or it expired? On the computer you installed on (your server, or your Mac's Terminal), run:

```sh
curl -fsSL https://get.aidenhq.ai | sh -s -- --link
```

## 3. Talk to Aiden

Finishing opens your chat with Aiden. Pick one of its starters or type your own.
The installer says which device can open the setup link: any computer or phone for a public address, one on your tailnet
for Tailscale, the computer running the SSH tunnel (kept open), or the Mac itself for a Mac install.

Before its first reply Aiden needs a model: **Connect a model** in the chat (or on Home) takes you to Settings, where you
sign in with a ChatGPT or Claude plan or paste an OpenRouter key, then brings you back to your message.

Home's **Get started** card holds what else you can set up when you like: your first teammate on your own data, and where
your team reaches you (Telegram, Slack or only the board).

Day-to-day use: [docs/USAGE.md](docs/USAGE.md). Backups and restores: [docs/operations/restore.md](docs/operations/restore.md).
