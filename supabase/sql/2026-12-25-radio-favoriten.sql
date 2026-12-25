-- Internetradio: Favoriten je Person auf allen Geräten
-- (ohne diese Spalte funktioniert das Radio auch, die Favoriten gelten dann nur auf dem jeweiligen Gerät)
alter table public.profiles add column if not exists radio_favs jsonb;
