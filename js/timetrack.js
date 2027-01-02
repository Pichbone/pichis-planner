// =========================================================
// Pichis Planner – Zeiterfassung (nur für die eigene Person)
// Tätigkeiten mit Start/Stop messen, Summen nach Gruppen.
// Es läuft immer höchstens eine Zeit; ein neuer Start beendet die vorige.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError } = PP;

  const ICONS = ["⏱️", "💼", "🎹", "🎧", "💿", "🎚️", "💻", "📞", "📝", "📖", "🏋️", "🧹", "🔧", "🚗", "🪴", "🎓"];
  const GROUPS = ["Arbeit", "Musikprojekt", "DJ"];
  const NO_GROUP = "Ohne Gruppe";
  const MODES = [["day", "Tag"], ["week", "Woche"], ["month", "Monat"], ["year", "Jahr"]];
  const LIST = 30;            // so viele Einträge zeigt die Liste zunächst
  const LONG = 12 * 3600e3;   // ab dann nachfragen, ob das Stoppen vergessen wurde

  const fresh = () => ({ ready: false, error: "", acts: [], today: [], rows: [], mode: "week", anchor: new Date(), edit: null, entry: null, all: false, run: 0, busy: false });
  const zt = { active: false, timer: null, minute: 0, ...fresh() };

  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const act = id => zt.acts.find(a => a.id === id);
  const groupOf = a => (a && a.group_name) || NO_GROUP;
  const running = () => zt.today.find(e => !e.ended_at);
  const hint = err => (/time_(activities|entries)/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Zeiterfassung“ in Supabase ausführen." : translateError(err));

  // ---------- Rechnen ----------
  function dur(ms) {
    const m = Math.floor(ms / 60000), h = Math.floor(m / 60);
    if (m < 1) return ms > 0 ? "unter 1 Min" : "0 Min";
    return h ? `${h} Std${m % 60 ? ` ${m % 60} Min` : ""}` : `${m} Min`;
  }
  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  }
  // Anteil eines Eintrags innerhalb von [from, to); läuft er noch, zählt er bis jetzt
  function within(e, from, to) {
    const a = Math.max(+new Date(e.started_at), +from), b = Math.min(e.ended_at ? +new Date(e.ended_at) : Date.now(), +to);
    return Math.max(0, b - a);
  }
  const sum = (list, from, to) => list.reduce((n, e) => n + within(e, from, to), 0);

  // Zeitraum als Ortszeit, damit auch Tage mit Zeitumstellung stimmen
  function range(mode, anchor) {
    const y = anchor.getFullYear(), m = anchor.getMonth(), d = anchor.getDate();
    if (mode === "day") return { from: new Date(y, m, d), to: new Date(y, m, d + 1) };
    if (mode === "month") return { from: new Date(y, m, 1), to: new Date(y, m + 1, 1) };
    if (mode === "year") return { from: new Date(y, 0, 1), to: new Date(y + 1, 0, 1) };
    const mon = d - (anchor.getDay() + 6) % 7;
    return { from: new Date(y, m, mon), to: new Date(y, m, mon + 7) };
  }
  const current = () => range(zt.mode, zt.anchor);
  const todayRange = () => range("day", new Date());

  function rangeLabel() {
    const { from, to } = current(), last = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 1);
    const f = (d, o) => d.toLocaleDateString("de-DE", o);
    if (zt.mode === "day") return dayLabel(isoDay(from));
    if (zt.mode === "month") return f(from, { month: "long", year: "numeric" });
    if (zt.mode === "year") return String(from.getFullYear());
    return `${f(from, { day: "numeric", month: "short" })} – ${f(last, { day: "numeric", month: "short" })}`;
  }
  function dayLabel(iso) {
    const n = new Date();
    if (iso === isoDay(n)) return "Heute";
    if (iso === isoDay(new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1))) return "Gestern";
    return new Date(iso + "T12:00:00").toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "short" });
  }

  // ---------- Daten ----------
  async function entries(from, to) {
    const out = [];
    // Supabase liefert höchstens 1000 Zeilen auf einmal
    for (let n = 0; ; n += 1000) {
      const { data, error } = await sb.from("time_entries").select("id, activity_id, started_at, ended_at").eq("user_id", me())
        .lt("started_at", to.toISOString()).or(`ended_at.is.null,ended_at.gt."${from.toISOString()}"`)
        .order("started_at", { ascending: false }).order("id").range(n, n + 999);
      if (error) throw error;
      out.push(...data);
      if (data.length < 1000) return out;
    }
  }
  async function load() {
    const uid = me(), run = ++zt.run, t = todayRange(), r = current();
    const [a, today, rows] = await Promise.all([
      sb.from("time_activities").select("*").eq("user_id", uid).order("created_at"),
      entries(t.from, t.to),
      zt.active ? entries(r.from, r.to) : zt.rows
    ]);
    if (a.error) throw a.error;
    if (run !== zt.run || uid !== me()) return;
    Object.assign(zt, { acts: a.data, today, rows, ready: true, error: "" });
    tick();
  }
  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!zt.ready) zt.error = hint(err); else toast(hint(err), true); }
    render(); paintTile();
  }

  // Ende nie vor dem Start, falls die Uhren zweier Geräte abweichen
  async function finish(e, now) {
    const end = new Date(Math.max(+now, +new Date(e.started_at)));
    const { error } = await sb.from("time_entries").update({ ended_at: end.toISOString() }).eq("id", e.id).is("ended_at", null);
    if (error) throw error;
  }
  async function act1(fn) {
    if (zt.busy) return;
    zt.busy = true;
    try { await fn(); } catch (err) { console.error(err); toast(err && err.code === "23505" ? "Auf einem anderen Gerät wurde gerade schon gestartet." : hint(err), true); }
    zt.busy = false;
    await reload();
  }
  const start = a => act1(async () => {
    const now = new Date();
    // Läuft vielleicht schon etwas auf einem anderen Gerät? Deshalb frisch nachsehen.
    const { data, error } = await sb.from("time_entries").select("id, activity_id, started_at").eq("user_id", me()).is("ended_at", null);
    if (error) throw error;
    if (data.some(e => e.activity_id === a.id)) return;
    for (const e of data) await finish(e, now);
    const ins = await sb.from("time_entries").insert({ user_id: me(), activity_id: a.id, started_at: now.toISOString() });
    if (ins.error) throw ins.error;
  });
  const stop = () => act1(async () => {
    const e = running(), now = new Date();
    if (!e) return;
    await finish(e, now);
    toast(`Gestoppt: ${(act(e.activity_id) || {}).name || "Zeit"}, ${dur(Math.max(0, now - new Date(e.started_at)))}`);
  });

  // ---------- Darstellung ----------
  const SVG = d => `<svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">${d}</svg>`;
  const PLAY = SVG(`<path d="M5 2.8v12.4c0 .8.9 1.2 1.5.8l9-6.2c.6-.4.6-1.2 0-1.6l-9-6.2C5.9 1.6 5 2 5 2.8z"/>`);
  const STOP = SVG(`<rect x="3.5" y="3.5" width="11" height="11" rx="2"/>`);

  // Nach Gruppen ordnen: eigene Gruppen alphabetisch, „Ohne Gruppe“ zuletzt
  function byGroup(acts) {
    const m = new Map();
    acts.forEach(a => { const g = groupOf(a); m.has(g) ? m.get(g).push(a) : m.set(g, [a]); });
    return [...m].sort((a, b) => (a[0] === NO_GROUP) - (b[0] === NO_GROUP) || a[0].localeCompare(b[0], "de"));
  }

  function heroHtml() {
    const e = running();
    if (!e) return "";
    const a = act(e.activity_id) || { name: "Tätigkeit", icon: "⏱️" }, s = new Date(e.started_at), ms = Date.now() - s;
    const since = `seit ${isoDay(s) === isoDay(new Date()) ? "" : dayLabel(isoDay(s)) + ", "}${hm(s)} Uhr`;
    return `<section class="zt-hero"><span>${escapeHtml(`${a.icon} ${a.name}`)}${a.group_name ? ` · ${escapeHtml(a.group_name)}` : ""}</span>
      <strong class="zt-clock" id="zt-clock" role="timer" aria-live="off">${clock(ms)}</strong><p>${escapeHtml(since)}</p>
      ${ms > LONG ? `<p>Läuft schon ziemlich lange. Stoppen vergessen?</p>` : ""}
      <div class="zt-hero-btns"><button type="button" class="btn zt-stop" data-zt-stop>${STOP} Stop</button><button type="button" class="btn zt-fix" data-zt-entry="${e.id}">Zeiten ändern</button></div></section>`;
  }

  function actRow(a) {
    const on = (running() || {}).activity_id === a.id, t = todayRange(), name = escapeHtml(a.name);
    const ms = sum(zt.today.filter(e => e.activity_id === a.id), t.from, t.to);
    return `<li class="zt-act${on ? " on" : ""}">
      <button type="button" class="zt-go" ${on ? "data-zt-stop" : `data-zt-start="${a.id}"`} aria-label="${name} ${on ? "stoppen" : "starten"}">
        <span class="zt-icon" aria-hidden="true">${escapeHtml(a.icon)}</span>
        <span class="zt-text"><span class="zt-name">${name}</span><span class="muted small">${ms ? `heute ${dur(ms)}` : "heute noch nichts"}</span></span>
        <span class="zt-knob" aria-hidden="true">${on ? STOP : PLAY}</span></button>
      <button type="button" class="icon-btn small" data-zt-edit="${a.id}" aria-label="${name} bearbeiten">✎</button></li>`;
  }

  function actsHtml() {
    const run = running(), shown = zt.acts.filter(a => !a.archived || (run && run.activity_id === a.id)), hidden = zt.acts.filter(a => !shown.includes(a));
    if (!zt.acts.length) return zt.edit ? "" : `<p class="muted cal-empty">Noch keine Tätigkeiten. Leg zum Beispiel „Mixing“ in der Gruppe „Musikprojekt“ an, danach genügt ein Tipp auf Start.</p>`;
    return byGroup(shown).map(([g, l]) => `<h3 class="cat-title">${escapeHtml(g)}</h3><ul class="zt-list">${l.map(actRow).join("")}</ul>`).join("") +
      (hidden.length ? `<details class="zt-hidden"><summary class="muted small">Ausgeblendet (${hidden.length})</summary><ul class="zt-list">${hidden.map(actRow).join("")}</ul></details>` : "");
  }

  function sumsHtml() {
    const { from, to } = current(), total = sum(zt.rows, from, to), pct = ms => (total ? Math.round(ms / total * 100) : 0);
    const per = a => sum(zt.rows.filter(e => e.activity_id === a.id), from, to);
    const groups = byGroup(zt.acts).map(([g, l]) => {
      const items = l.map(a => ({ a, ms: per(a) })).filter(x => x.ms > 0).sort((x, y) => y.ms - x.ms);
      return { g, items, ms: items.reduce((n, x) => n + x.ms, 0) };
    }).filter(x => x.ms > 0).sort((x, y) => y.ms - x.ms);
    if (!groups.length) return `<p class="muted cal-empty">In diesem Zeitraum ist nichts erfasst.</p>`;
    return `<div class="card zt-sums"><div class="zt-total"><span>Gesamt</span><strong>${dur(total)}</strong></div>
      ${groups.map(x => `<div class="zt-grp"><div class="zt-line"><strong>${escapeHtml(x.g)}</strong><span><strong>${dur(x.ms)}</strong> <span class="muted small">${pct(x.ms)} %</span></span></div>
        <div class="zt-bar"><span style="width:${Math.max(1, pct(x.ms))}%"></span></div>
        ${x.items.map(i => `<div class="zt-line zt-sub"><span>${escapeHtml(`${i.a.icon} ${i.a.name}`)}</span><span>${dur(i.ms)}</span></div>`).join("")}</div>`).join("")}</div>`;
  }

  function entriesHtml() {
    const { from, to } = current(), list = zt.rows.filter(e => within(e, from, to) > 0 || !e.ended_at), show = zt.all ? list : list.slice(0, LIST);
    // Über Mitternacht: am ersten Tag innerhalb des Zeitraums einsortieren
    const dayOf = e => isoDay(new Date(Math.max(+new Date(e.started_at), +from)));
    const days = [...new Set(show.map(dayOf))];
    return `<h3 class="cal-sub">Einträge</h3>` + days.map(d => `<h3 class="cat-title">${dayLabel(d)}</h3><ul class="bu-list">${show.filter(e => dayOf(e) === d).map(e => {
      const a = act(e.activity_id) || { name: "Tätigkeit", icon: "⏱️" }, s = new Date(e.started_at), x = e.ended_at && new Date(e.ended_at);
      const day = o => (isoDay(o) === d ? "" : o.toLocaleDateString("de-DE", { day: "numeric", month: "numeric" }) + " ");
      return `<li><button type="button" data-zt-entry="${e.id}"><span>${escapeHtml(`${a.icon} ${a.name}`)}<br><span class="muted small">${day(s)}${hm(s)} – ${x ? day(x) + hm(x) : "läuft"}</span></span><strong>${dur(within(e, from, to))}</strong></button></li>`;
    }).join("")}</ul>`).join("") +
      (list.length > show.length ? `<button type="button" class="btn btn-secondary zt-more" data-zt-all>Alle ${list.length} Einträge zeigen</button>` : "");
  }

  function actForm() {
    const e = zt.edit, icons = ICONS.includes(e.icon) ? ICONS : [e.icon, ...ICONS];
    const groups = [...new Set([...GROUPS, ...zt.acts.map(a => a.group_name).filter(Boolean)])];
    return `<form id="form-zt" class="card form rt-form" autocomplete="off">
      <h3>${e.id ? "Tätigkeit ändern" : "Neue Tätigkeit"}</h3>
      <label>Name <input type="text" name="name" maxlength="60" required value="${escapeHtml(e.name)}" placeholder="z. B. Mixing"></label>
      <label>Gruppe <input type="text" name="group" maxlength="40" value="${escapeHtml(e.group_name)}" placeholder="Auswählen oder eigene eintippen"></label>
      <div class="rt-ideas">${groups.map(g => `<button type="button" class="chip" data-zt-group="${escapeHtml(g)}">${escapeHtml(g)}</button>`).join("")}</div>
      <div class="rt-icons" role="group" aria-label="Symbol">${icons.map(x => `<button type="button" class="rt-ic${x === e.icon ? " on" : ""}" data-zt-icon="${escapeHtml(x)}" aria-pressed="${x === e.icon}">${escapeHtml(x)}</button>`).join("")}</div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Speichern</button><button type="button" class="btn btn-secondary" data-zt-cancel>Abbrechen</button>
        ${e.id ? `<button type="button" class="link" data-zt-archive>${e.archived ? "Einblenden" : "Ausblenden"}</button><button type="button" class="link danger-link" data-zt-del>Löschen</button>` : ""}</div>
      ${e.id ? `<p class="muted small">Ausblenden nimmt die Tätigkeit aus der Liste, ihre Zeiten zählen weiter mit.</p>` : ""}
    </form>`;
  }

  function entryForm() {
    const e = zt.entry, s = new Date(e.started_at), x = e.ended_at ? new Date(e.ended_at) : null, now = new Date();
    const opts = zt.acts.filter(a => !a.archived || a.id === e.activity_id);
    return `<form id="form-zt-entry" class="card form rt-form" autocomplete="off">
      <h3>${e.id ? "Zeit ändern" : "Zeit nachtragen"}</h3>
      <label>Tätigkeit <select name="activity" required>${opts.map(a => `<option value="${a.id}"${a.id === e.activity_id ? " selected" : ""}>${escapeHtml(`${a.icon} ${a.name}${a.group_name ? ` (${a.group_name})` : ""}`)}</option>`).join("")}</select></label>
      <div class="form-row form-row-even"><label>Beginn <input type="date" name="d1" required max="${isoDay(now)}" value="${isoDay(s)}"></label><label>um <input type="time" name="t1" required value="${hm(s)}"></label></div>
      <div class="form-row form-row-even"><label>Ende <input type="date" name="d2" ${e.id && !x ? "" : "required"} max="${isoDay(now)}" value="${x ? isoDay(x) : ""}"></label><label>um <input type="time" name="t2" ${e.id && !x ? "" : "required"} value="${x ? hm(x) : ""}"></label></div>
      ${e.id && !x ? `<p class="muted small">Ohne Ende läuft die Zeit weiter.</p>` : ""}
      <div class="btn-row"><button type="submit" class="btn btn-primary">Speichern</button><button type="button" class="btn btn-secondary" data-zt-cancel>Abbrechen</button>
        ${e.id ? `<button type="button" class="link danger-link" data-zt-del-entry>Löschen</button>` : ""}</div></form>`;
  }

  // Formulare nur bei Bedarf neu zeichnen, damit Eingaben beim Nachladen stehen bleiben
  function renderForm(scroll) {
    if (!zt.active) return;
    $("#zt-form").innerHTML = zt.edit ? actForm() : zt.entry ? entryForm() : "";
    render();
    if (scroll) $("#zt-form").scrollIntoView({ block: "center", behavior: "smooth" });
  }
  function renderSums() {
    $("#zt-range").textContent = rangeLabel();
    $("#btn-zt-next").disabled = current().to > new Date();
    $("#zt-modes").innerHTML = MODES.map(([k, l]) => `<button type="button" class="chip${k === zt.mode ? " active" : ""}" data-zt-mode="${k}" aria-pressed="${k === zt.mode}">${l}</button>`).join("");
    $("#zt-sums").innerHTML = sumsHtml();
    $("#zt-entries").innerHTML = zt.rows.length ? entriesHtml() : "";
  }
  function render() {
    if (!zt.active) return;
    const open = !!(zt.edit || zt.entry);
    $("#zt-actions").hidden = open || !zt.ready;
    $("#btn-zt-add").hidden = !zt.acts.length;
    $("#zt-over").hidden = !zt.ready || !zt.acts.length;
    $("#zt-hero").innerHTML = zt.ready ? heroHtml() : "";
    if (!zt.ready) { $("#zt-acts").innerHTML = `<p class="muted cal-empty">${escapeHtml(zt.error || "Zeiten werden geladen …")}</p>`; return; }
    const det = $("#zt-acts .zt-hidden"), wasOpen = !!(det && det.open);
    $("#zt-acts").innerHTML = actsHtml();
    if (wasOpen && $("#zt-acts .zt-hidden")) $("#zt-acts .zt-hidden").open = true;
    renderSums();
  }

  // Laufende Uhr: jede Sekunde die Anzeige, jede Minute die Summen
  function tick() {
    const on = !!running();
    if (on && !zt.timer) zt.timer = setInterval(step, 1000);
    if (!on && zt.timer) { clearInterval(zt.timer); zt.timer = null; }
  }
  function step() {
    const e = running();
    if (!e) { tick(); return; }
    if (document.hidden) return;
    const ms = Date.now() - new Date(e.started_at), el = $("#zt-clock");
    if (zt.active && el) el.textContent = clock(ms);
    const m = Math.floor(ms / 60000);
    if (m !== zt.minute) { zt.minute = m; if (!zt.busy) render(); paintTile(); }
  }

  // ---------- Bedienung ----------
  $("#btn-zt-new").addEventListener("click", () => { zt.entry = null; zt.edit = { id: null, name: "", icon: "⏱️", group_name: "" }; renderForm(true); });
  $("#btn-zt-add").addEventListener("click", () => {
    const end = new Date(), a = zt.acts.find(x => !x.archived) || zt.acts[0];
    end.setSeconds(0, 0);
    zt.edit = null; zt.entry = { id: null, activity_id: a.id, started_at: new Date(end - 3600e3).toISOString(), ended_at: end.toISOString() };
    renderForm(true);
  });
  function shift(n) {
    const { from } = current(), y = from.getFullYear(), m = from.getMonth(), d = from.getDate();
    zt.anchor = zt.mode === "day" ? new Date(y, m, d + n) : zt.mode === "week" ? new Date(y, m, d + 7 * n) : zt.mode === "month" ? new Date(y, m + n, 1) : new Date(y + n, 0, 1);
    switchRange();
  }
  function switchRange() { zt.all = false; zt.rows = []; renderSums(); $("#zt-sums").innerHTML = `<p class="muted cal-empty">Wird geladen …</p>`; reload(); }
  $("#btn-zt-prev").addEventListener("click", () => shift(-1));
  $("#btn-zt-next").addEventListener("click", () => shift(1));

  // Unveränderte Uhrzeit behält ihre Sekunden
  function moment(d, t, old) {
    if (old && isoDay(new Date(old)) === d && hm(new Date(old)) === t) return new Date(old);
    return new Date(`${d}T${t}:00`);
  }

  $("#view-timetrack").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      if (f.id === "form-zt") {
        const x = zt.edit, row = { name: f.elements.name.value.trim(), group_name: f.elements.group.value.trim(), icon: x.icon };
        if (!row.name) throw new Error("Bitte einen Namen eintragen.");
        // „dj“ und „DJ“ sollen dieselbe Gruppe sein
        const same = [...zt.acts.filter(a => a.id !== x.id).map(a => a.group_name), ...GROUPS].find(g => g && g.toLowerCase() === row.group_name.toLowerCase());
        if (same) row.group_name = same;
        const { error } = await (x.id ? sb.from("time_activities").update(row).eq("id", x.id) : sb.from("time_activities").insert({ ...row, user_id: me() }));
        if (error) throw new Error(hint(error));
        zt.edit = null;
      } else if (f.id === "form-zt-entry") {
        const x = zt.entry, v = f.elements, now = Date.now();
        if (!v.d2.value !== !v.t2.value) throw new Error("Bitte beim Ende Tag und Uhrzeit eintragen.");
        const s = moment(v.d1.value, v.t1.value, x.started_at), end = v.d2.value ? moment(v.d2.value, v.t2.value, x.ended_at) : null;
        if (isNaN(s) || (end && isNaN(end))) throw new Error("Bitte Datum und Uhrzeit prüfen.");
        if (+s > now || (end && +end > now)) throw new Error("Die Zeit darf nicht in der Zukunft liegen.");
        if (end && end <= s) throw new Error("Das Ende muss nach dem Beginn liegen.");
        const row = { activity_id: v.activity.value, started_at: s.toISOString(), ended_at: end ? end.toISOString() : null };
        const { error } = await (x.id ? sb.from("time_entries").update(row).eq("id", x.id) : sb.from("time_entries").insert({ ...row, user_id: me() }));
        if (error) throw new Error(hint(error));
        zt.entry = null;
      } else return;
      toast("Gespeichert.");
      renderForm();
      await reload();
    });
  });

  $("#view-timetrack").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    if ("ztStop" in d) { stop(); return; }
    if (d.ztStart) { const a = act(d.ztStart); if (a) start(a); return; }
    if (d.ztMode) { zt.mode = d.ztMode; zt.anchor = new Date(); switchRange(); return; }
    if ("ztAll" in d) { zt.all = true; renderSums(); return; }
    if ("ztCancel" in d) { zt.edit = zt.entry = null; renderForm(); return; }
    if (d.ztEdit) { const a = act(d.ztEdit); if (a) { zt.entry = null; zt.edit = { ...a }; renderForm(true); } return; }
    if (d.ztEntry) { const x = [...zt.rows, ...zt.today].find(y => y.id === d.ztEntry); if (x) { zt.edit = null; zt.entry = { ...x }; renderForm(true); } return; }
    if (d.ztGroup) { $("#form-zt").elements.group.value = d.ztGroup; return; }
    if (d.ztIcon) {
      zt.edit.icon = d.ztIcon;
      $("#form-zt").querySelectorAll("[data-zt-icon]").forEach(x => { const on = x === b; x.classList.toggle("on", on); x.setAttribute("aria-pressed", on); });
      return;
    }
    let q = null;
    if ("ztArchive" in d) q = sb.from("time_activities").update({ archived: !zt.edit.archived }).eq("id", zt.edit.id);
    if ("ztDel" in d) {
      if (!confirm(`„${zt.edit.name}“ mit allen erfassten Zeiten löschen? Die Zeiten fehlen dann auch in den Summen.`)) return;
      q = sb.from("time_activities").delete().eq("id", zt.edit.id);
    }
    if ("ztDelEntry" in d) {
      if (!confirm("Diesen Zeiteintrag löschen?")) return;
      q = sb.from("time_entries").delete().eq("id", zt.entry.id);
    }
    if (!q) return;
    const { error } = await q;
    if (error) { toast(hint(error), true); return; }
    zt.edit = zt.entry = null;
    renderForm();
    reload();
  });

  // ---------- Modul ----------
  function paintTile() {
    const el = $("#tile-zt-status");
    if (!el) return;
    const e = zt.ready && running(), t = todayRange(), ms = zt.ready ? sum(zt.today, t.from, t.to) : 0;
    $(".tile-time").classList.toggle("is-running", !!e);
    el.textContent = e ? `▶ ${(act(e.activity_id) || {}).name || "Läuft"} · ${dur(Date.now() - new Date(e.started_at))}` : ms ? `Heute ${dur(ms)}` : "Start / Stop";
  }
  async function refreshTile() {
    if (!state.session) return;
    try { await load(); } catch (err) { console.warn("Zeiterfassung:", err); }
    paintTile();
  }

  PP.modules.timetrack = {
    enter() { zt.active = true; zt.edit = zt.entry = null; zt.anchor = new Date(); zt.all = false; zt.rows = []; renderForm(); reload(); },
    leave() { zt.active = false; zt.edit = zt.entry = null; },
    resume() { if (zt.active) reload(); else refreshTile(); },
    refreshTile,
    reset() { const run = zt.run + 1; Object.assign(zt, fresh(), { active: false, run }); tick(); paintTile(); }
  };
})();
