-- Each app's newest deploy ask (src/deploy.ts): `req` names it, `sha` is its pinned commit once resolved (none for a given
-- image), `grace` its shorter health wait. `handed`: its build outlasted its call (or the app was busy), so the kernel deploys
-- it once built; `tries` counts the hand-offs (each one filed once).
create table pending_deploys (
  app text primary key,
  req text not null,
  sha text,
  grace integer,
  handed boolean not null default false,
  tries integer not null default 0,
  since timestamptz not null default now()
);
