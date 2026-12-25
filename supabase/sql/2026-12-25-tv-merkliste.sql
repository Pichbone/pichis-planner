-- TV-Merkliste: Sendungen mit Erinnerung, je Person; einzelne auf Wunsch für die Familie sichtbar
create table if not exists public.tv_items (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title        text not null check (char_length(title) between 1 and 200),
  kind         text not null default 'film' check (kind in ('film', 'serie', 'sonst')),
  channel      text not null default '' check (char_length(channel) <= 60),
  starts_at    timestamptz not null,
  is_shared    boolean not null default false,
  is_seen      boolean not null default false,
  reminded_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists tv_items_household on public.tv_items (household_id, starts_at);
create index if not exists tv_items_remind on public.tv_items (starts_at) where reminded_at is null;

alter table public.tv_items enable row level security;
drop policy if exists "tv lesen" on public.tv_items;
create policy "tv lesen" on public.tv_items for select to authenticated
  using (user_id = auth.uid() or (is_shared and exists (
    select 1 from public.household_members m where m.household_id = tv_items.household_id and m.user_id = auth.uid())));
drop policy if exists "tv anlegen" on public.tv_items;
create policy "tv anlegen" on public.tv_items for insert to authenticated
  with check (user_id = auth.uid() and exists (
    select 1 from public.household_members m where m.household_id = tv_items.household_id and m.user_id = auth.uid()));
drop policy if exists "tv ändern" on public.tv_items;
create policy "tv ändern" on public.tv_items for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and exists (
    select 1 from public.household_members m where m.household_id = tv_items.household_id and m.user_id = auth.uid()));
drop policy if exists "tv löschen" on public.tv_items;
create policy "tv löschen" on public.tv_items for delete to authenticated using (user_id = auth.uid());
grant select, insert, update, delete on public.tv_items to authenticated;
grant all on public.tv_items to service_role;
notify pgrst, 'reload schema';
