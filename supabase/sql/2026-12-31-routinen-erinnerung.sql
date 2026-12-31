-- Routinen: Erinnerung per Mitteilung, wenn zur eingestellten Uhrzeit noch etwas offen ist
alter table public.profiles add column if not exists routine_push boolean not null default false;
alter table public.profiles add column if not exists routine_push_time time not null default '20:00';
alter table public.profiles add column if not exists routine_push_last date;
notify pgrst, 'reload schema';
