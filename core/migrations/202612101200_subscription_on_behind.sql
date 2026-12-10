-- A module subscription that converges from level events (`github.pr_state`) may declare `on_behind: resync` in its manifest
-- `subscribes:` entry: retention overtaking it moves it to the retention floor at once instead of stopping until the owner
-- resyncs it. Every other subscription keeps stopping (`stop`).
ALTER TABLE core.subscriptions ADD COLUMN on_behind text DEFAULT 'stop'::text NOT NULL;
ALTER TABLE core.subscriptions ADD CONSTRAINT subscriptions_on_behind_check CHECK ((on_behind = ANY (ARRAY['stop'::text, 'resync'::text])));
