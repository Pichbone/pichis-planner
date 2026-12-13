// Pichis Planner – Supabase Edge Function "shortcut"
// Schnittstelle für Siri-Kurzbefehle (Apple Kurzbefehle → „Inhalte von URL abrufen“).
//
// Aufruf: POST, JSON { "key": "<Schlüssel aus der App>", "action": "...", ... }
//   action "einkauf"  – text: "Milch, Eier und Butter"  → auf die Einkaufsliste
//   action "aufgabe"  – text: "Müll rausbringen morgen" → neue Aufgabe (heute/morgen/übermorgen werden erkannt)
//   action "tanken"   – liter, betrag, km (Zahlen oder gesprochener Text) → Tankbuch
//   action "heute"    – was heute ansteht (fällige Aufgaben, offene Einkäufe)
// Antwort: kurzer Text, den Siri vorlesen kann.
//
// Einstellung in Supabase: „Verify JWT“ für diese Funktion AUSSCHALTEN
// (Kurzbefehle senden kein Login-Token; geschützt wird über den Schlüssel).

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-pp-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const say = (text: string, status = 200) =>
  new Response(text, { status, headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" } });

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// „42,5“, „zweiundvierzig“ lässt Siri meist als Ziffern durch – hier nur Ziffern auswerten
const num = (v: unknown) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const m = String(v ?? "").replace(/(\d)\.(?=\d{3}\b)/g, "$1").match(/\d+(?:[.,]\d+)?/);
  return m ? parseFloat(m[0].replace(",", ".")) : null;
};

// Heute in Deutschland (für Fälligkeiten)
function berlinToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);   // JJJJ-MM-TT
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return say("Bitte per POST aufrufen.", 405);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return say("Die Anfrage konnte nicht gelesen werden.", 400); }

  const key = String(req.headers.get("x-pp-token") || body.key || "").trim();
  if (key.length < 20) return say("Schlüssel fehlt. Bitte in der App unter Einstellungen → Siri-Kurzbefehle einen Schlüssel erstellen.", 401);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const { data: tok } = await sb.from("shortcut_tokens").select("id, user_id, household_id").eq("token_hash", await sha256(key)).maybeSingle();
  if (!tok) return say("Der Schlüssel ist ungültig oder wurde gelöscht.", 401);
  // Gehört die Person noch zum Haushalt?
  const { data: member } = await sb.from("household_members").select("user_id").eq("household_id", tok.household_id).eq("user_id", tok.user_id).maybeSingle();
  if (!member) return say("Du gehörst nicht mehr zu diesem Haushalt.", 403);
  sb.from("shortcut_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", tok.id).then(() => {});

  const hid = tok.household_id, uid = tok.user_id;
  const action = String(body.action || "").toLowerCase().trim();

  try {
    // ---------- Einkaufsliste ----------
    if (action === "einkauf") {
      const text = String(body.text || "").trim();
      if (!text) return say("Was soll auf die Einkaufsliste?");
      const names = text.split(/\s*(?:,|;|\bund\b|\bsowie\b|\n)\s*/i).map(s => cap(s.trim().replace(/[.!?]+$/, ""))).filter(Boolean).slice(0, 20);

      const { data: lists } = await sb.from("shopping_lists").select("id, name").eq("household_id", hid)
        .order("sort_order", { ascending: true }).order("created_at", { ascending: true });
      const wanted = String(body.liste || "").trim().toLowerCase();
      const list = (lists || []).find(l => wanted && l.name.toLowerCase() === wanted) || (lists || [])[0];
      if (!list) return say("Es gibt noch keine Einkaufsliste. Öffne einmal den Einkauf in der App.");

      const { data: items } = await sb.from("shopping_items").select("id, name, is_done").eq("list_id", list.id);
      // Kategorie wie in der App: aus dem Einkaufsverlauf, sonst „sonstiges“
      const { data: hist } = await sb.from("shopping_history").select("name_key, category").eq("household_id", hid).in("name_key", names.map(n => n.toLowerCase()));
      const catFor = (n: string) => ((hist || []).find(h => h.name_key === n.toLowerCase()) || { category: "sonstiges" }).category || "sonstiges";
      const added: string[] = [], already: string[] = [];
      for (const name of names) {
        const ex = (items || []).find(i => i.name.toLowerCase() === name.toLowerCase());
        if (ex && !ex.is_done) { already.push(name); continue; }
        if (ex) {
          const { error } = await sb.from("shopping_items").update({ is_done: false }).eq("id", ex.id);
          if (error) throw error;
        } else {
          const { error } = await sb.from("shopping_items").insert({ household_id: hid, list_id: list.id, name: name.slice(0, 120), category: catFor(name), is_done: false, created_by: uid });
          if (error) throw error;
        }
        added.push(name);
      }
      const join = (a: string[]) => a.length > 1 ? a.slice(0, -1).join(", ") + " und " + a[a.length - 1] : a[0];
      if (!added.length) return say(`${join(already)} ${already.length > 1 ? "stehen" : "steht"} schon auf der Liste.`);
      return say(`${join(added)} ${added.length > 1 ? "stehen" : "steht"} jetzt auf der Liste „${list.name}“.` + (already.length ? ` ${join(already)} war schon drauf.` : ""));
    }

    // ---------- Aufgabe ----------
    if (action === "aufgabe") {
      let title = String(body.text || "").trim().replace(/[.!]+$/, "");
      if (!title) return say("Welche Aufgabe soll ich anlegen?");
      let due: string | null = null;
      const rules: [RegExp, number][] = [[/\s*\b(?:bis |am )?übermorgen\b/i, 2], [/\s*\b(?:bis |am )?morgen\b/i, 1], [/\s*\b(?:bis )?heute\b/i, 0]];
      for (const [re, d] of rules) if (re.test(title)) { due = berlinToday(d); title = title.replace(re, "").trim(); break; }
      title = cap(title).slice(0, 200);
      const { error } = await sb.from("todos").insert({ household_id: hid, title, due_date: due, created_by: uid });
      if (error) throw error;
      return say(`Aufgabe „${title}“ angelegt${due ? (due === berlinToday(0) ? " für heute" : due === berlinToday(1) ? " für morgen" : " für übermorgen") : ""}.`);
    }

    // ---------- Tanken ----------
    if (action === "tanken") {
      const liters = num(body.liter), total = num(body.betrag);
      const odo = num(String(body.km ?? "").replace(/\./g, ""));
      if (!liters || liters <= 0 || liters > 300) return say("Wie viele Liter hast du getankt?");
      if (odo == null || odo < 0) return say("Wie ist der Kilometerstand?");
      const { data: cars } = await sb.from("cars").select("id, name, is_private, created_by").eq("household_id", hid).eq("archived", false).order("created_at");
      const visible = (cars || []).filter(c => !c.is_private || c.created_by === uid);
      if (!visible.length) return say("Es ist noch kein Auto angelegt.");
      const wanted = String(body.auto || "").trim().toLowerCase();
      let car = visible.find(c => wanted && c.name.toLowerCase() === wanted);
      if (!car) {
        // sonst das Auto, bei dem der Kilometerstand am besten passt
        const { data: last } = await sb.from("car_fuelings").select("car_id, odometer").in("car_id", visible.map(c => c.id)).order("day", { ascending: false }).limit(20);
        const best = (last || []).filter(f => f.odometer <= odo).sort((a, b) => (odo - a.odometer) - (odo - b.odometer))[0];
        car = visible.find(c => best && c.id === best.car_id) || visible[0];
      }
      const row: Record<string, unknown> = {
        household_id: hid, car_id: car.id, day: berlinToday(0), odometer: Math.round(odo), liters: Math.round(liters * 100) / 100,
        total: total ? Math.round(total * 100) / 100 : null, price_l: total ? Math.round(total / liters * 1000) / 1000 : null,
        full_tank: body.voll !== false && String(body.voll ?? "").toLowerCase() !== "nein", station: "", note: "per Siri"
      };
      let { error } = await sb.from("car_fuelings").insert({ ...row, created_by: uid });
      if (error && /created_by/.test(error.message)) ({ error } = await sb.from("car_fuelings").insert(row));
      if (error) throw error;
      const de = (v: number, d: number) => v.toLocaleString("de-DE", { minimumFractionDigits: d, maximumFractionDigits: d });
      return say(`Getankt für ${car.name}: ${de(liters, 2)} Liter${total ? ` für ${de(total, 2)} Euro` : ""} bei ${Math.round(odo).toLocaleString("de-DE")} Kilometern.`);
    }

    // ---------- Was steht heute an? ----------
    if (action === "heute") {
      const today = berlinToday(0);
      const { data: todos } = await sb.from("todos").select("title, due_date, is_private, created_by, assigned_to")
        .eq("household_id", hid).eq("is_done", false).lte("due_date", today).order("due_date");
      const mine = (todos || []).filter(t => !t.is_private || t.created_by === uid);
      const { count } = await sb.from("shopping_items").select("id", { count: "exact", head: true }).eq("household_id", hid).eq("is_done", false);
      const parts: string[] = [];
      if (mine.length) {
        const over = mine.filter(t => t.due_date < today).length;
        parts.push(`${mine.length} ${mine.length === 1 ? "Aufgabe ist" : "Aufgaben sind"} fällig${over ? `, davon ${over} überfällig` : ""}: ${mine.slice(0, 5).map(t => t.title).join(", ")}${mine.length > 5 ? " und weitere" : ""}.`);
      } else parts.push("Heute sind keine Aufgaben fällig.");
      parts.push(count ? `Auf der Einkaufsliste ${count === 1 ? "steht 1 Artikel" : `stehen ${count} Artikel`}.` : "Die Einkaufsliste ist leer.");
      return say(parts.join(" "));
    }

    return say("Unbekannter Befehl. Möglich sind: einkauf, aufgabe, tanken, heute.", 400);
  } catch (e) {
    console.error(e);
    return say("Das hat leider nicht geklappt: " + ((e as Error).message || String(e)), 500);
  }
});
