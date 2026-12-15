# Supabase-Teil von Pichis Planner

- `functions/<name>/index.ts`: vollständiger Stand der Edge Functions. Das ist die Vorlage für jede Änderung.
- `sql/`: ausgeführte Datenbank-Schritte.
- `patches/`: ältere Teiländerungen, nur noch zum Nachlesen. Sie stecken bereits in `functions/`.

## Eine Funktion ändern

1. Den Code in Supabase mit der Datei hier vergleichen. Weichen sie ab, zuerst den Stand aus Supabase übernehmen.
2. Hier ändern und committen.
3. Die **ganze Datei** in Supabase einsetzen und deployen. So geht kein Teil verloren.

Zugangsdaten gehören nie in diese Dateien, sondern in Supabase unter Edge Functions → Secrets.
„Verify JWT“ ist bei `digest` ausgeschaltet (der Zeitplan hat keinen Login), bei `plan` eingeschaltet.

Stand 15.12.2026 sind alle genutzten Funktionen hier abgelegt. `mailin` unterscheidet sich von Supabase nur in einem Kommentar (neutrales Beispiel für einen Tag).
`clever-endpoint` ist die unbenutzte Beispielvorlage von Supabase und fehlt hier absichtlich.
