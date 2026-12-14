-- A reviewed stateful deploy's ask (src/stateful.ts, src/deploy.ts): the generation its review read the change from (0: none served),
-- carried through a build hand-off so the deploy runs only while that generation is still the one serving. Null: no review pinned it.
alter table pending_deploys add column reviewed_from integer;
