-- Tagebuch: gesehene Filme und Serien sowie gelesene Bücher je Eintrag (mit eigener Bewertung)
alter table public.journal_entries add column if not exists media jsonb not null default '[]'::jsonb;
notify pgrst, 'reload schema';
