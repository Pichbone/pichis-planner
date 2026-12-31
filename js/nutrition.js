// =========================================================
// Pichis Planner – Ernährungstagebuch (Teil der Kachel Gesundheit)
// Gerichte per Text, Foto oder Barcode erfassen, Kalorien je Tag addieren.
// Sport und Bewegung werden bewusst nicht verrechnet. Privat je Person.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError } = PP;

  const MEALS = [["frueh", "🥐 Frühstück"], ["mittag", "🍲 Mittagessen"], ["abend", "🥗 Abendessen"], ["snack", "🍎 Snacks & Getränke"]];
  const DAYS = 30, GOAL_MIN = 1200, GOAL_MAX = 6000;
  const nu = {
    active: false, ready: false, error: "", rows: [], goal: null, day: "", meal: "",
    draft: null,       // { items, note, confidence, source, editId } – wartet auf Bestätigung
    busy: "", run: 0, openGoal: false, text: ""
  };

  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoDay(new Date());
  const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return isoDay(d); };
  const int = v => Math.round(v).toLocaleString("de-DE");
  const num = v => { const x = parseFloat(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return Number.isFinite(x) && x >= 0 ? x : null; };
  const r1 = v => (v == null ? null : Math.round(v * 10) / 10);
  const sum = (list, k = "kcal") => list.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const ofDay = d => nu.rows.filter(x => x.day === d);
  const box = () => $("#nu-body");

  function mealNow() {
    const h = new Date().getHours() + new Date().getMinutes() / 60;
    return h >= 4 && h < 10.5 ? "frueh" : h >= 11 && h < 14.5 ? "mittag" : h >= 17.5 && h < 21.5 ? "abend" : "snack";
  }
  function dayLabel(d) {
    if (d === today()) return "Heute";
    if (d === addDays(today(), -1)) return "Gestern";
    return new Date(d + "T12:00:00").toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "short" });
  }
  function hint(err) {
    const m = (err && err.message) || "";
    if (/health_drinks|meal_id|relationship/.test(m)) return "Bitte zuerst das SQL „Getränke und Kalorien“ in Supabase ausführen.";
    return /health_meals|health_goals|does not exist|schema cache/.test(m) ? "Bitte zuerst das SQL für das Ernährungstagebuch in Supabase ausführen." : translateError(err);
  }

  const COLS = "*, health_drinks(id, ml, water_ml, created_at)";
  const drinkOf = x => (Array.isArray(x.health_drinks) ? x.health_drinks[0] : x.health_drinks) || null;

  // ---------- Daten ----------
  async function load() {
    const [m, g] = await Promise.all([
      sb.from("health_meals").select(COLS).eq("user_id", me()).gte("day", addDays(today(), -DAYS)).order("created_at"),
      sb.from("health_goals").select("kcal_goal").eq("user_id", me()).maybeSingle()
    ]);
    if (m.error) throw m.error;
    if (g.error) throw g.error;
    nu.rows = m.data;
    nu.goal = g.data ? g.data.kcal_goal : null;
    nu.ready = true;
    nu.error = "";
  }

  async function assist(body) {
    const { data, error } = await sb.functions.invoke("assist", { body });
    if (!error) return data;
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch { /* egal */ }
    if (/Unbekannte Aktion/.test(msg)) msg = "Bitte zuerst den neuen Code der Funktion „assist“ in Supabase einsetzen.";
    throw new Error(msg);
  }

  // ---------- Erfassen ----------
  // base* = Werte zur Ausgangsmenge; ändert man die Gramm, wird umgerechnet
  function item(x) {
    const it = { name: x.name || "", portion: x.portion || "", grams: x.grams || null, kcal: x.kcal ?? null, protein: x.protein ?? null, carbs: x.carbs ?? null, fat: x.fat ?? null };
    // factor = Anteil fürs Trinkziel (null = kein Getränk), drink = soll dort mitzählen
    it.factor = x.factor ?? null;
    it.drink = x.drink ?? it.factor != null;
    it.base = { grams: it.grams, kcal: it.kcal, protein: it.protein, carbs: it.carbs, fat: it.fat };
    return it;
  }

  // Gespeicherten Eintrag zum Ändern oder Wiederholen übernehmen
  function fromRow(x) {
    const d = drinkOf(x);
    return item({ ...x, grams: x.grams == null ? null : Number(x.grams), ...(d ? { factor: d.ml ? d.water_ml / d.ml : 0.9, drink: true } : x.source === "getraenk" || x.source === "manuell" ? { factor: 0.9, drink: false } : {}) });
  }

  async function propose(label, job) {
    if (nu.busy) return;
    const run = ++nu.run;
    nu.busy = label;
    nu.draft = null;
    render();
    try {
      const d = await job();
      if (run !== nu.run) return;
      nu.draft = d;
      if (d) nu.text = "";
    } catch (err) {
      if (run !== nu.run) return;
      toast(translateError(err), true);
    } finally {
      if (run === nu.run) { nu.busy = ""; render(); if (nu.draft) $("#nu-draft").scrollIntoView({ behavior: "smooth", block: "nearest" }); }
    }
  }

  const fromAi = (r, source) => ({ items: r.items.map(item), note: r.note, confidence: r.confidence, source });
  const byText = text => propose("✨ Kalorien werden geschätzt …", async () => fromAi(await assist({ action: "meal", text }), "text"));

  function byPhoto(file) {
    const text = nu.text.trim();
    propose("✨ Foto wird ausgewertet …", async () => {
      const url = URL.createObjectURL(file);
      let image;
      try {
        const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Das Foto konnte nicht gelesen werden.")); i.src = url; });
        const scale = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        image = c.toDataURL("image/jpeg", 0.82).split(",")[1];
      } finally { URL.revokeObjectURL(url); }
      return fromAi(await assist({ action: "meal", image, text }), "foto");
    });
  }

  // Produktdatenbank Open Food Facts: Nährwerte je 100 g bzw. 100 ml
  function byBarcode(code) {
    propose("🔎 Produkt wird gesucht …", async () => {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 12000);
      let p = null;
      try {
        const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}?fields=product_name,product_name_de,brands,quantity,categories_tags,product_quantity,serving_quantity,nutriments`, { signal: ctl.signal });
        if (res.status !== 404) {
          if (!res.ok) throw new Error();
          const j = await res.json();
          p = j.status === 1 || j.status === "success" ? j.product : null;
        }
      } catch { throw new Error("Die Produktdatenbank ist gerade nicht erreichbar."); }
      finally { clearTimeout(t); }
      const n = (p && p.nutriments) || {};
      const get = k => { const v = Number(n[k]); return n[k] != null && n[k] !== "" && Number.isFinite(v) && v >= 0 ? v : null; };
      const kj = get("energy-kj_100g") ?? get("energy_100g");
      const kcal = get("energy-kcal_100g") ?? (kj != null ? kj / 4.184 : null);
      const name = p ? [String(p.brands || "").split(",")[0].trim(), String(p.product_name_de || p.product_name || "").trim()].filter(Boolean).join(" ") : "";
      if (kcal == null || kcal > 1000 || !name) throw new Error(p && name ? `Zu „${name.slice(0, 60)}“ sind keine Kalorien hinterlegt. Fotografiere am besten die Nährwerttabelle.` : "Dieses Produkt ist nicht in der Datenbank. Fotografiere am besten die Nährwerttabelle.");
      // Getränk? Nur flüssige Packungen (nicht Kaffeebohnen oder Pulver)
      const tags = Array.isArray(p.categories_tags) ? p.categories_tags : [], alc = get("alcohol_100g") || 0;
      const liquid = /\d\s*(ml|cl|l|liter)\b/i.test(p.quantity || "") && tags.some(t => /^en:(beverages|milks|waters)$/.test(t));
      const factor = !liquid ? null : tags.includes("en:waters") ? 1 : alc >= 20 ? 0 : alc >= 8 ? 0.2 : alc >= 1.5 ? 0.6 : 0.9;
      const it = item({ factor, name: name.slice(0, 120), grams: 100, kcal, protein: get("proteins_100g"), carbs: get("carbohydrates_100g"), fat: get("fat_100g") });
      const pack = Number(p.product_quantity) || 0, serving = Number(p.serving_quantity) || 0;
      it.sizes = [[100, "100 g/ml"], ...(serving > 0 && serving < 2000 ? [[serving, `1 Portion (${int(serving)})`]] : []), ...(pack > 0 && pack <= 3000 ? [[pack, `Ganze Packung (${int(pack)})`]] : [])]
        .filter((s, i, a) => a.findIndex(x => x[0] === s[0]) === i);
      return { items: [it], note: `${int(kcal)} kcal je 100 g bzw. ml laut Open Food Facts. Bitte die gegessene Menge eintragen.`, source: "barcode" };
    });
  }

  function scaleItem(it, grams) {
    it.grams = grams;
    const b = it.base;
    if (!grams || !b.grams) return;
    const f = grams / b.grams;
    for (const k of ["kcal", "protein", "carbs", "fat"]) it[k] = b[k] == null ? null : b[k] * f;
  }

  async function saveDraft() {
    const d = nu.draft;
    const items = d.items.filter(it => it.name.trim() || it.kcal);
    if (!items.length) { toast("Bitte ein Gericht eintragen.", true); return; }
    if (items.some(it => !it.name.trim())) { toast("Bitte überall einen Namen eintragen.", true); return; }
    if (items.some(it => it.kcal == null || it.kcal > 10000)) { toast("Bitte die Kalorien prüfen.", true); return; }
    if (items.some(it => it.drink && !(it.grams >= 1 && it.grams <= 5000))) { toast("Bitte beim Getränk die Menge in ml eintragen.", true); return; }
    const rows = items.map(it => ({
      id: d.editId || crypto.randomUUID(), day: nu.day, meal: nu.meal, name: it.name.trim().slice(0, 120), grams: it.grams ? Math.min(99999, r1(it.grams)) : null, kcal: Math.round(it.kcal),
      protein: r1(it.protein), carbs: r1(it.carbs), fat: r1(it.fat), source: d.source
    }));
    const btn = $("#btn-nu-save");
    btn.disabled = true;
    const { id: _id, ...patch } = rows[0];
    const old = d.editId ? nu.rows.find(x => x.id === d.editId) : null, oldDrink = old && drinkOf(old);
    const { data, error } = await (d.editId ? sb.from("health_meals").update(patch).eq("id", d.editId) : sb.from("health_meals").insert(rows)).select();
    if (error) { btn.disabled = false; toast(hint(error), true); return; }
    // Getränke zählen zusätzlich zum Trinkziel
    const drinks = items.map((it, i) => it.drink ? { meal_id: rows[i].id, day: rows[i].day, name: rows[i].name.slice(0, 80), ml: Math.round(it.grams), water_ml: Math.round(it.grams * it.factor) } : null).filter(Boolean);
    let res = { data: [], error: null };
    if (oldDrink && drinks.length) drinks[0].created_at = oldDrink.created_at;   // Uhrzeit behalten
    if (drinks.length) res = await sb.from("health_drinks").insert(drinks).select("id, meal_id, ml, water_ml, created_at");
    if (oldDrink && !res.error) { const del = await sb.from("health_drinks").delete().eq("id", oldDrink.id); if (del.error) res = del; }
    if (res.error) {
      // nichts Halbes stehen lassen
      if (!d.editId) await sb.from("health_meals").delete().in("id", rows.map(r => r.id));
      btn.disabled = false; toast(hint(res.error), true); return;
    }
    data.forEach(x => { x.health_drinks = drinks.length ? res.data.filter(y => y.meal_id === x.id) : []; });
    const ids = new Set(data.map(x => x.id));
    nu.rows = [...nu.rows.filter(x => !ids.has(x.id)), ...data].sort((a, b) => a.created_at.localeCompare(b.created_at));
    nu.draft = null;
    toast(d.editId ? "Geändert." : `${int(sum(data))} kcal eingetragen.`);
    render();
    if (drinks.length || oldDrink) PP.drinksChanged(); else PP.modules.health.refreshTile();
  }

  // ---------- Darstellung ----------
  const macros = l => ["protein", "carbs", "fat"].some(k => l.some(x => x[k] != null))
    ? `Eiweiß ${int(sum(l, "protein"))} g · Kohlenhydrate ${int(sum(l, "carbs"))} g · Fett ${int(sum(l, "fat"))} g` : "";

  function draftHtml() {
    if (nu.busy) return `<p class="muted small nu-busy">${escapeHtml(nu.busy)}</p>`;
    const d = nu.draft;
    if (!d) return "";
    return `<div class="hl-ai-card">
      <strong>${d.editId ? "Eintrag ändern" : "Passt das so?"}</strong>
      ${d.items.map((it, i) => `<div class="nu-item" data-nu-i="${i}">
        <div class="nu-item-top"><input type="text" data-nu-f="name" maxlength="120" value="${escapeHtml(it.name)}" placeholder="Gericht" aria-label="Gericht">
          ${d.items.length > 1 ? `<button type="button" class="icon-btn small" data-nu-drop="${i}" aria-label="${escapeHtml(it.name)} entfernen">✕</button>` : ""}</div>
        ${it.portion ? `<span class="muted small">${escapeHtml(it.portion)}</span>` : ""}
        <div class="nu-item-nums"><label><input type="text" inputmode="decimal" data-nu-f="grams" value="${it.grams ? String(r1(it.grams)).replace(".", ",") : ""}" placeholder="–"> g/ml</label>
          <label><input type="text" inputmode="numeric" data-nu-f="kcal" value="${it.kcal == null ? "" : Math.round(it.kcal)}" placeholder="?"> kcal</label></div>
        ${it.factor != null ? `<label class="nu-drink"><input type="checkbox" data-nu-f="drink" ${it.drink ? "checked" : ""}><span>💧 Zählt auch zum Trinkziel</span></label>` : ""}
        ${it.sizes ? `<div class="nu-sizes">${it.sizes.map(([g, l]) => `<button type="button" class="chip" data-nu-size="${g}">${escapeHtml(l)}</button>`).join("")}</div>` : ""}
      </div>`).join("")}
      ${d.items.length > 1 ? `<p class="nu-sum">Zusammen <strong id="nu-draft-sum">${int(sum(d.items))}</strong> kcal</p>` : ""}
      ${d.confidence ? `<p class="muted small">Geschätzt, Verlässlichkeit ${escapeHtml(d.confidence)}. ${escapeHtml(d.note || "")}</p>` : d.note ? `<p class="muted small">${escapeHtml(d.note)}</p>` : ""}
      <div class="btn-row"><button type="button" class="btn btn-primary btn-small" id="btn-nu-save">${d.editId ? "Speichern" : "Eintragen"}</button>
        <button type="button" class="link small" id="btn-nu-cancel">Abbrechen</button>
        ${d.editId ? `<button type="button" class="link small danger-link" id="btn-nu-delete">Löschen</button>` : ""}</div>
    </div>`;
  }

  // Zuletzt gegessen: mit einem Tipp noch einmal eintragen
  function recent() {
    const seen = new Set(), out = [];
    for (const x of [...nu.rows].reverse()) {
      const k = x.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k); out.push(x);
      if (out.length === 8) break;
    }
    return out;
  }

  function weekHtml() {
    const days = [...Array(7)].map((_, i) => addDays(today(), i - 6));
    const vals = days.map(d => sum(ofDay(d)));
    const max = Math.max(nu.goal || 0, ...vals, 1);
    return `<h4 class="cal-sub">Letzte 7 Tage</h4><div class="hl-week">${days.map((d, i) => `<button type="button" class="hl-bar nu-bar${d === nu.day ? " now" : ""}" data-nu-day="${d}" aria-label="${dayLabel(d)}: ${int(vals[i])} kcal">
        <span class="hl-bar-col"><span style="height:${Math.round(vals[i] / max * 100)}%"></span>${nu.goal ? `<i style="bottom:${Math.round(nu.goal / max * 100)}%"></i>` : ""}</span>
        <span class="hl-bar-day">${new Date(d + "T12:00:00").toLocaleDateString("de-DE", { weekday: "short" }).replace(".", "")}</span><span class="nu-bar-v">${vals[i] ? int(vals[i]) : "–"}</span></button>`).join("")}</div>`;
  }

  function render() {
    if (!nu.active) return;
    if (!nu.ready) {
      box().innerHTML = `<section class="card nu-card"><h3 class="hl-h">🍽️ Ernährung</h3><p class="muted small">${escapeHtml(nu.error || "Wird geladen …")}</p></section>`;
      return;
    }
    const list = ofDay(nu.day), kcal = sum(list), g = nu.goal, rec = recent();
    const pct = g ? Math.min(100, Math.round(kcal / g * 100)) : 0;
    box().innerHTML = `<section class="card nu-card">
      <div class="nu-head"><h3 class="hl-h">🍽️ Ernährung</h3>
        <div class="nu-nav"><button type="button" class="icon-btn small" data-nu-day="${addDays(nu.day, -1)}" ${nu.day <= addDays(today(), -DAYS) ? "disabled" : ""} aria-label="Tag zurück">‹</button>
          <strong>${dayLabel(nu.day)}</strong>
          <button type="button" class="icon-btn small" data-nu-day="${addDays(nu.day, 1)}" ${nu.day >= today() ? "disabled" : ""} aria-label="Tag vor">›</button></div></div>
      <div class="hl-big nu-big">${int(kcal)} <small>${g ? `von ${int(g)} kcal` : "kcal"}</small></div>
      ${g ? `<div class="hl-progress nu-progress"><span style="width:${pct}%"></span></div>
        <p class="muted small">${kcal <= g ? `Noch ${int(g - kcal)} kcal bis zum Tagesziel` : `${int(kcal - g)} kcal über dem Tagesziel`}</p>`
        : `<p class="small"><button type="button" class="link" id="btn-nu-goal">🎯 Kalorienziel festlegen</button></p>`}
      ${macros(list) ? `<p class="muted small">${macros(list)}</p>` : ""}

      <div class="nu-meals">${MEALS.map(([k, l]) => `<button type="button" class="chip${nu.meal === k ? " active" : ""}" data-nu-meal="${k}">${l}</button>`).join("")}</div>
      <form id="form-nu" autocomplete="off">
        <textarea name="text" rows="2" maxlength="600" placeholder="Was hast du gegessen? z. B. 2 Brötchen mit Butter und Käse, 1 Ei" aria-label="Was hast du gegessen?">${escapeHtml(nu.text)}</textarea>
        <div class="nu-btns"><button type="submit" class="btn btn-primary btn-small" ${nu.busy ? "disabled" : ""}>✨ Berechnen</button>
          <button type="button" class="btn btn-small" id="btn-nu-photo" ${nu.busy ? "disabled" : ""}>📷 Foto</button>
          <button type="button" class="btn btn-small" id="btn-nu-scan" ${nu.busy ? "disabled" : ""}>▥ Barcode</button>
          <button type="button" class="link small" id="btn-nu-manual">Selbst eintragen</button></div>
      </form>
      <div id="nu-draft">${draftHtml()}</div>
      ${rec.length && !nu.draft && !nu.busy ? `<h4 class="cal-sub">Zuletzt gegessen</h4><div class="chips nu-recent">${rec.map(x => `<button type="button" class="chip" data-nu-again="${x.id}">${escapeHtml(x.name.length > 28 ? x.name.slice(0, 27) + "…" : x.name)} <span class="muted small">${int(x.kcal)}</span></button>`).join("")}</div>` : ""}

      ${MEALS.map(([k, l]) => { const m = list.filter(x => x.meal === k); return m.length ? `<h4 class="cal-sub nu-meal-h"><span>${l}</span><span>${int(sum(m))} kcal</span></h4><ul class="hl-list">${m.map(x => `<li>
          <button type="button" class="nu-entry" data-nu-edit="${x.id}"><span class="hl-l-name">${drinkOf(x) ? "💧 " : ""}${escapeHtml(x.name)}</span><span class="muted small">${x.grams ? int(x.grams) + " g/ml · " : ""}${int(x.kcal)} kcal</span></button></li>`).join("")}</ul>` : ""; }).join("")}
      ${weekHtml()}
      <details class="hl-settings nu-settings"${nu.openGoal ? " open" : ""}><summary>⚙️ Kalorienziel</summary>
        <form id="form-nu-goal" class="form" autocomplete="off">
          <label>Ziel pro Tag (kcal) <input type="number" name="goal" inputmode="numeric" min="${GOAL_MIN}" max="${GOAL_MAX}" step="10" value="${g || ""}" placeholder="z. B. 2200"></label>
          <p class="muted small">Leer lassen = nur mitzählen, ohne Ziel. Unter ${int(GOAL_MIN)} kcal geht es nicht, so wenig gehört in ärztliche Begleitung. Sport und Bewegung werden nicht verrechnet.</p>
          <button type="submit" class="btn btn-small">Speichern</button>
        </form></details>
    </section>`;
  }

  // ---------- Bedienung ----------
  const photo = document.createElement("input");
  photo.type = "file"; photo.accept = "image/*"; photo.id = "nu-photo"; photo.hidden = true;
  $("#view-health").appendChild(photo);
  photo.addEventListener("change", () => { const f = photo.files[0]; photo.value = ""; if (f) byPhoto(f); });

  box().addEventListener("input", e => {
    if (e.target.name === "text") { nu.text = e.target.value; return; }
    const row = e.target.closest("[data-nu-i]"), f = e.target.dataset.nuF;
    if (!row || !f || !nu.draft) return;
    const it = nu.draft.items[+row.dataset.nuI];
    if (f === "drink") it.drink = e.target.checked;
    if (f === "name") it.name = e.target.value;
    if (f === "kcal") { it.kcal = num(e.target.value); it.base = { grams: it.grams, kcal: it.kcal, protein: it.protein, carbs: it.carbs, fat: it.fat }; }
    if (f === "grams") {
      scaleItem(it, num(e.target.value));
      row.querySelector('[data-nu-f="kcal"]').value = it.kcal == null ? "" : Math.round(it.kcal);
    }
    const s = $("#nu-draft-sum");
    if (s) s.textContent = int(sum(nu.draft.items));
  });

  box().addEventListener("toggle", e => { if (e.target.classList.contains("nu-settings")) nu.openGoal = e.target.open; }, true);

  box().addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    if (d.nuDay) {
      if (d.nuDay > today() || d.nuDay < addDays(today(), -DAYS)) return;
      nu.day = d.nuDay;
      if (nu.draft && nu.draft.editId) nu.draft = null;
      render(); return;
    }
    if (d.nuMeal) { nu.meal = d.nuMeal; render(); return; }
    if (d.nuDrop) { nu.draft.items.splice(+d.nuDrop, 1); render(); return; }
    if (d.nuSize) { scaleItem(nu.draft.items[+b.closest("[data-nu-i]").dataset.nuI], +d.nuSize); render(); return; }
    if (d.nuAgain) {
      const x = nu.rows.find(r => r.id === d.nuAgain);
      if (x) { nu.draft = { items: [fromRow(x)], source: x.source }; render(); }
      return;
    }
    if (d.nuEdit) {
      const x = nu.rows.find(r => r.id === d.nuEdit);
      if (!x || nu.busy) return;
      nu.meal = x.meal;
      nu.draft = { items: [fromRow(x)], source: x.source, editId: x.id };
      render();
      $("#nu-draft").scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (b.id === "btn-nu-goal") { nu.openGoal = true; render(); $("#form-nu-goal").scrollIntoView({ behavior: "smooth", block: "center" }); $("#form-nu-goal").goal.focus({ preventScroll: true }); return; }
    if (b.id === "btn-nu-photo") { photo.click(); return; }
    if (b.id === "btn-nu-scan") { openScanner(); return; }
    if (b.id === "btn-nu-manual") { nu.draft = { items: [item({ name: nu.text.trim().slice(0, 120), factor: 0.9, drink: false })], source: "manuell" }; render(); return; }
    if (b.id === "btn-nu-cancel") { nu.draft = null; render(); return; }
    if (b.id === "btn-nu-save") { saveDraft(); return; }
    if (b.id === "btn-nu-delete") {
      const id = nu.draft.editId, hadDrink = drinkOf(nu.rows.find(x => x.id === id) || {});
      b.disabled = true;
      const { error } = await sb.from("health_meals").delete().eq("id", id);
      if (error) { b.disabled = false; toast(hint(error), true); return; }
      nu.rows = nu.rows.filter(x => x.id !== id);
      nu.draft = null;
      toast("Gelöscht.");
      render();
      if (hadDrink) PP.drinksChanged(); else PP.modules.health.refreshTile();
    }
  });

  box().addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    if (f.id === "form-nu") {
      const text = f.text.value.trim();
      if (text.length < 2) { toast("Bitte eintragen, was du gegessen hast.", true); return; }
      byText(text);
      return;
    }
    if (f.id === "form-nu-goal") PP.withBusy(f, async () => {
      const v = f.goal.value.trim() ? Math.round(Number(f.goal.value)) : null;
      if (v != null && !(v >= GOAL_MIN && v <= GOAL_MAX)) throw new Error(`Das Ziel muss zwischen ${int(GOAL_MIN)} und ${int(GOAL_MAX)} kcal liegen.`);
      const { error } = await sb.from("health_goals").upsert({ user_id: me(), kcal_goal: v }, { onConflict: "user_id" });
      if (error) throw new Error(hint(error));
      nu.goal = v; nu.openGoal = false;
      toast(v ? `Kalorienziel: ${int(v)} kcal pro Tag.` : "Ohne Kalorienziel gespeichert.");
      render();
    });
  });

  // ---------- Barcode-Scanner ----------
  const sc = { stream: null, timer: null, run: 0 };
  let detector = null;

  async function getDetector() {
    if (detector) return detector;
    if (!window.BarcodeDetectionAPI) await new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = "/vendor/barcode/barcode-detector.js";
      s.onload = res; s.onerror = () => { s.remove(); rej(new Error("Der Scanner konnte nicht geladen werden.")); };
      document.head.appendChild(s);
    });
    window.BarcodeDetectionAPI.prepareZXingModule({ overrides: { locateFile: (p, prefix) => (p.endsWith(".wasm") ? "/vendor/barcode/zxing_reader.wasm" : prefix + p) } });
    return detector = new window.BarcodeDetectionAPI.BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e"] });
  }

  function closeScanner() {
    sc.run++;
    clearTimeout(sc.timer);
    if (sc.stream) sc.stream.getTracks().forEach(t => t.stop());
    sc.stream = null;
    $("#nu-video").srcObject = null;
    $("#nu-scan").hidden = true;
  }

  async function openScanner() {
    const run = ++sc.run, msg = $("#nu-scan-msg"), video = $("#nu-video");
    $("#form-nu-code").reset();
    msg.textContent = "Kamera wird gestartet …";
    $("#nu-scan").hidden = false;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("Keine Kamera verfügbar.");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (run !== sc.run) { stream.getTracks().forEach(t => t.stop()); return; }
      sc.stream = stream;
      video.srcObject = stream;
      await video.play();
      const det = await getDetector();
      if (run !== sc.run) return;
      msg.textContent = "Barcode ins Bild halten";
      const tick = async () => {
        if (run !== sc.run) return;
        try {
          const hit = video.readyState >= 2 ? (await det.detect(video))[0] : null;
          if (run !== sc.run) return;
          if (hit && /^\d{8,14}$/.test(hit.rawValue)) { closeScanner(); byBarcode(hit.rawValue); return; }
        } catch (err) {
          if (run !== sc.run) return;
          console.warn("Scanner:", err);
          msg.textContent = "Der Scanner läuft hier nicht. Bitte die Nummer unten eintippen.";
          return;
        }
        sc.timer = setTimeout(tick, 180);
      };
      tick();
    } catch (err) {
      if (run !== sc.run) return;
      console.warn("Kamera:", err);
      msg.textContent = err.name === "NotAllowedError" ? "Die Kamera ist nicht erlaubt. Bitte freigeben oder die Nummer unten eintippen." : "Die Kamera lässt sich nicht starten. Bitte die Nummer unten eintippen.";
    }
  }

  $("#btn-nu-scan-close").addEventListener("click", closeScanner);
  $("#form-nu-code").addEventListener("submit", e => {
    e.preventDefault();
    const code = e.target.code.value.replace(/\D/g, "");
    if (code.length < 8 || code.length > 14) { $("#nu-scan-msg").textContent = "Die Nummer unter dem Barcode hat 8 bis 14 Ziffern."; return; }
    closeScanner();
    byBarcode(code);
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && !$("#nu-scan").hidden) closeScanner(); });

  // ---------- Schnittstelle für die Kachel Gesundheit ----------
  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!nu.ready) nu.error = hint(err); }
    // Nicht neu zeichnen, während jemand gerade etwas eintippt oder prüft
    if (!nu.draft && !nu.busy && !box().contains(document.activeElement)) render();
  }
  PP.nutrition = {
    enter() { nu.active = true; nu.day = nu.lastDay = today(); nu.meal = mealNow(); render(); reload(); },
    leave() { nu.active = false; nu.run++; nu.busy = ""; nu.draft = null; closeScanner(); },
    resume() {
      if (!nu.active) return;
      if (nu.lastDay && nu.lastDay !== today() && !nu.draft) { nu.day = today(); nu.meal = mealNow(); }
      nu.lastDay = today();
      reload();
    },
    // Vom Trinkziel: Getränk mit Kalorien eintragen, liefert die Kennung für die Verknüpfung
    async addDrinkMeal({ day, name, ml, kcal }) {
      const id = crypto.randomUUID();
      const { error } = await sb.from("health_meals").insert({ id, day, meal: "snack", name, grams: ml, kcal: Math.round(kcal), source: "getraenk" });
      if (error) throw error;
      return id;
    },
    changed: reload,
    // Für die Kachel: heute gegessen und bis zum Tagesziel frei (free = null ohne Ziel)
    async todayStatus() {
      const [m, g] = await Promise.all([
        sb.from("health_meals").select("kcal").eq("user_id", me()).eq("day", today()),
        sb.from("health_goals").select("kcal_goal").eq("user_id", me()).maybeSingle()
      ]);
      if (m.error || !m.data) return { kcal: null, free: null };
      const kcal = sum(m.data), goal = g.error || !g.data ? null : g.data.kcal_goal;
      return { kcal, free: goal ? goal - kcal : null };
    },
    reset() { this.leave(); nu.rows = []; nu.goal = null; nu.ready = false; nu.error = ""; nu.text = ""; nu.openGoal = false; box().innerHTML = ""; }
  };
})();
