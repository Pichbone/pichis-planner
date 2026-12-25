-- Ernährungstagebuch: gegessene Gerichte und Kalorienziel – streng privat je Person
create table if not exists public.health_meals (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day        date not null default current_date,
  meal       text not null default 'snack' check (meal in ('frueh', 'mittag', 'abend', 'snack')),
  name       text not null check (char_length(name) between 1 and 120),
  grams      numeric(7,1) check (grams > 0),
  kcal       integer not null check (kcal between 0 and 10000),
  protein    numeric(6,1),
  carbs      numeric(6,1),
  fat        numeric(6,1),
  source     text not null default 'text',
  created_at timestamptz not null default now()
);
create index if not exists health_meals_user_day on public.health_meals (user_id, day desc);

create table if not exists public.health_goals (
  user_id   uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  kcal_goal integer check (kcal_goal between 1200 and 6000)
);

alter table public.health_meals enable row level security;
alter table public.health_goals enable row level security;
drop policy if exists "health_meals nur eigene" on public.health_meals;
create policy "health_meals nur eigene" on public.health_meals
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "health_goals nur eigene" on public.health_goals;
create policy "health_goals nur eigene" on public.health_goals
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.health_meals, public.health_goals to authenticated;
