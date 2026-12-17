-- Aufgaben: weitere Kategorien Gesundheit, Shopping, Internet
-- Erweitert nur die Liste der erlaubten Werte, vorhandene Aufgaben bleiben unverändert.
alter table public.todos
  drop constraint if exists todos_category_check,
  add constraint todos_category_check check (category in
    ('telefonat', 'post', 'finanzen', 'kfz', 'gesundheit', 'shopping', 'internet', 'sonstiges'));
