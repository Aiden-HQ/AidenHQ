-- A chat source asks whether a thread holds an ask still waiting for its reply (`sources.open_ask_thread`) for every reply it
-- would otherwise drop: only the open ones are indexed, so the lookup does not grow with the workspace's ask history.
create index asks_open_conversation on core.asks (workspace_id, conversation text_pattern_ops) where reply_state in ('open', 'reserved');
