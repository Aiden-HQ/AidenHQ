-- The one lock every provisioner takes before changing a login's catalog rows (`grant connect on database`, `revoke create
-- on schema public`, `alter role`): those statements update one shared tuple each, so two at once fail with "tuple
-- concurrently updated". An empty table in `core` is a lock an app, module or source login cannot take: they hold no
-- privilege in `core` (unlike an advisory lock, which any database session may hold for the life of its session).
create table core.catalog_lock ();
