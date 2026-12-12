-- Code review's `codex-native` engine is now `codex` (`codex exec review`, the vendor's own reviewer). A saved setting naming it keeps
-- its combos under the new name.
update core.settings set value = replace(value::text, '"engine": "codex-native"', '"engine": "codex"')::jsonb
where key = 'code_review' and value::text like '%"engine": "codex-native"%';
