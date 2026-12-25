-- Linksammlung („später lesen“): je Person, einzelne Links auf Wunsch für die Familie sichtbar
create table if not exists public.links (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  url          text not null check (url ~* '^https?://' and char_length(url) <= 2000),
  title        text not null default '',
  site         text not null default '',
  description  text not null default '',
  image        text not null default '',
  is_read      boolean not null default false,
  is_star      boolean not null default false,
  is_shared    boolean not null default false,
  source       text not null default 'app',
  meta_at      timestamptz,               -- leer = Titel und Bild noch nicht geladen
  created_at   timestamptz not null default now(),
  unique (user_id, url)
);
create index if not exists links_household on public.links (household_id, created_at desc);

alter table public.links enable row level security;
drop policy if exists "links lesen" on public.links;
create policy "links lesen" on public.links for select to authenticated
  using (user_id = auth.uid() or (is_shared and exists (
    select 1 from public.household_members m where m.household_id = links.household_id and m.user_id = auth.uid())));
drop policy if exists "links anlegen" on public.links;
create policy "links anlegen" on public.links for insert to authenticated
  with check (user_id = auth.uid() and exists (
    select 1 from public.household_members m where m.household_id = links.household_id and m.user_id = auth.uid()));
drop policy if exists "links ändern" on public.links;
create policy "links ändern" on public.links for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and exists (
    select 1 from public.household_members m where m.household_id = links.household_id and m.user_id = auth.uid()));
drop policy if exists "links löschen" on public.links;
create policy "links löschen" on public.links for delete to authenticated using (user_id = auth.uid());
grant select, insert, update, delete on public.links to authenticated;
grant all on public.links to service_role;

-- Protokoll „Zuletzt angekommen“ darf jetzt auch Links enthalten
alter table public.mail_log drop constraint if exists mail_log_kind_check;
notify pgrst, 'reload schema';
