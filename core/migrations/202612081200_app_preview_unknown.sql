-- A preview whose identity gate the platform couldn't run: stopped, and its head tried again on the next pass (legacy `unknown`).
alter table core.app_previews drop constraint app_previews_state_check, add constraint app_previews_state_check check (state in ('deploying', 'healthy', 'failed', 'unknown', 'removing'));
