-- Routinen: wiederkehrende Gewohnheiten zum Abhaken, nur für die Person selbst sichtbar
create table if not exists public.routines (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  icon       text not null default '✅' check (char_length(icon) <= 16),
  days       smallint[] not null default '{1,2,3,4,5,6,7}' check (days <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(days) between 1 and 7),   -- 1 = Montag
  per_week   smallint check (per_week between 1 and 7),   -- gesetzt = x-mal pro Woche, Tage egal
  created_at timestamptz not null default now()
);
create index if not exists routines_user on public.routines (user_id, created_at);

create table if not exists public.routine_checks (
  routine_id uuid not null references public.routines(id) on delete cascade,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day        date not null,
  primary key (routine_id, day)
);
create index if not exists routine_checks_user_day on public.routine_checks (user_id, day desc);

alter table public.routines enable row level security;
alter table public.routine_checks enable row level security;
drop policy if exists "routines nur eigene" on public.routines;
create policy "routines nur eigene" on public.routines
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "routine_checks nur eigene" on public.routine_checks;
create policy "routine_checks nur eigene" on public.routine_checks
  for all to authenticated using (user_id = auth.uid())
  with check (user_id = auth.uid() and exists (select 1 from public.routines r where r.id = routine_id and r.user_id = auth.uid()));
grant select, insert, update, delete on public.routines, public.routine_checks to authenticated;
grant all on public.routines, public.routine_checks to service_role;
notify pgrst, 'reload schema';
