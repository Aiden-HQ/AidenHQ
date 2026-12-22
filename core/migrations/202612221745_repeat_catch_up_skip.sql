-- A repeating task made before `recur` set its policy filed one run for every slot downtime missed, and its runs could overlap.
-- Each schedule `recur` made (no module, no key) gets `catch_up: latest` and `concurrency: skip_if_active` where its template
-- does not already set that key. A module's routine (a module and a key) keeps its own template; the cron, zone, next slot,
-- pause and the rest of the template are not touched. The scheduler reads the template on every run, so no revision or event follows.
update core.schedules
   set task_template = jsonb_build_object('catch_up', 'latest', 'concurrency', 'skip_if_active') || task_template
 where module is null and key is null
   and not (task_template ? 'catch_up' and task_template ? 'concurrency');
