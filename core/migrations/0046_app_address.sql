-- Where the gate reaches each app now: the address and generation of its last start (the launcher's AppStatus), cleared
-- when it stops. The gate reads them through the kernel; nothing else routes to an app.
alter table core.apps add column address text, add column gen integer;
