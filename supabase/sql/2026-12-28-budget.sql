-- Monatsbudget (15. bis 14.): Zeitraum mit Betrag und Buchungen, streng privat je Person
create table if not exists public.budget_periods (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  start_day  date not null,                -- immer der 15.
  begin_day  date not null,                -- ab hier wird gerechnet (späterer Einstieg)
  amount     numeric(10,2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  unique (user_id, start_day),
  check (begin_day >= start_day)
);
create table if not exists public.budget_entries (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day        date not null,
  amount     numeric(10,2) not null check (amount <> 0),   -- negativ = Ausgabe, positiv = Einnahme
  note       text not null default '' check (char_length(note) <= 120),
  created_at timestamptz not null default now()
);
create index if not exists budget_entries_user_day on public.budget_entries (user_id, day);

alter table public.budget_periods enable row level security;
alter table public.budget_entries enable row level security;
drop policy if exists "budget_periods nur eigene" on public.budget_periods;
create policy "budget_periods nur eigene" on public.budget_periods
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "budget_entries nur eigene" on public.budget_entries;
create policy "budget_entries nur eigene" on public.budget_entries
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.budget_periods, public.budget_entries to authenticated;
grant all on public.budget_periods, public.budget_entries to service_role;
notify pgrst, 'reload schema';
