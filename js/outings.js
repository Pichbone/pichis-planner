// =========================================================
// Pichis Planner – Ausflugsideen (gemeinsame Liste der Familie)
// Vorschlag fürs nächste Wochenende nach Wetter und freier Zeit im Kalender.
// Wetter: Open-Meteo, für den Ort aus der Konfiguration.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, memberName } = PP;

  const DUR = { kurz: ["1–2 Std.", 2], halb: ["Halber Tag", 4], tag: ["Ganzer Tag", 7], wochenende: ["Wochenende", 14] };
  const FILTERS = [["alle", "Alle"], ["regen", "☔ Bei Regen"], ["kurz", "1–2 Std."], ["halb", "Halber Tag"], ["tag", "Ganzer Tag"], ["wochenende", "Wochenende"], ["fertig", "✓ Gemacht"]];
  const PLACE = (PP.cfg && PP.cfg.WEATHER) || { name: "Bodenheim", lat: 49.9294, lon: 8.3117 };
  const FROM = 9, TO = 20;   // Tagesstunden, in denen ein Ausflug sinnvoll ist

  const ou = { active: false, ready: false, error: "", rows: [], filter: "alle", edit: null, days: null, shift: {}, planned: new Set(), loadingDays: false };
  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoDay(new Date());
  const hint = err => (/outings/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Ausflüge und Radiotitel“ in Supabase ausführen." : translateError(err));

  // ---------- Daten ----------
  async function load() {
    const { data, error } = await sb.from("outings").select("*").eq("household_id", state.household.id).order("created_at", { ascending: false }).limit(500);
    if (error) throw error;
    ou.rows = data; ou.ready = true; ou.error = "";
  }

  // Samstag und Sonntag des laufenden bzw. nächsten Wochenendes
  function weekend() {
    const d = new Date(); d.setHours(12, 0, 0, 0);
    const wd = d.getDay();
    if (wd === 0) return [isoDay(d)];
    d.setDate(d.getDate() + (6 - wd));
    const sat = isoDay(d); d.setDate(d.getDate() + 1);
    return [sat, isoDay(d)];
  }

  async function weather(days) {
    const q = new URLSearchParams({ latitude: PLACE.lat, longitude: PLACE.lon, daily: "weather_code,temperature_2m_max,precipitation_probability_max,precipitation_sum", timezone: "Europe/Berlin", forecast_days: "8" });
    const res = await fetch("https://api.open-meteo.com/v1/forecast?" + q);
    if (!res.ok) throw new Error("Wetter nicht erreichbar");
    const { daily: w } = await res.json();
    return Object.fromEntries(days.map(d => { const i = w.time.indexOf(d); return [d, i < 0 ? null : { code: w.weather_code[i], max: w.temperature_2m_max[i], prob: w.precipitation_probability_max[i] ?? 0, sum: w.precipitation_sum[i] ?? 0 }]; }));
  }
  const isWet = w => !!w && ((w.prob >= 50 && w.sum >= 1) || w.sum >= 4 || w.code >= 95);

  // Größte freie Lücke des Tages in Stunden, aus den Terminen mit Uhrzeit
  function freeHours(day, events) {
    const at = h => new Date(`${day}T${pad(h)}:00:00`).getTime();
    let from = at(FROM);
    const end = at(TO);
    if (day === today()) from = Math.max(from, Date.now());
    let best = 0;
    for (const [s, e] of events.filter(x => !x.all_day).map(x => [new Date(x.start).getTime(), new Date(x.end || x.start).getTime()]).filter(([s, e]) => e > from && s < end).sort((a, b) => a[0] - b[0])) {
      best = Math.max(best, s - from);
      from = Math.max(from, e);
    }
    return Math.max(0, best, end - from) / 36e5;
  }

  async function loadDays() {
    if (ou.loadingDays) return;
    ou.loadingDays = true;
    const days = weekend(), last = new Date(days[days.length - 1] + "T00:00:00"); last.setDate(last.getDate() + 1);
    const [w, ev] = await Promise.all([
      weather(days).catch(err => { console.warn("Ausflüge, Wetter:", err); return null; }),
      sb.functions.invoke("icloud", { body: { action: "events", start: new Date(days[0] + "T00:00:00").toISOString(), end: last.toISOString() } }).then(r => (r.error || !r.data ? null : r.data.events || [])).catch(() => null)
    ]);
    ou.loadingDays = false;
    ou.days = days.map(d => {
      const s = new Date(d + "T00:00:00"), e = new Date(s); e.setDate(e.getDate() + 1);
      const list = ev && ev.filter(x => new Date(x.start) < e && new Date(x.end || x.start) > s);
      // Ganztägig = nur ein Hinweis: Das kann ein Geburtstag sein oder ein Urlaub
      return { day: d, w: w && w[d], free: list ? freeHours(d, list) : null, allDay: list ? [...new Set(list.filter(x => x.all_day).map(x => x.title))] : [] };
    });
    render();
  }

  // Passende Ideen, beste zuerst: bei Regen nur Regentaugliches, sonst lieber draußen; lange Ausflüge zuerst
  function matches(d, all) {
    const cap = d.free == null ? 7 : d.free, wet = isWet(d.w);
    const both = all.length === 2 && all.every(x => x.free == null || x.free >= 7);
    return ou.rows.filter(x => !x.done_on && (!wet || x.rain_ok) && (x.duration === "wochenende" ? both && d === all[0] : DUR[x.duration][1] <= cap))
      .sort((a, b) => (wet ? 0 : a.rain_ok - b.rain_ok) || DUR[b.duration][1] - DUR[a.duration][1] || String(a.created_at).localeCompare(String(b.created_at)));
  }

  // ---------- Darstellung ----------
  const http = u => (/^https?:\/\//i.test(u || "") ? u : "");
  const meta = x => [x.place, DUR[x.duration][0], x.rain_ok ? "☔ auch bei Regen" : ""].filter(Boolean).map(escapeHtml).join(" · ");
  const maps = x => `https://maps.apple.com/?q=${encodeURIComponent([x.title, x.place].filter(Boolean).join(", "))}`;

  function suggestion() {
    if (!ou.rows.some(x => !x.done_on)) return "";
    if (!ou.days) return `<div class="card ou-sug"><h3>🧭 Fürs Wochenende</h3><p class="muted">Wetter und Kalender werden geladen …</p></div>`;
    const used = new Set();
    return `<div class="card ou-sug"><h3>🧭 Fürs Wochenende</h3>${ou.days.map(d => {
      const name = d.day === today() ? "Heute" : new Date(d.day + "T12:00:00").toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });
      const wx = d.w ? `${isWet(d.w) ? "🌧️ Regen" : d.w.prob >= 40 ? "🌦️ eher trocken" : "🌤️ trocken"}, ${Math.round(d.w.max)}°` : "Wetter unbekannt";
      const free = d.free == null ? "Kalender nicht geladen" : d.free < 2 ? "kaum Zeit" : `${Math.floor(d.free)} Std. am Stück frei`;
      const list = matches(d, ou.days), i = (ou.shift[d.day] || 0) % Math.max(1, list.length);
      const x = list.length ? list.slice(i).concat(list.slice(0, i)).find(y => !used.has(y.id)) || list[i] : null;
      if (x) used.add(x.id);
      return `<div class="ou-day"><p class="ou-dayh"><strong>${escapeHtml(name)}</strong> <span class="muted small">${wx} · ${free}</span></p>
        ${d.allDay.length ? `<p class="muted small">Ganztägig: ${escapeHtml(d.allDay.join(", "))}</p>` : ""}
        ${x ? `<p class="ou-pick">${escapeHtml(x.title)}<br><span class="muted small">${meta(x)}</span></p><div class="btn-row">
          ${ou.planned.has(x.id + d.day) ? `<span class="small ou-ok">✓ Im Kalender</span>` : `<button type="button" class="btn btn-small" data-ou-cal="${x.id}" data-day="${d.day}">📅 In den Kalender</button>`}
          ${list.length > 1 ? `<button type="button" class="link" data-ou-next="${d.day}">Andere Idee</button>` : ""}</div>`
        : `<p class="muted small">${d.free != null && d.free < 2 ? "An dem Tag ist schon viel los." : isWet(d.w) ? "Keine offene Idee für Regenwetter." : "Keine offene Idee passt in die freie Zeit."}</p>`}</div>`;
    }).join("")}<p class="muted small ou-src">Wetter für ${escapeHtml(PLACE.name)}, nicht für das Ziel. Daten: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a></p></div>`;
  }

  function card(x) {
    return `<li class="ou-card${x.done_on ? " is-done" : ""}" data-ou="${x.id}"><div class="ou-main"><span class="ou-title">${escapeHtml(x.title)}</span><span class="muted small">${meta(x)}</span>
        ${x.note ? `<span class="small ou-note">${escapeHtml(x.note)}</span>` : ""}
        <span class="muted small">${x.done_on ? `Gemacht am ${new Date(x.done_on + "T12:00:00").toLocaleDateString("de-DE")}` : `Idee von ${escapeHtml(x.created_by === me() ? "dir" : memberName(x.created_by) || "der Familie")}`}</span></div>
      <div class="lk-acts"><button type="button" class="link small" data-ou-do="done">${x.done_on ? "↩︎ Wieder offen" : "✓ Gemacht"}</button>
        ${http(x.url) ? `<a class="link small" href="${escapeHtml(x.url)}" target="_blank" rel="noopener noreferrer">Webseite</a>` : ""}
        <a class="link small" href="${escapeHtml(maps(x))}" target="_blank" rel="noopener">Karte</a>
        <button type="button" class="link small" data-ou-do="edit">Ändern</button></div></li>`;
  }

  function form() {
    const e = ou.edit;
    return `<form id="form-ou" class="card form" autocomplete="off"><h3>${e.id ? "Ausflug ändern" : "Neue Ausflugsidee"}</h3>
      <label>Was? <input type="text" name="title" maxlength="120" required value="${escapeHtml(e.title || "")}" placeholder="z. B. Zoo Frankfurt"></label>
      <label>Ort <input type="text" name="place" maxlength="160" value="${escapeHtml(e.place || "")}" placeholder="z. B. Frankfurt am Main"></label>
      <label>Wie lange? <select name="duration">${Object.entries(DUR).map(([k, v]) => `<option value="${k}"${k === (e.duration || "halb") ? " selected" : ""}>${v[0]}</option>`).join("")}</select></label>
      <label class="switch"><input type="checkbox" name="rain_ok"${e.rain_ok ? " checked" : ""}><span>☔ Geht auch bei Regen</span></label>
      <label>Webseite <input type="text" name="url" inputmode="url" autocapitalize="none" maxlength="1000" value="${escapeHtml(e.url || "")}" placeholder="https://…"></label>
      <label>Notiz <input type="text" name="note" maxlength="1000" value="${escapeHtml(e.note || "")}" placeholder="z. B. Karten vorher buchen"></label>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Speichern</button><button type="button" class="btn btn-secondary" data-ou-cancel>Abbrechen</button>
        ${e.id ? `<button type="button" class="link danger-link" data-ou-del>Löschen</button>` : ""}</div></form>`;
  }

  // Liste und Vorschlag; das Formular bleibt dabei unberührt, damit nichts Getipptes verloren geht
  function render() {
    if (!ou.active) return;
    $("#btn-ou-new").hidden = !!ou.edit || !ou.ready;
    const box = $("#ou-items");
    if (!ou.ready) { box.innerHTML = `<p class="muted cal-empty">${escapeHtml(ou.error || "Ausflugsideen werden geladen …")}</p>`; $("#ou-sug").innerHTML = ""; return; }
    $("#ou-sug").innerHTML = suggestion();
    const list = ou.rows.filter(x => (ou.filter === "fertig" ? x.done_on : !x.done_on && (ou.filter === "alle" || (ou.filter === "regen" ? x.rain_ok : x.duration === ou.filter))));
    box.innerHTML = `${ou.rows.length ? `<div class="chips">${FILTERS.map(([k, l]) => `<button type="button" class="chip${ou.filter === k ? " active" : ""}" data-ou-filter="${k}">${l}</button>`).join("")}</div>` : ""}
      ${list.length ? `<ul class="rt-list">${list.map(card).join("")}</ul>` : `<p class="muted cal-empty">${ou.rows.length ? "Hier ist noch nichts." : "Noch keine Ideen. Sammelt hier, was ihr unternehmen wollt. Am Wochenende schlägt die App etwas vor, das zu Wetter und freier Zeit passt."}</p>`}`;
  }
  function showForm(e) { ou.edit = e; $("#ou-form").innerHTML = e ? form() : ""; render(); if (e) $("#ou-form").scrollIntoView({ block: "nearest", behavior: "smooth" }); }

  async function patch(x, upd) {
    const { data, error } = await sb.from("outings").update(upd).eq("id", x.id).select().single();
    if (error) throw new Error(hint(error));
    ou.rows = ou.rows.map(y => (y.id === data.id ? data : y));
  }

  // ---------- Bedienung ----------
  $("#btn-ou-new").addEventListener("click", () => showForm({}));
  $("#view-outings").addEventListener("submit", e => {
    if (e.target.id !== "form-ou") return;
    e.preventDefault();
    const f = e.target, x = ou.edit;
    PP.withBusy(f, async () => {
      const raw = f.url.value.trim(), url = raw && !/^https?:\/\//i.test(raw) ? "https://" + raw : raw;
      if (url) { try { new URL(url); } catch { throw new Error("Die Webseite ist keine gültige Adresse."); } }
      const row = { title: f.title.value.trim(), place: f.place.value.trim(), duration: f.duration.value, rain_ok: f.rain_ok.checked, url, note: f.note.value.trim() };
      if (!row.title) throw new Error("Bitte eintragen, was ihr machen wollt.");
      if (x.id) await patch(x, row);
      else {
        const { data, error } = await sb.from("outings").insert({ ...row, household_id: state.household.id }).select().single();
        if (error) throw new Error(hint(error));
        ou.rows.unshift(data);
      }
      toast("Gespeichert.");
      showForm(null); paintTile();
    });
  });
  $("#view-outings").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    try {
      if (d.ouFilter) { ou.filter = d.ouFilter; render(); return; }
      if (d.ouNext) { ou.shift[d.ouNext] = (ou.shift[d.ouNext] || 0) + 1; render(); return; }
      if ("ouCancel" in d) { showForm(null); return; }
      if (d.ouCal) {
        const x = ou.rows.find(y => y.id === d.ouCal);
        b.disabled = true;
        try {
          const c = await PP.calendarQuick.calendars();
          if (!c.selected) throw new Error("Es ist noch kein eigener Kalender verbunden.");
          const cal = c.list.find(y => y.id === c.selected);
          if (!confirm(`„${x.title}“ ganztägig in den Kalender „${cal ? cal.name : ""}“ eintragen?`)) return;
          await PP.calendarQuick.create({ title: x.title, location: x.place, date: d.day }, c.selected);
          ou.planned.add(x.id + d.day);
          toast("Im Kalender eingetragen.");
          render();
        } finally { b.disabled = false; }
        return;
      }
      if ("ouDel" in d) {
        const x = ou.rows.find(y => y.id === ou.edit.id);
        if (!x || !confirm(`„${x.title}“ für alle löschen?`)) return;
        const { error } = await sb.from("outings").delete().eq("id", x.id);
        if (error) throw new Error(hint(error));
        ou.rows = ou.rows.filter(y => y !== x);
        showForm(null); paintTile(); return;
      }
      const el = b.closest("[data-ou]"), x = el && ou.rows.find(y => y.id === el.dataset.ou);
      if (!x) return;
      if (d.ouDo === "edit") showForm({ ...x });
      if (d.ouDo === "done") { await patch(x, { done_on: x.done_on ? null : today() }); toast(x.done_on ? "Wieder offen." : "Schön, dass ihr das gemacht habt!"); render(); paintTile(); }
    } catch (err) { console.error(err); toast(translateError(err), true); }
  });

  // ---------- Modul ----------
  function paintTile() {
    const n = ou.rows.filter(x => !x.done_on).length;
    $("#tile-ou-status").textContent = n ? `${n} ${n === 1 ? "Idee" : "Ideen"}` : "Ideen sammeln";
  }
  async function refreshTile() {
    if (!state.session || !state.household) return;
    const { count, error } = await sb.from("outings").select("id", { count: "exact", head: true }).eq("household_id", state.household.id).is("done_on", null);
    $("#tile-ou-status").textContent = error || !count ? "Ideen sammeln" : `${count} ${count === 1 ? "Idee" : "Ideen"}`;
  }
  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!ou.ready) ou.error = hint(err); else toast(hint(err), true); }
    render();
    if (ou.ready && ou.rows.some(x => !x.done_on)) loadDays();
  }
  PP.modules.outings = {
    enter() { ou.active = true; ou.days = null; showForm(null); reload(); },
    leave() { ou.active = false; ou.edit = null; },
    resume() { if (ou.active) reload(); else refreshTile(); },
    refreshTile,
    reset() { ou.active = ou.ready = false; ou.rows = []; ou.days = null; ou.edit = null; ou.error = ""; ou.shift = {}; ou.planned.clear(); }
  };
})();
