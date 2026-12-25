// =========================================================
// Pichis Planner – Notiz auswerten (KI)
// Diktierte oder getippte Notiz → Zusammenfassung, Aufgaben, Termine, Dokumente.
// Die KI schlägt nur vor: Angelegt wird erst, was angehakt und bestätigt ist.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, openSheet, closeSheets } = PP;

  const DOCS = { mail: ["✉️", "E-Mail"], brief: ["📄", "Brief"], nachricht: ["💬", "Nachricht"], seite: ["📖", "Wiki-Seite"] };
  const na = { note: null, data: null, cals: null, calError: "", run: 0, cache: new Map() };

  async function assist(body) {
    const { data, error } = await sb.functions.invoke("assist", { body });
    if (!error) return data;
    let msg = error.message;
    try {
      const raw = await error.context.text();
      try { msg = JSON.parse(raw).error || msg; } catch { if (raw) msg = raw.slice(0, 200); }
    } catch { /* keine Antwort */ }
    if (/Unbekannte Aktion/.test(msg)) msg = "Bitte zuerst den neuen Code der Funktion „assist“ in Supabase einsetzen.";
    throw new Error(msg);
  }

  // ---------- Merken an der Notiz (Spalte notes.ai) ----------
  const keyOf = n => { let h = 5381; for (const c of n.title + "|" + n.body) h = ((h * 33) ^ c.codePointAt(0)) >>> 0; return h.toString(36) + "-" + n.body.length; };
  const norm = t => String(t || "").toLowerCase().replace(/[^a-z0-9äöüß]+/g, " ").trim();

  function remember(note, d) {
    const ai = { v: 1, key: keyOf(note), at: d.at, summary: d.summary, title: d.title, sumDone: !!d.sumDone, tasks: d.tasks, events: d.events, docs: d.docs };
    note.ai = ai;
    na.cache.set(note.id, ai);
    // Ohne die Spalte gilt die Auswertung nur bis zum Neustart der App
    return sb.from("notes").update({ ai }).eq("id", note.id).then(({ error }) => {
      if (error) console.warn("Auswertung merken:", error.message);
      else PP.notes.setAi(note.id, ai);
    });
  }

  function stored(note) {
    const a = [na.cache.get(note.id), note.ai].filter(x => x && x.v === 1 && Array.isArray(x.tasks) && Array.isArray(x.events) && Array.isArray(x.docs))
      .sort((x, y) => String(y.at).localeCompare(String(x.at)))[0];
    return a ? JSON.parse(JSON.stringify(a)) : null;
  }

  // ---------- Auswerten ----------
  async function open(note, force) {
    const run = ++na.run;
    na.note = note;
    na.data = null;
    openSheet("sheet-note-ai");
    $("#na-save").hidden = true;
    const old = stored(note);
    try {
      let d;
      if (old && !force && old.key === keyOf(note)) d = old;
      else {
        $("#na-body").innerHTML = `<p class="muted cal-empty">✨ Notiz wird ausgewertet …</p>`;
        const r = await assist({ action: "note", title: note.title, text: note.body, members: state.members.map(m => m.name) });
        // Schon Angelegtes behalten und nicht noch einmal vorschlagen
        const doneT = old ? old.tasks.filter(x => x.done) : [], doneE = old ? old.events.filter(x => x.done) : [];
        const dupT = t => doneT.some(x => norm(x.orig || x.title) === norm(t.title) || norm(x.title) === norm(t.title));
        const dupE = e => doneE.some(x => (norm(x.orig || x.title) === norm(e.title) || norm(x.title) === norm(e.title)) && x.date === e.date);
        d = {
          at: new Date().toISOString(), summary: r.summary, title: r.title,
          tasks: [...doneT, ...r.tasks.filter(t => !dupT(t)).map(t => ({ ...t, orig: t.title, on: true }))],
          events: [...doneE, ...r.events.filter(e => !dupE(e)).map(e => ({ ...e, orig: e.title, on: true }))], docs: r.docs
        };
        remember(note, d);
        if (run !== na.run) return;
      }
      if (d.events.some(e => !e.done)) {
        try { d.cals = await PP.calendarQuick.calendars(); } catch (err) { d.calError = err.message; }
        if (run !== na.run) return;
        d.calId = d.cals && d.cals.selected;
        if (!d.cals || !d.cals.list.length) d.events.forEach(e => { e.on = false; });
      }
      na.data = d;
      render();
    } catch (err) {
      if (run !== na.run) return;
      $("#na-body").innerHTML = `<p class="muted cal-empty">${escapeHtml(translateError(err))}</p>`;
    }
  }

  // ---------- Darstellung ----------
  const members = sel => `<option value="">Alle</option>` + state.members.map(m => `<option value="${m.id}"${m.name === sel ? " selected" : ""}>${escapeHtml(m.name)}</option>`).join("");
  const check = (x, label) => `<input type="checkbox" data-f="on" ${x.on ? "checked" : ""} aria-label="${escapeHtml(label)} übernehmen">`;

  function taskRow(t, i) {
    if (t.done) return `<li class="na-item done">✓ ${escapeHtml(t.title)} – angelegt</li>`;
    return `<li class="na-item" data-kind="tasks" data-i="${i}">${check(t, t.title)}<div class="na-fields">
      <input type="text" data-f="title" maxlength="300" value="${escapeHtml(t.title)}" aria-label="Aufgabe">
      <div class="na-row"><input type="date" data-f="date" value="${escapeHtml(t.date)}" aria-label="Fällig am">
      ${na.note.is_private ? "" : `<select data-f="person" aria-label="Zuständig">${members(t.person)}</select>`}</div></div></li>`;
  }

  function eventRow(e, i) {
    if (e.done) return `<li class="na-item done">✓ ${escapeHtml(e.title)} – im Kalender</li>`;
    return `<li class="na-item" data-kind="events" data-i="${i}">${check(e, e.title)}<div class="na-fields">
      <input type="text" data-f="title" maxlength="300" value="${escapeHtml(e.title)}" aria-label="Termin">
      <div class="na-row"><input type="date" data-f="date" value="${escapeHtml(e.date)}" aria-label="Datum">
      <input type="time" data-f="start" value="${escapeHtml(e.start)}" aria-label="Beginn"><input type="time" data-f="end" value="${escapeHtml(e.end)}" aria-label="Ende"></div>
      <span class="muted small">${e.location ? "📍 " + escapeHtml(e.location) + " · " : ""}Ohne Uhrzeit = ganztägig</span></div></li>`;
  }

  function render() {
    const d = na.data;
    if (!d) return;
    const openEvents = d.events.some(e => !e.done);
    const calPick = !openEvents ? "" : d.cals && d.cals.list.length
      ? `<label class="na-cal">Kalender <select id="na-cal">${d.cals.list.map(c => `<option value="${c.id}"${c.id === d.calId ? " selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}</select></label>`
      : `<p class="muted small">${escapeHtml(d.calError || "Kein eigener iCloud-Kalender verbunden – Termine können noch nicht angelegt werden.")}</p>`;
    $("#na-body").innerHTML = `
      <p class="muted small na-at">Ausgewertet am ${new Date(d.at).toLocaleString("de-DE", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })} Uhr · <button type="button" class="link small" id="na-again">↻ Neu auswerten</button></p>
      <h3 class="sheet-sub">Zusammenfassung</h3>
      <div class="na-sum">${escapeHtml(d.summary)}</div>
      ${d.summary ? `<button type="button" class="btn btn-small" id="na-sum-add" ${d.sumDone ? "disabled" : ""}>${d.sumDone ? "✓ Steht in der Notiz" : "Oben in die Notiz einfügen"}</button>` : ""}
      ${d.tasks.length ? `<h3 class="sheet-sub">✅ Aufgaben</h3><ul class="na-list">${d.tasks.map(taskRow).join("")}</ul>` : ""}
      ${d.events.length ? `<h3 class="sheet-sub">📅 Termine</h3><ul class="na-list">${d.events.map(eventRow).join("")}</ul>${calPick}` : ""}
      ${d.docs.length ? `<h3 class="sheet-sub">📄 Dokumente</h3><ul class="na-list">${d.docs.map((x, i) => `<li class="na-item na-doc"><span>${DOCS[x.type][0]} <strong>${escapeHtml(x.title)}</strong> <span class="muted small">${DOCS[x.type][1]}</span></span>
        <button type="button" class="btn btn-small" data-na-doc="${i}">Entwerfen</button></li>`).join("")}</ul>` : ""}
      ${d.tasks.length || d.events.length || d.docs.length ? "" : `<p class="muted small">Keine Aufgaben, Termine oder Dokumente gefunden.</p>`}`;
    updateSave();
  }

  function updateSave() {
    const n = [...na.data.tasks, ...na.data.events].filter(x => x.on && !x.done).length;
    const b = $("#na-save");
    b.hidden = !n;
    b.textContent = n === 1 ? "1 Eintrag anlegen" : `${n} Einträge anlegen`;
  }

  $("#na-body").addEventListener("input", e => {
    if (e.target.id === "na-cal") { na.data.calId = e.target.value; return; }
    const li = e.target.closest("[data-kind]"), f = e.target.dataset.f;
    if (!li || !f) return;
    const x = na.data[li.dataset.kind][+li.dataset.i];
    if (f === "on") { x.on = e.target.checked; updateSave(); }
    else if (f === "person") { const m = state.members.find(y => y.id === e.target.value); x.person = m ? m.name : ""; }
    else x[f] = e.target.value;
  });

  // ---------- Anlegen ----------
  async function addTask(t) {
    const m = !na.note.is_private && state.members.find(x => x.name === t.person);
    const { data, error } = await sb.from("todos").insert({
      household_id: state.household.id, title: t.title.trim().slice(0, 300), notes: t.details || "",
      due_date: t.date || null, assigned_to: m ? m.id : null, is_private: !!na.note.is_private,
      ...(na.note.tag_ids && na.note.tag_ids.length ? { tag_ids: na.note.tag_ids } : {})
    }).select("id, assigned_to").single();
    if (error) throw error;
    if (data.assigned_to && data.assigned_to !== state.session.user.id && PP.notify) PP.notify.task(data.id);
  }

  $("#na-save").addEventListener("click", async () => {
    const d = na.data, note = na.note, btn = $("#na-save");
    const todo = [...d.tasks.map(x => [x, addTask]), ...d.events.map(x => [x, y => PP.calendarQuick.create(y, d.calId)])].filter(([x]) => x.on && !x.done);
    if (todo.some(([x]) => !x.title.trim())) { toast("Bitte überall einen Titel eintragen.", true); return; }
    if (d.events.some(x => x.on && !x.done && !x.date)) { toast("Bitte bei jedem Termin ein Datum eintragen.", true); return; }
    if (d.events.some(x => x.on && !x.done && !d.calId)) { toast("Für Termine fehlt ein eigener iCloud-Kalender.", true); return; }
    if (d.events.some(x => x.on && !x.done && x.start && x.end && x.end <= x.start)) { toast("Das Ende eines Termins liegt vor dem Beginn.", true); return; }
    btn.disabled = true;
    btn.textContent = "Wird angelegt …";
    let ok = 0, fail = "";
    for (const [x, fn] of todo) {
      try { await fn(x); x.done = true; ok++; } catch (err) { console.error(err); fail = fail || `„${x.title}“: ${translateError(err)}`; }
    }
    btn.disabled = false;
    if (ok) remember(note, d);
    if (na.data === d) render();
    if (PP.calendarRefreshExtras) PP.calendarRefreshExtras();
    toast(fail ? `${ok} angelegt. Nicht geklappt: ${fail}` : ok === 1 ? "1 Eintrag angelegt." : `${ok} Einträge angelegt.`, !!fail);
  });

  // Einfache Auszeichnung (#, -, **) in sicheres HTML für das Wiki
  function toHtml(text) {
    let html = "", list = false;
    const inline = s => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    for (const raw of String(text).split("\n")) {
      const line = raw.trim();
      const li = line.match(/^[-•*]\s+(.*)$/), h = line.match(/^(#{1,3})\s+(.*)$/);
      if (li) { if (!list) { html += "<ul>"; list = true; } html += `<li>${inline(li[1])}</li>`; continue; }
      if (list) { html += "</ul>"; list = false; }
      if (h) html += h[1].length < 3 ? `<h2>${inline(h[2])}</h2>` : `<h3>${inline(h[2])}</h3>`;
      else if (line) html += `<p>${inline(line)}</p>`;
    }
    return html + (list ? "</ul>" : "");
  }

  $("#na-body").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "na-again") { open(na.note, true); return; }
    if (b.id === "na-sum-add") {
      const d = na.data, n = na.note;
      b.disabled = true;
      try {
        const saved = await PP.notes.addSummary(n.id, d.summary, d.title);
        if (na.note === n) na.note = saved;
        d.sumDone = true;
        remember(saved, d);   // gilt damit auch für den ergänzten Text
        if (na.data === d) render();
        toast("Zusammenfassung in die Notiz übernommen.");
      } catch (err) { b.disabled = false; toast(translateError(err), true); }
      return;
    }
    if (b.dataset.naDoc === undefined) return;
    const x = na.data.docs[+b.dataset.naDoc], n = na.note;
    if (x.type !== "seite") {
      PP.compose({ type: x.type, recipient: x.recipient, points: [x.title, x.points].filter(Boolean).join("\n") });
      return;
    }
    const run = na.run;
    b.disabled = true; b.textContent = "✨ Schreibt …";
    try {
      const r = await assist({ action: "notedoc", title: x.title, points: x.points, text: n.body });
      if (run !== na.run || $("#sheet-note-ai").hidden) return;
      await PP.wikiNew({ title: r.title, html: toHtml(r.body), is_private: !!n.is_private });
    } catch (err) { toast(translateError(err), true); }
    finally { b.disabled = false; b.textContent = "Entwerfen"; }
  });

  $("#na-back").addEventListener("click", () => { if (na.note) PP.notes.open(na.note.id); else closeSheets(); });

  PP.noteAi = { open };
  PP.modules.noteai = { enter() {}, leave() {}, reset() { na.run++; na.note = na.data = null; na.cache.clear(); $("#na-body").innerHTML = ""; } };
})();
