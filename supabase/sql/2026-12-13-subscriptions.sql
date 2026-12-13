-- Abos & Verträge: Kosten, Laufzeiten, Kündigungsfristen, wer nutzt/zahlt
create table public.subscriptions (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null,
  name          text not null,
  category      text not null default 'sonstiges',
  amount        numeric(10,2) not null default 0 check (amount >= 0),
  cycle         text not null default 'monatlich'
                check (cycle in ('wöchentlich','monatlich','vierteljährlich','halbjährlich','jährlich')),
  next_payment  date,
  renews_on     date,                         -- Vertragsende bzw. nächste Verlängerung
  term_months   integer not null default 0,   -- verlängert sich um … Monate (0 = nein)
  notice_count  integer,                      -- Kündigungsfrist, z. B. 3
  notice_unit   text check (notice_unit in ('tage','wochen','monate')),
  remind        boolean not null default false,
  remind_days   integer not null default 14,
  todo_id       uuid,
  user_ids      uuid[] not null default '{}',
  payer_id      uuid,
  customer_no   text not null default '',
  url           text not null default '',
  doc_id        uuid,
  note          text not null default '',
  cancelled_on  date,                         -- gekündigt zum
  is_private    boolean not null default false,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index on public.subscriptions (household_id);

alter table public.subscriptions enable row level security;
create policy "subscriptions im Haushalt" on public.subscriptions
  for all to authenticated
  using (
    exists (select 1 from public.household_members m where m.household_id = subscriptions.household_id and m.user_id = auth.uid())
    and (not is_private or created_by = auth.uid())
  )
  with check (
    exists (select 1 from public.household_members m where m.household_id = subscriptions.household_id and m.user_id = auth.uid())
    and (not is_private or created_by = auth.uid())
  );
