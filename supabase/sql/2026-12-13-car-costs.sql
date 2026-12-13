-- Autokosten (Werkstatt, Versicherung, Steuer, Reifen …) mit optionalem Kilometerstand
create table public.car_costs (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  car_id       uuid not null references public.cars(id) on delete cascade,
  day          date not null default current_date,
  category     text not null default 'sonstiges',
  title        text not null default '',
  amount       numeric(10,2) not null check (amount >= 0),
  odometer     integer check (odometer >= 0),
  vendor       text not null default '',
  note         text not null default '',
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now()
);
create index on public.car_costs (car_id, day desc);

-- Rechte: Wer das Auto sehen darf, darf auch dessen Kosten sehen und pflegen
alter table public.car_costs enable row level security;
create policy "car_costs über cars" on public.car_costs
  for all to authenticated
  using      (exists (select 1 from public.cars c where c.id = car_id))
  with check (exists (select 1 from public.cars c where c.id = car_id and c.household_id = car_costs.household_id));
