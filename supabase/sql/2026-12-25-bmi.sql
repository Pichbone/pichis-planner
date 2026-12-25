-- BMI: Körpergröße, nur für die Person selbst sichtbar (Tabelle health_goals)
alter table public.health_goals add column if not exists height_cm numeric(4,1) check (height_cm between 100 and 230);
notify pgrst, 'reload schema';
