-- Where the gate reaches each app now: the address and generation of its last healthy start (the launcher's AppStatus),
-- cleared when it stops. The gate reads them through the kernel; nothing else routes to an app.
alter table core.apps add column address text, add column gen integer;

-- A credential staged for a starting generation: the serving one stays valid until the new generation is healthy or
-- first uses its own, so a start that fails never locks the running app out.
alter table core.app_tokens add column next text unique, add column next_gen integer;
