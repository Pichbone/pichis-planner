-- Planungs-Check: mitzählen, wie oft eine Aufgabe verschoben wurde,
-- Vorschläge zurückstellen und Vorbereitungs-Aufgaben mit Fristen verknüpfen
alter table public.todos add column if not exists postponed_count integer not null default 0;
alter table public.todos add column if not exists check_snoozed_until date;
alter table public.archive_deadlines add column if not exists check_snoozed_until date;
alter table public.archive_deadlines add column if not exists prep_todo_id uuid references public.todos(id) on delete set null;

-- Verschoben = offene Aufgabe bekommt ein späteres Datum
create or replace function public.todos_count_postponed() returns trigger
language plpgsql set search_path = public as $$
begin
  if not new.is_done and old.due_date is not null and new.due_date > old.due_date then
    new.postponed_count := old.postponed_count + 1;
  end if;
  return new;
end;
$$;
drop trigger if exists todos_count_postponed on public.todos;
create trigger todos_count_postponed before update of due_date on public.todos
  for each row execute function public.todos_count_postponed();

-- Verlängert sich ein Vertrag, darf für die neue Frist wieder eine Aufgabe vorgeschlagen werden
create or replace function public.archive_deadlines_prep_reset() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.due_date > old.due_date then
    new.prep_todo_id := null;
    new.check_snoozed_until := null;
  end if;
  return new;
end;
$$;
drop trigger if exists archive_deadlines_prep_reset on public.archive_deadlines;
create trigger archive_deadlines_prep_reset before update of due_date on public.archive_deadlines
  for each row execute function public.archive_deadlines_prep_reset();
