# Slack

- In someone else's thread, an ask is for whoever started it or is mentioned: "I need your call" there is theirs, not necessarily the owner's.
- A message mentioning another bot or agent and not the owner (`data.other_bot`) is that bot's ask.
- An item with `data.team` is from another workspace: its channel is `<team>:<channel>`, and Slack reads take `workspace: <team>`.
