-- Ausflugsideen: gemeinsame Liste der Familie
create table if not exists public.outings (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  created_by   uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title        text not null check (char_length(btrim(title)) between 1 and 120),
  place        text not null default '' check (char_length(place) <= 160),
  duration     text not null default 'halb' check (duration in ('kurz', 'halb', 'tag', 'wochenende')),
  rain_ok      boolean not null default false,
  url          text not null default '' check (url = '' or (url ~* '^https?://' and char_length(url) <= 1000)),
  note         text not null default '' check (char_length(note) <= 1000),
  done_on      date,
  created_at   timestamptz not null default now()
);
create index if not exists outings_household on public.outings (household_id, created_at desc);
alter table public.outings enable row level security;
drop policy if exists "outings Familie liest" on public.outings;
create policy "outings Familie liest" on public.outings for select to authenticated
  using (exists (select 1 from public.household_members m where m.household_id = outings.household_id and m.user_id = auth.uid()));
drop policy if exists "outings Familie legt an" on public.outings;
create policy "outings Familie legt an" on public.outings for insert to authenticated
  with check (created_by = auth.uid() and exists (select 1 from public.household_members m where m.household_id = outings.household_id and m.user_id = auth.uid()));
drop policy if exists "outings Familie ändert" on public.outings;
create policy "outings Familie ändert" on public.outings for update to authenticated
  using (exists (select 1 from public.household_members m where m.household_id = outings.household_id and m.user_id = auth.uid()))
  with check (exists (select 1 from public.household_members m where m.household_id = outings.household_id and m.user_id = auth.uid()));
drop policy if exists "outings Familie löscht" on public.outings;
create policy "outings Familie löscht" on public.outings for delete to authenticated
  using (exists (select 1 from public.household_members m where m.household_id = outings.household_id and m.user_id = auth.uid()));
grant select, insert, update, delete on public.outings to authenticated;
grant all on public.outings to service_role;

-- Radio: gemerkte Titel, nur für die Person selbst
create table if not exists public.radio_songs (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title      text not null check (char_length(title) between 1 and 300),
  artist     text not null default '' check (char_length(artist) <= 300),
  station    text not null default '' check (char_length(station) <= 80),
  url        text not null default '' check (url = '' or url ~* '^https://'),
  image      text not null default '' check (image = '' or image ~* '^https://'),
  created_at timestamptz not null default now(),
  unique (user_id, artist, title)
);
alter table public.radio_songs enable row level security;
drop policy if exists "radio_songs nur eigene" on public.radio_songs;
create policy "radio_songs nur eigene" on public.radio_songs
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.radio_songs to authenticated;
grant all on public.radio_songs to service_role;
notify pgrst, 'reload schema';
