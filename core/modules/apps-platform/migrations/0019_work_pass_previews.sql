-- Bounded preview passes (src/previews.ts, src/builds.ts): a resumed preview sweep skips the entries it already attempted,
-- and a removed build's app.changed waits in an outbox for the preview pass to carry.
create table preview_cursor (
  id boolean primary key default true check (id),
  after text not null default '',
  retry text not null default ''
);

create table build_changes (
  id bigint generated always as identity primary key,
  build_key text not null,
  app text not null
);
