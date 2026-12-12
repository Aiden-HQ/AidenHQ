-- Code review's `codex-native` engine is now `codex` (`codex exec review`, the vendor's own reviewer). A saved setting naming it keeps
-- its combos under the new name, and the setting's revision moves on, so an edit opened before the upgrade is refused as stale
-- instead of saving the old name back.
with renamed as (
  update core.settings set value = replace(value::text, '"engine": "codex-native"', '"engine": "codex"')::jsonb
  where key = 'code_review' and value::text like '%"engine": "codex-native"%'
  returning workspace_id
)
update core.subject_revs r set rev = r.rev + 1
from renamed where r.workspace_id = renamed.workspace_id and r.subject_key = 'setting:code_review';
