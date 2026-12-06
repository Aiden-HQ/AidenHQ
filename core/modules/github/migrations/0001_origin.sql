-- The salt that keys the opaque instance and agent ids on public product-bug reports (github_product_issue): random, made
-- once on first use, never shown, so a report can't be linked to the workspace id an instance serves.
create table origin (
  id boolean primary key default true check (id),
  salt text not null
);
