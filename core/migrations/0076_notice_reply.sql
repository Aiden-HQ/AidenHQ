-- An agent's answer on its chat goes back to the channel the owner asked on, as a `reply` notice (sent at once).
alter table core.notices drop constraint notices_kind_check, add constraint notices_kind_check check (kind in ('decision', 'done', 'info', 'alert', 'report', 'reply'));
-- The channel module a reply answers: it stays first in every round of tries, whatever the owner wrote on since.
alter table core.notices add column prefer text;
