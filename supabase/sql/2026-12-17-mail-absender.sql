-- Aufgaben per Mail: eigene weitere Absender-Adressen und Feedback-Mail
alter table public.profiles add column if not exists mail_feedback boolean not null default false;

create table if not exists public.mail_senders (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  address    text not null unique
             check (address = lower(address) and length(address) <= 254 and address ~ '^[a-z0-9._%+''-]+@[a-z0-9.-]+\.[a-z]{2,}$'),
  created_at timestamptz not null default now()
);
alter table public.mail_senders enable row level security;

-- Nur der Haushalt, dem das Postfach gehört, darf Adressen eintragen
-- (sonst könnte ein fremdes Konto eine Adresse für sich beanspruchen).
create or replace function public.can_add_mail_sender() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from mail_access a
    join household_members o on o.user_id = a.user_id
    join household_members me on me.household_id = o.household_id
    where me.user_id = auth.uid());
$$;
revoke all on function public.can_add_mail_sender() from public, anon;
grant execute on function public.can_add_mail_sender() to authenticated;

drop policy if exists "Eigene Absender lesen" on public.mail_senders;
create policy "Eigene Absender lesen" on public.mail_senders for select to authenticated using (user_id = auth.uid());
drop policy if exists "Eigene Absender anlegen" on public.mail_senders;
create policy "Eigene Absender anlegen" on public.mail_senders for insert to authenticated
  with check (user_id = auth.uid() and public.can_add_mail_sender());
drop policy if exists "Eigene Absender löschen" on public.mail_senders;
create policy "Eigene Absender löschen" on public.mail_senders for delete to authenticated using (user_id = auth.uid());
grant select, insert, delete on public.mail_senders to authenticated;
