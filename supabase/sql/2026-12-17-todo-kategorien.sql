-- Aufgaben: feste Kategorien, Standard ist „Sonstiges“
alter table public.todos add column if not exists category text not null default 'sonstiges'
  constraint todos_category_check check (category in ('telefonat', 'post', 'finanzen', 'kfz', 'sonstiges'));

-- Wiederkehrende Aufgaben: die Kategorie an den nächsten Termin weitergeben.
-- Ergänzt die bestehende Funktion an genau zwei Stellen, der Rest bleibt unverändert.
do $mig$
declare
  def text := pg_get_functiondef('public.todos_after_update()'::regprocedure);
  neu text;
begin
  if position('old.category' in def) > 0 then return; end if;
  neu := replace(def, 'created_by, tag_ids)', 'created_by, tag_ids, category)');
  neu := replace(neu, 'old.created_by, old.tag_ids)', 'old.created_by, old.tag_ids, old.category)');
  if length(neu) <> length(def) + length(', category') + length(', old.category') then
    raise exception 'todos_after_update sieht anders aus als erwartet – nichts geändert';
  end if;
  execute neu;
end;
$mig$;
