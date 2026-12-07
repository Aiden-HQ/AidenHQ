-- A fingerprint of each head's own change, so a push that only merges the base carries the reviews instead of buying them again,
-- and the `carried` run kind that records them.
alter table prs add column patch_head text, add column patch_id text;
alter table runs drop constraint runs_kind_check;
alter table runs add constraint runs_kind_check check (kind in ('auto', 'command', 'oneoff', 'carried'));
