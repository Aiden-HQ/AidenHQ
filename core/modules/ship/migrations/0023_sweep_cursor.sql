-- Where the branch sweep reached: a pass its call cut short resumes at this repository and page, so the repositories after it still get swept.
create table if not exists sweep_cursor (
  one boolean primary key default true check (one),
  repo text not null,
  page text
);
