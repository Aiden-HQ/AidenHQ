-- The old usable-text check only stubbed whitespace-empty documents, so a Gemini notes document holding nothing but its
-- generated-notes boilerplate was matched and then refused a first publish, and any revision dropped that way stays terminal
-- with no publication. Re-queue the newest revision of each file that is linked to a meeting with no publication and whose
-- text is boilerplate-only or empty, so the next scan matches it again and publishes the no-content stub.
-- Boilerplate mirrors hasUsableText(): strip the Summary / Details / Next steps headings, then the document has no content left
-- only when every sentence names a section (or nothing) and says it was not generated, or is the "not enough conversation in a
-- supported language" reason. A decision the owner made, or an agent's set-aside, is left alone, as is any revision whose file
-- has a newer one. A revision the matcher already matched keeps `matched`, so the next scan publishes it (its boilerplate now
-- yields a stub); re-queueing it as `unmatched` would not re-match, since meeting_match returns the existing matched decision
-- without moving the source, and the revision would be listed again every scan.
with candidates as (
  select s.id,
    btrim(
      regexp_replace(
        regexp_replace(
          regexp_replace(s.content, '(?in)^[[:space:]]*(summary|details|next steps)[[:space:]]*:?[[:space:]]*$', '', 'g'),
          '(?in)^[[:space:]]*(summary|details|next steps)[[:space:]]*:[[:space:]]*', '', 'g'
        ),
        '[[:space:]]+', ' ', 'g'
      )
    ) as body
  from sources s
  where s.status in ('ignored', 'processed', 'superseded')
    and exists (select 1 from meeting_sources l where l.source_id = s.id)
    and not exists (
      select 1 from meeting_sources l join publications p on p.meeting_id = l.meeting_id where l.source_id = s.id
    )
    and not exists (select 1 from sources newer where newer.file_id = s.file_id and newer.seq > s.seq)
    and not exists (select 1 from decisions d where d.source_id = s.id and d.decided_by in ('owner', 'agent'))
),
recovering as (
  select c.id
  from candidates c
  where not exists (
    select 1
    from regexp_split_to_table(c.body, '(?<=[.!?])\s+') as t(sentence)
    where btrim(t.sentence) <> ''
      and t.sentence !~* '^[[:space:]]*(?:(?:no|there[[:space:]]+(?:was|were)[[:space:]]+no)[[:space:]]+(?:summary|details|next steps)(?:[[:space:]]*(?:,[[:space:]]*(?:and|or)?|and|or|/|&)[[:space:]]*(?:summary|details|next steps))*[[:space:]]+(?:was|were|could be|is|are)[[:space:]]+(?:(?:not|never)[[:space:]]+)?(?:generated|produced|created|recorded|available|possible)\M|(?:summary|details|next steps)[[:space:]]+(?:was|were|could|can|did|is|are)[[:space:]]+not[[:space:]]+(?:be[[:space:]]+)?(?:generated|produced|created|recorded|available|possible)\M|nothing[[:space:]]+(?:was|were|has been|have been)[[:space:]]+(?:generated|produced|created|recorded|available|possible)\M)(?:[[:space:]]*(?:,|;)?[[:space:]]*(?:because|since|due to)[[:space:]]+(?:there[[:space:]]+(?:was|were)[[:space:]]+)?not enough conversation in a supported language\M)?[.!?]?$'
      and t.sentence !~* '^[[:space:]]*(?:there[[:space:]]+(?:was|were)[[:space:]]+)?not enough conversation in a supported language\M(?:[[:space:]]+to[[:space:]]+(?:generate|produce|create)[[:space:]]+(?:a[[:space:]]+|the[[:space:]]+)?(?:summary|details|next steps|notes))?[.!?]?$' 
  )
)
update sources s
set status = case when exists (select 1 from decisions d where d.source_id = s.id and d.status = 'matched') then 'matched' else 'unmatched' end,
    detail = null, fails = 0, next_at = '-infinity', claim = null, claim_until = null
from recovering r
where s.id = r.id;
