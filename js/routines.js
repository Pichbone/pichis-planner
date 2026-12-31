// =========================================================
// Pichis Planner – Routinen (nur für die eigene Person)
// Gewohnheiten an festen Tagen oder x-mal pro Woche abhaken, mit Serie.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError } = PP;

  const WD = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
  const ALL = [1, 2, 3, 4, 5, 6, 7];
  const HISTORY = 180;   // so viele Tage zurück werden für die Serie geladen
  const ICONS = ["✅", "📖", "🏋️", "🚶", "🧘", "🧹", "🗣️", "🎧", "✍️", "🌙", "🪴", "🎹", "🚴", "💊", "☎️", "🐶"];
  const IDEAS = [
    { icon: "📖", name: "Lesen", days: ALL },
    { icon: "🏋️", name: "Fitness", per_week: 3 },
    { icon: "🚶", name: "Spazieren gehen", days: ALL },
    { icon: "🧘", name: "Entspannen", days: ALL },
    { icon: "🎧", name: "Musik machen", per_week: 2 },
    { icon: "🧹", name: "Aufräumen", days: [6] },
    { icon: "🗣️", name: "Sprache lernen", days: [1, 2, 3, 4, 5] },
    { icon: "🌙", name: "Handy weglegen", days: ALL }
  ];

  const rt = { active: false, ready: false, error: "", rows: [], done: new Map(), edit: null, busy: new Set() };
  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoDay(new Date());
  const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return isoDay(d); };
  const wday = iso => (new Date(iso + "T12:00:00").getDay() + 6) % 7 + 1;   // 1 = Montag
  const monday = iso => addDays(iso, 1 - wday(iso));
  const hint = err => (/routine/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Routinen“ in Supabase ausführen." : translateError(err));

  // ---------- Auswertung ----------
  const isDone = (r, day) => !!rt.done.get(r.id) && rt.done.get(r.id).has(day);
  const weekCount = (r, mon) => ALL.filter((_, i) => isDone(r, addDays(mon, i))).length;
  const weekGoalMet = r => !!r.per_week && weekCount(r, monday(today())) >= r.per_week;
  // Heute dran? Erledigtes bleibt sichtbar, damit man es zurücknehmen kann
  const isDue = r => isDone(r, today()) || (r.per_week ? !weekGoalMet(r) : r.days.includes(wday(today())));

  // Serie: geschaffte geplante Tage (bzw. Wochen) hintereinander. Heute zählt erst als verpasst, wenn der Tag um ist.
  function streak(r) {
    const t = today(), first = addDays(t, -HISTORY);
    let n = 0;
    if (r.per_week) {
      for (let mon = monday(t); mon >= first; mon = addDays(mon, -7)) {
        if (weekCount(r, mon) >= r.per_week) n++;
        else if (mon !== monday(t)) break;
      }
      return n;
    }
    for (let d = t; d >= first; d = addDays(d, -1)) {
      if (!r.days.includes(wday(d))) continue;
      if (isDone(r, d)) n++;
      else if (d !== t) break;
    }
    return n;
  }

  function planText(r) {
    if (r.per_week) return `${weekCount(r, monday(today()))} von ${r.per_week} diese Woche`;
    const k = [...r.days].sort().join("");
    return k === "1234567" ? "täglich" : k === "12345" ? "Mo–Fr" : k === "67" ? "am Wochenende" : [...r.days].sort().map(d => WD[d - 1]).join(", ");
  }
  function streakText(r) {
    const n = streak(r);
    return n < 2 ? "" : ` · 🔥 ${n} ${r.per_week ? "Wochen" : r.days.length === 7 ? "Tage" : "Mal"} in Folge`;
  }

  // ---------- Daten ----------
  async function load() {
    const uid = me();
    const { data, error } = await sb.from("routines").select("*").eq("user_id", uid).order("created_at");
    if (error) throw error;
    const done = new Map(data.map(r => [r.id, new Set()]));
    // Supabase liefert höchstens 1000 Zeilen auf einmal
    for (let from = 0; ; from += 1000) {
      const c = await sb.from("routine_checks").select("routine_id, day").eq("user_id", uid).gte("day", addDays(today(), -HISTORY - 7))
        .order("day", { ascending: false }).order("routine_id").range(from, from + 999);
      if (c.error) throw c.error;
      c.data.forEach(x => done.has(x.routine_id) && done.get(x.routine_id).add(x.day));
      if (c.data.length < 1000) break;
    }
    if (uid !== me()) return;
    rt.rows = data; rt.done = done; rt.ready = true; rt.error = "";
  }

  async function toggle(r, day) {
    const key = r.id + day, set = rt.done.get(r.id);
    if (rt.busy.has(key) || day > today()) return;
    rt.busy.add(key);
    const on = !set.has(day);
    on ? set.add(day) : set.delete(day);
    render(); refreshTile();
    const { error } = on
      ? await sb.from("routine_checks").upsert({ routine_id: r.id, user_id: me(), day }, { onConflict: "routine_id,day", ignoreDuplicates: true })
      : await sb.from("routine_checks").delete().eq("routine_id", r.id).eq("day", day);
    rt.busy.delete(key);
    if (error) {
      on ? set.delete(day) : set.add(day);
      render(); refreshTile();
      toast(hint(error), true);
      return;
    }
    if (on && day === today()) {
      const due = rt.rows.filter(isDue);
      if (due.every(x => isDone(x, day))) toast("🎉 Alle Routinen für heute geschafft!");
    }
  }

  // ---------- Darstellung ----------
  const CHECK = `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7.5l3.2 3L12 3.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const dayName = d => new Date(d + "T12:00:00").toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });

  function card(r) {
    const t = today(), done = isDone(r, t), name = escapeHtml(r.name);
    const week = Array.from({ length: 7 }, (_, i) => addDays(t, i - 6));
    return `<li class="rt-card${done ? " done" : ""}" data-rt="${r.id}">
      <div class="rt-top">
        <button type="button" class="rt-check" data-rt-day="${t}" aria-pressed="${done}" aria-label="${name} heute erledigt">${CHECK}</button>
        <span class="rt-icon" aria-hidden="true">${escapeHtml(r.icon)}</span>
        <span class="rt-text"><span class="rt-name">${name}</span><span class="muted small">${escapeHtml(planText(r) + streakText(r))}</span></span>
        <button type="button" class="icon-btn small" data-rt-edit aria-label="${name} bearbeiten">✎</button>
      </div>
      <div class="rt-week">${week.map(d => { const on = isDone(r, d);
        return `<button type="button" class="rt-day${on ? " on" : ""}${d === t ? " now" : ""}${!r.per_week && !r.days.includes(wday(d)) ? " off" : ""}" data-rt-day="${d}" aria-pressed="${on}" aria-label="${name}, ${escapeHtml(dayName(d))}">${WD[wday(d) - 1]}</button>`; }).join("")}</div>
    </li>`;
  }

  function form() {
    const e = rt.edit, icons = ICONS.includes(e.icon) ? ICONS : [e.icon, ...ICONS];
    return `<form id="form-rt" class="card form rt-form" autocomplete="off">
      <h3>${e.id ? "Routine ändern" : "Neue Routine"}</h3>
      ${e.id ? "" : `<div class="rt-ideas">${IDEAS.map((x, i) => `<button type="button" class="chip" data-rt-idea="${i}">${x.icon} ${x.name}</button>`).join("")}</div>`}
      <label>Name <input type="text" name="name" maxlength="60" required value="${escapeHtml(e.name)}" placeholder="z. B. 20 Minuten lesen"></label>
      <div class="rt-icons" role="group" aria-label="Symbol">${icons.map(x => `<button type="button" class="rt-ic${x === e.icon ? " on" : ""}" data-rt-icon="${escapeHtml(x)}" aria-pressed="${x === e.icon}">${escapeHtml(x)}</button>`).join("")}</div>
      <div class="rt-mode" role="group" aria-label="Wie oft">
        <button type="button" class="chip${e.per_week ? "" : " active"}" data-rt-mode="days" aria-pressed="${!e.per_week}">Feste Tage</button>
        <button type="button" class="chip${e.per_week ? " active" : ""}" data-rt-mode="week" aria-pressed="${!!e.per_week}">x-mal pro Woche</button></div>
      <div class="rt-pick" role="group" aria-label="${e.per_week ? "Anzahl pro Woche" : "Wochentage"}">${ALL.map(d => { const on = e.per_week ? e.per_week === d : e.days.includes(d);
        return `<button type="button" class="rt-day${on ? " on" : ""}" data-rt-pick="${d}" aria-pressed="${on}">${e.per_week ? d + "×" : WD[d - 1]}</button>`; }).join("")}</div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Speichern</button><button type="button" class="btn btn-secondary" data-rt-cancel>Abbrechen</button>
        ${e.id ? `<button type="button" class="link danger-link" data-rt-del>Löschen</button>` : ""}</div>
    </form>`;
  }

  function render() {
    if (!rt.active) return;
    $("#rt-form").innerHTML = rt.edit ? form() : "";
    const box = $("#rt-items");
    $("#btn-rt-new").hidden = !!rt.edit || !rt.ready;
    if (!rt.ready) { box.innerHTML = `<p class="muted cal-empty">${escapeHtml(rt.error || "Routinen werden geladen …")}</p>`; return; }
    if (!rt.rows.length) { box.innerHTML = rt.edit ? "" : `<p class="muted cal-empty">Noch keine Routinen. Leg zum Beispiel „Lesen“ oder „Fitness“ an und hake sie täglich ab.</p>`; return; }
    const due = rt.rows.filter(isDue), rest = rt.rows.filter(r => !isDue(r)), n = due.filter(r => isDone(r, today())).length;
    box.innerHTML = `${due.length ? `<div class="rt-sum"><strong>${n === due.length ? "🎉 Heute alles geschafft" : `Heute ${n} von ${due.length} erledigt`}</strong>
        <div class="hl-progress rt-progress"><span style="width:${Math.round(n / due.length * 100)}%"></span></div></div><ul class="rt-list">${due.map(card).join("")}</ul>` : `<p class="muted cal-empty">Heute steht keine Routine an.</p>`}
      ${rest.length ? `<h4 class="cal-sub">Heute frei</h4><ul class="rt-list rt-rest">${rest.map(card).join("")}</ul>` : ""}
      <p class="muted small rt-foot">Nur du siehst deine Routinen. Vergessen abzuhaken? Tippe unten in der Karte auf einen der letzten Tage.</p>`;
  }

  // Name aus dem Feld übernehmen, bevor das Formular neu gezeichnet wird
  const keepName = () => { const f = $("#form-rt"); if (f && rt.edit) rt.edit.name = f.elements.name.value; };

  // ---------- Bedienung ----------
  $("#btn-rt-new").addEventListener("click", () => { rt.edit = { id: null, name: "", icon: "✅", days: [...ALL], per_week: null }; render(); });

  $("#view-routines").addEventListener("submit", e => {
    if (e.target.id !== "form-rt") return;
    e.preventDefault();
    PP.withBusy(e.target, async () => {
      keepName();
      const x = rt.edit, row = { name: x.name.trim(), icon: x.icon, days: [...x.days].sort(), per_week: x.per_week };
      if (!row.name) throw new Error("Bitte einen Namen eintragen.");
      if (!row.days.length) throw new Error("Bitte mindestens einen Wochentag wählen.");
      const { data, error } = await (x.id ? sb.from("routines").update(row).eq("id", x.id) : sb.from("routines").insert({ ...row, user_id: me() })).select().single();
      if (error) throw new Error(hint(error));
      if (x.id) rt.rows = rt.rows.map(r => (r.id === data.id ? data : r));
      else { rt.rows.push(data); rt.done.set(data.id, new Set()); }
      rt.edit = null;
      toast("Gespeichert.");
      render(); refreshTile();
    });
  });

  $("#view-routines").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset, x = rt.edit;
    if (x) {
      if ("rtCancel" in d) { rt.edit = null; render(); return; }
      if (d.rtIdea) { const i = IDEAS[+d.rtIdea]; Object.assign(x, { name: i.name, icon: i.icon, days: [...(i.days || ALL)], per_week: i.per_week || null }); render(); return; }
      if (d.rtIcon) { keepName(); x.icon = d.rtIcon; render(); return; }
      if (d.rtMode) { keepName(); x.per_week = d.rtMode === "week" ? x.per_week || 3 : null; render(); return; }
      if (d.rtPick) {
        keepName();
        const n = +d.rtPick;
        if (x.per_week) x.per_week = n; else x.days = x.days.includes(n) ? x.days.filter(y => y !== n) : [...x.days, n];
        render(); return;
      }
      if ("rtDel" in d) {
        const r = rt.rows.find(y => y.id === x.id);
        if (!r || !confirm(`„${r.name}“ mit allen Häkchen löschen?`)) return;
        const { error } = await sb.from("routines").delete().eq("id", r.id);
        if (error) { toast(hint(error), true); return; }
        rt.rows = rt.rows.filter(y => y.id !== r.id); rt.done.delete(r.id); rt.edit = null;
        render(); refreshTile(); return;
      }
    }
    const el = b.closest("[data-rt]"), r = el && rt.rows.find(y => y.id === el.dataset.rt);
    if (!r) return;
    if ("rtEdit" in d) { rt.edit = { ...r, days: [...r.days] }; render(); $("#rt-form").scrollIntoView({ block: "center", behavior: "smooth" }); return; }
    if (d.rtDay) { keepName(); toggle(r, d.rtDay); }
  });

  // ---------- Erinnerung (verschickt die Funktion „digest“) ----------
  async function pushActive() {
    try { const reg = await navigator.serviceWorker.getRegistration(); return !!(reg && await reg.pushManager.getSubscription()); } catch { return false; }
  }
  async function renderPush() {
    const p = state.profile || {}, f = $("#form-rt-push"), info = $("#rt-push-hint");
    f.enabled.checked = !!p.routine_push;
    f.time.value = p.routine_push_time ? String(p.routine_push_time).slice(0, 5) : "20:00";
    $("#rt-push-time").hidden = !p.routine_push;
    const missing = !!p.routine_push && !(await pushActive());
    info.hidden = !missing;
    info.textContent = missing ? "Mitteilungen sind auf diesem Gerät noch nicht eingeschaltet – Personen-Symbol oben rechts → „Mitteilungen aufs Handy“." : "";
  }
  $("#form-rt-push").addEventListener("submit", e => e.preventDefault());
  $("#form-rt-push").addEventListener("change", async () => {
    const f = $("#form-rt-push"), time = f.time.value || "20:00", now = new Date();
    // Uhrzeit heute schon vorbei? Dann ab morgen erinnern.
    const upd = { routine_push: f.enabled.checked, routine_push_time: time, routine_push_last: time <= `${pad(now.getHours())}:${pad(now.getMinutes())}` ? today() : null };
    const { error } = await sb.from("profiles").update(upd).eq("id", me());
    if (error) toast(/routine_push/.test(error.message || "") ? "Bitte zuerst das SQL „Routinen-Erinnerung“ in Supabase ausführen." : translateError(error), true);
    else { Object.assign(state.profile, upd); toast(upd.routine_push ? `Erinnerung um ${time} Uhr, wenn noch etwas offen ist.` : "Erinnerung ausgeschaltet."); }
    renderPush();
  });

  // ---------- Modul ----------
  function paintTile() {
    const el = $("#tile-rt-status");
    if (!el) return;
    if (!rt.ready || !rt.rows.length) { el.textContent = "Gewohnheiten"; return; }
    const due = rt.rows.filter(isDue), n = due.filter(r => isDone(r, today())).length;
    el.textContent = !due.length ? "Heute frei" : n === due.length ? "✓ Alles geschafft" : `${n} von ${due.length} heute`;
  }
  // Auf der Startseite frisch laden, im Bereich selbst reicht der vorhandene Stand
  async function refreshTile() {
    if (!state.session) return;
    if (!rt.active) { try { await load(); } catch (err) { console.warn("Routinen:", err); } }
    paintTile();
  }
  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!rt.ready) rt.error = hint(err); else toast(hint(err), true); }
    keepName();
    render();
  }

  PP.modules.routines = {
    enter() { rt.active = true; rt.edit = null; render(); renderPush(); reload(); },
    leave() { rt.active = false; rt.edit = null; },
    resume() { if (rt.active) reload(); else refreshTile(); },
    refreshTile,
    reset() { rt.active = rt.ready = false; rt.rows = []; rt.done = new Map(); rt.edit = null; rt.error = ""; paintTile(); }
  };
})();
