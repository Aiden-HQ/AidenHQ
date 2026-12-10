-- Where the gate reaches each app now: the address and generation of its last healthy start (the launcher's AppStatus),
-- cleared when it stops. The gate reads them through the kernel; nothing else routes to an app.
alter table core.apps add column address text, add column gen integer;

-- An app's credentials follow its generations: `hash` is the routed generation's (`hash_gen`; none once the launcher
-- replaced it), `next` the starting generation's, valid until `next_until` unless that generation is routed first.
alter table core.app_tokens alter column hash drop not null, add column hash_gen integer,
  add column next text unique, add column next_gen integer, add column next_until timestamptz;
