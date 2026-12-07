-- An agent's answer on its chat goes back to the channel the owner asked on, as a `reply` notice (sent at once).
alter table core.notices drop constraint notices_kind_check, add constraint notices_kind_check check (kind in ('decision', 'done', 'info', 'alert', 'report', 'reply'));
