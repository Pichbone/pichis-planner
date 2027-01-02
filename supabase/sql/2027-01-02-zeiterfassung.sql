-- Zeiterfassung: Tätigkeiten mit Start/Stop, nur für die Person selbst sichtbar
create table if not exists public.time_activities (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  icon       text not null default '⏱️' check (char_length(icon) <= 16),
  group_name text not null default '' check (char_length(group_name) <= 40),
  archived   boolean not null default false,   -- ausgeblendet, Zeiten zählen weiter
  created_at timestamptz not null default now()
);
create index if not exists time_activities_user on public.time_activities (user_id, created_at);

create table if not exists public.time_entries (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  activity_id uuid not null references public.time_activities(id) on delete cascade,
  started_at  timestamptz not null default now(),
  ended_at    timestamptz check (ended_at >= started_at),   -- leer = läuft gerade
  created_at  timestamptz not null default now()
);
create index if not exists time_entries_user_start on public.time_entries (user_id, started_at desc);
create index if not exists time_entries_activity on public.time_entries (activity_id);
-- Je Person läuft höchstens eine Zeit
create unique index if not exists time_entries_one_running on public.time_entries (user_id) where ended_at is null;

alter table public.time_activities enable row level security;
alter table public.time_entries enable row level security;
drop policy if exists "time_activities nur eigene" on public.time_activities;
create policy "time_activities nur eigene" on public.time_activities
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "time_entries nur eigene" on public.time_entries;
create policy "time_entries nur eigene" on public.time_entries
  for all to authenticated using (user_id = auth.uid())
  with check (user_id = auth.uid() and exists (select 1 from public.time_activities a where a.id = activity_id and a.user_id = auth.uid()));
grant select, insert, update, delete on public.time_activities, public.time_entries to authenticated;
grant all on public.time_activities, public.time_entries to service_role;
notify pgrst, 'reload schema';
