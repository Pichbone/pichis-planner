-- Trinkziel und Kalorien verbinden: ein Getränk steht in beiden Bereichen und wird gemeinsam gelöscht
alter table public.health_drinks add column if not exists meal_id uuid references public.health_meals(id) on delete cascade;
create index if not exists health_drinks_meal on public.health_drinks (meal_id);
-- Kalorien eigener Schnellknöpfe (leer = wird beim nächsten Antippen einmal geschätzt)
alter table public.health_drink_presets add column if not exists kcal integer check (kcal >= 0);
notify pgrst, 'reload schema';
