-- Schlüssel für Siri-Kurzbefehle (gespeichert wird nur der SHA-256-Hash)
create table public.shortcut_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  household_id uuid not null,
  token_hash   text not null unique,
  label        text not null default '',
  last_used_at timestamptz,
  created_at   timestamptz not null default now()
);
alter table public.shortcut_tokens enable row level security;
create policy "eigene Kurzbefehl-Schlüssel" on public.shortcut_tokens
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
