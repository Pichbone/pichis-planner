-- Notiz-Auswertung an der Notiz merken (was wurde vorgeschlagen, was schon angelegt)
alter table public.notes add column if not exists ai jsonb;
notify pgrst, 'reload schema';
