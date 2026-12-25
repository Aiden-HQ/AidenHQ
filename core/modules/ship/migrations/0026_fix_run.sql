-- A fix's kinds as data, and its run as one state: `kinds` was parsed back out of the marker with regexes, and `run` replaces
-- the `working`, `ran`, `capped` and `ended` booleans, which had to agree. The booleans stay unread until a later release drops
-- them. A legacy import's marker names one kind, a Dependabot marker none.
alter table fixes add column kinds text[] not null default '{}';
alter table fixes add column run text not null default 'queued' check (run in ('queued', 'working', 'idle', 'capped', 'ended'));
update fixes set
  kinds = coalesce(string_to_array((regexp_match(marker, ':g\d+:((?:\w+\+)*\w+)(?::r\d+)?$'))[1], '+'), '{}'),
  run = case when ended then 'ended' when capped then 'capped' when working then 'working' when ran then 'idle' else 'queued' end;
