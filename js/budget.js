// =========================================================
// Pichis Planner – Monatsbudget
// Zeitraum immer vom 15. bis zum 14. des Folgemonats.
// Tagesbudget = (Budget + alle Buchungen vor dem Tag) / restliche Tage inkl. heute.
// Erspartes (oder zu viel Ausgegebenes) verteilt sich so von selbst auf die übrigen Tage.
// Gerechnet wird in Cent, privat je Person.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError } = PP;

  const FIRST = 15;
  const bu = { active: false, ready: false, error: "", start: "", periods: [], entries: [], edit: null, setup: false, run: 0 };

  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoOf(new Date());
  const utc = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const diff = (a, b) => Math.round((utc(b) - utc(a)) / 864e5);
  const plus = (iso, n) => new Date(utc(iso) + n * 864e5).toISOString().slice(0, 10);
  const cents = v => Math.round(Number(v) * 100);
  const eur = c => (c / 100).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
  const signed = c => (c > 0 ? "+" : c < 0 ? "−" : "") + eur(Math.abs(c));
  const dShort = iso => new Date(iso + "T12:00:00").toLocaleDateString("de-DE", { day: "numeric", month: "short" });
  const dLong = iso => (iso === today() ? "Heute" : iso === plus(today(), -1) ? "Gestern" : new Date(iso + "T12:00:00").toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "short" }));
  const hint = err => (/budget_(periods|entries)/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Budget“ in Supabase ausführen." : translateError(err));

  // ---------- Zeitraum ----------
  function startOf(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return d >= FIRST ? `${y}-${pad(m)}-${FIRST}` : m === 1 ? `${y - 1}-12-${FIRST}` : `${y}-${pad(m - 1)}-${FIRST}`;
  }
  function move(start, n) {
    const [y, m] = start.split("-").map(Number), t = y * 12 + m - 1 + n;
    return `${Math.floor(t / 12)}-${pad(t % 12 + 1)}-${FIRST}`;
  }
  const lastOf = start => plus(move(start, 1), -1);

  // 1.234,56 · 12,5 · 12.50 · 1.200 → Cent
  function parseAmount(raw) {
    let t = String(raw || "").replace(/[\s€]/g, "");
    if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
    else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "");
    if (!/^\d+(\.\d{1,2})?$|^\.\d{1,2}$/.test(t)) return null;
    const c = Math.round(parseFloat(t) * 100);
    return c <= 9999999999 ? c : null;
  }

  // Tagesstand; Buchungen: [{ day, amount in Cent }]
  function calc(period, entries, day) {
    const last = lastOf(period.start_day), own = entries.filter(e => e.day >= period.begin_day && e.day <= last);
    const sum = f => own.filter(f).reduce((a, e) => a + e.cents, 0);
    const before = period.cents + sum(e => e.day < day), now = sum(e => e.day === day);
    const days = Math.max(1, diff(day, last) + 1);
    // Ist nichts mehr da, gibt es auch kein Tagesbudget (statt eines negativen)
    const daily = Math.max(0, Math.floor(before / days));
    const rest = before + now;
    return { daily, left: before > 0 ? daily + now : before + now, rest, days, booked: now, tomorrow: days > 1 ? Math.max(0, Math.floor(rest / (days - 1))) : null };
  }

  // ---------- Daten ----------
  async function load(start) {
    const [p, e] = await Promise.all([
      sb.from("budget_periods").select("*").eq("user_id", me()).order("start_day"),
      sb.from("budget_entries").select("*").eq("user_id", me()).gte("day", move(start, -1)).lte("day", lastOf(start)).order("created_at").limit(1000)
    ]);
    if (p.error) throw p.error;
    if (e.error) throw e.error;
    return { periods: p.data.map(x => ({ ...x, cents: cents(x.amount) })), entries: e.data.map(x => ({ ...x, cents: cents(x.amount) })) };
  }
  const periodOf = start => bu.periods.find(p => p.start_day === start);

  async function reload() {
    const run = ++bu.run, start = bu.start;
    try {
      const d = await load(start);
      if (run !== bu.run) return;
      Object.assign(bu, d, { ready: true, error: "" });
    } catch (err) {
      if (run !== bu.run) return;
      console.error(err);
      if (!bu.ready) bu.error = hint(err); else toast(hint(err), true);
    }
    // nicht dazwischenfunken, während jemand tippt
    if (!$("#bu-body").contains(document.activeElement) || !/INPUT/.test(document.activeElement.tagName)) render();
  }

  // ---------- Darstellung ----------
  function setupHtml(p) {
    const t = today(), cur = startOf(t) === bu.start, prev = periodOf(move(bu.start, -1));
    const from = p ? p.begin_day : cur && !prev ? t : bu.start, max = cur ? t : lastOf(bu.start);
    let carry = 0;
    if (!p && prev) carry = calc(prev, bu.entries, lastOf(prev.start_day)).rest;
    const val = p ? p.cents : prev ? prev.cents : null;
    return `<form id="form-bu-setup" class="card form" autocomplete="off">
      <h3>${p ? "Budget ändern" : "Wie viel hast du zur Verfügung?"}</h3>
      <label>Budget bis ${dShort(lastOf(bu.start))} (€) <input type="text" inputmode="decimal" name="amount" required placeholder="z. B. 600" value="${val == null ? "" : (val / 100).toFixed(2).replace(".", ",")}"></label>
      ${carry > 0 ? `<label class="nu-drink"><input type="checkbox" name="carry" value="${carry}"><span>Rest vom letzten Zeitraum dazurechnen (${eur(carry)})</span></label>` : ""}
      <label>Gerechnet ab <input type="date" name="begin" required min="${bu.start}" max="${max}" value="${from}"></label>
      <p class="muted small">${p ? "Gemeint ist der Betrag, mit dem du an diesem Tag gestartet bist, ohne die Buchungen seitdem." : "Trag ein, was ab diesem Tag noch da ist."} Es wird auf die Tage bis zum ${dShort(lastOf(bu.start))} verteilt.</p>
      <div class="btn-row"><button type="submit" class="btn btn-primary btn-small">${p ? "Speichern" : "Los geht’s"}</button>
        ${p ? `<button type="button" class="btn btn-small" data-bu="cancel-setup">Abbrechen</button><button type="button" class="link small danger-link" data-bu="del-period">Budget löschen</button>` : ""}</div></form>`;
  }

  function entryForm(p) {
    const e = bu.edit, last = lastOf(p.start_day), max = today() < last ? today() : last;
    return `<form id="form-bu" class="card form bu-form" autocomplete="off">
      ${e ? "<strong>Buchung ändern</strong>" : ""}
      <div class="form-row form-row-even"><label>Betrag (€) <input type="text" inputmode="decimal" name="amount" required placeholder="0,00" value="${e ? (Math.abs(e.cents) / 100).toFixed(2).replace(".", ",") : ""}"></label>
        <label>Tag <input type="date" name="day" required min="${p.begin_day}" max="${max}" value="${e ? e.day : max}"></label></div>
      <label>Wofür? <span class="hint">(optional)</span><input type="text" name="note" maxlength="120" placeholder="z. B. Bäcker" value="${e ? escapeHtml(e.note) : ""}"></label>
      <div class="bu-btns"><button type="submit" class="btn bu-minus${e && e.cents > 0 ? " off" : ""}" value="-1">− Ausgabe</button><button type="submit" class="btn bu-plus${e && e.cents < 0 ? " off" : ""}" value="1">+ Einnahme</button></div>
      ${e ? `<div class="btn-row"><button type="button" class="btn btn-small" data-bu="cancel-edit">Abbrechen</button><button type="button" class="link small danger-link" data-bu="del-entry">Löschen</button></div>` : ""}</form>`;
  }

  function render() {
    if (!bu.active) return;
    const t = today(), cur = startOf(t), last = lastOf(bu.start), p = periodOf(bu.start), box = $("#bu-body");
    $("#bu-range").textContent = `${dShort(bu.start)} – ${dShort(last)}`;
    $("#btn-bu-next").disabled = bu.start >= cur;
    $("#btn-bu-prev").disabled = !bu.periods.some(x => x.start_day < bu.start);
    if (!bu.ready) { box.innerHTML = `<p class="muted cal-empty">${escapeHtml(bu.error || "Wird geladen …")}</p>`; return; }
    if (!p) { box.innerHTML = bu.start === cur ? setupHtml(null) : `<p class="muted cal-empty">Für diesen Zeitraum gibt es kein Budget.</p>`; return; }

    const over = last < t, day = over ? last : t, c = calc(p, bu.entries, day);
    const own = bu.entries.filter(e => e.day >= p.begin_day && e.day <= last);
    const spent = -own.filter(e => e.cents < 0).reduce((a, e) => a + e.cents, 0), plusSum = own.filter(e => e.cents > 0).reduce((a, e) => a + e.cents, 0);
    const pct = c.daily > 0 ? Math.max(0, Math.min(100, Math.round(c.left / c.daily * 100))) : 0;
    const hero = over
      ? `<section class="bu-hero"><span>${c.rest >= 0 ? "Übrig geblieben" : "Überzogen"}</span><strong class="bu-big">${eur(Math.abs(c.rest))}</strong><p>Budget ${eur(p.cents)} · ausgegeben ${eur(spent)}${plusSum ? ` · dazu ${eur(plusSum)}` : ""}</p></section>`
      : `<section class="bu-hero${c.left < 0 ? " over" : ""}"><span>${c.rest < 0 ? "Budget überzogen" : c.left < 0 ? "Heute drüber" : "Heute noch übrig"}</span><strong class="bu-big">${eur(Math.abs(c.rest < 0 ? c.rest : c.left))}</strong>
          <span class="bu-bar"><span style="width:${pct}%"></span></span><p>Tagesbudget ${eur(c.daily)}${c.booked ? ` · heute gebucht ${signed(c.booked)}` : ""}</p></section>
        <div class="card bu-stats"><div><strong>${eur(c.rest)}</strong><span>noch im Budget</span></div><div><strong>${c.days}</strong><span>${c.days === 1 ? "Tag, der letzte" : "Tage mit heute"}</span></div>
          ${c.tomorrow == null ? "" : `<div><strong>${eur(c.tomorrow)}</strong><span>ab morgen pro Tag</span></div>`}</div>`;

    const days = [...new Set(own.map(e => e.day))].sort().reverse();
    box.innerHTML = hero + (bu.setup ? setupHtml(p) : "") + (over && !bu.edit ? "" : entryForm(p)) +
      (days.length ? days.map(d => { const l = own.filter(e => e.day === d).reverse(), k = calc(p, bu.entries, d);
        return `<h3 class="cat-title bu-day"><span>${dLong(d)}</span><span>${signed(k.booked)} · Budget ${eur(k.daily)}</span></h3><ul class="bu-list">${l.map(e => `<li><button type="button" data-bu-edit="${e.id}"><span>${escapeHtml(e.note || (e.cents < 0 ? "Ausgabe" : "Einnahme"))}</span><strong class="${e.cents > 0 ? "plus" : ""}">${signed(e.cents)}</strong></button></li>`).join("")}</ul>`; }).join("")
        : `<p class="muted cal-empty">Noch nichts gebucht.</p>`) +
      `<p class="muted small bu-foot">🔒 Nur für dich sichtbar. Budget ${eur(p.cents)}${p.begin_day > p.start_day ? ` ab ${dShort(p.begin_day)}` : ""} · <button type="button" class="link small" data-bu="setup">Ändern</button></p>`;
  }

  // ---------- Bedienung ----------
  function shift(n) { bu.start = move(bu.start, n); bu.edit = null; bu.setup = false; render(); reload(); }
  $("#btn-bu-prev").addEventListener("click", () => shift(-1));
  $("#btn-bu-next").addEventListener("click", () => shift(1));

  $("#bu-body").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    if (f.id === "form-bu-setup") PP.withBusy(f, async () => {
      let amount = parseAmount(f.amount.value);
      if (amount == null) throw new Error("Bitte einen Betrag eintragen, z. B. 600 oder 612,50.");
      if (f.carry && f.carry.checked) amount += +f.carry.value;
      const p = periodOf(bu.start), begin = f.begin.value;
      if (p && bu.entries.some(x => x.day >= p.begin_day && x.day < begin && x.day <= lastOf(bu.start)) &&
        !confirm("Vor diesem Tag gibt es schon Buchungen. Sie zählen dann nicht mehr mit. Trotzdem ändern?")) return;
      const row = { amount: (amount / 100).toFixed(2), begin_day: begin };
      const { data, error } = await (p ? sb.from("budget_periods").update(row).eq("id", p.id) : sb.from("budget_periods").insert({ ...row, start_day: bu.start })).select().single();
      if (error) throw new Error(hint(error));
      bu.periods = [...bu.periods.filter(x => x.id !== data.id), { ...data, cents: cents(data.amount) }];
      bu.setup = false;
      render(); refreshTile();
    });
    if (f.id === "form-bu") {
      const sign = e.submitter && e.submitter.value === "1" ? 1 : -1, btns = f.querySelectorAll(".bu-btns button");
      btns.forEach(b => { b.disabled = true; });
      (async () => {
        const amount = parseAmount(f.amount.value);
        if (!amount) throw new Error("Bitte einen Betrag eintragen, z. B. 4,50.");
        const row = { day: f.day.value, amount: (sign * amount / 100).toFixed(2), note: f.note.value.trim() }, old = bu.edit;
        const { data, error } = await (old ? sb.from("budget_entries").update(row).eq("id", old.id) : sb.from("budget_entries").insert(row)).select().single();
        if (error) throw new Error(hint(error));
        bu.entries = [...bu.entries.filter(x => x.id !== data.id), { ...data, cents: cents(data.amount) }];
        bu.edit = null;
        if (document.activeElement) document.activeElement.blur();
        render(); refreshTile();
        toast(old ? "Geändert." : `${signed(sign * amount)} gebucht.`);
      })().catch(err => { btns.forEach(b => { b.disabled = false; }); toast(translateError(err), true); });
    }
  });

  // Enter auf der Tastatur bucht beim Ändern in der bisherigen Richtung, sonst als Ausgabe
  $("#bu-body").addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.target.tagName !== "INPUT" || !e.target.closest("#form-bu") || !bu.edit || bu.edit.cents < 0) return;
    e.preventDefault();
    e.target.form.requestSubmit(e.target.form.querySelector(".bu-plus"));
  });

  $("#bu-body").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.buEdit) { bu.edit = bu.entries.find(x => x.id === b.dataset.buEdit) || null; render(); $("#form-bu").scrollIntoView({ behavior: "smooth", block: "center" }); return; }
    const act = b.dataset.bu;
    if (act === "setup") { bu.setup = true; render(); $("#form-bu-setup").scrollIntoView({ behavior: "smooth", block: "center" }); }
    if (act === "cancel-setup") { bu.setup = false; render(); }
    if (act === "cancel-edit") { bu.edit = null; render(); }
    if (act === "del-entry" || act === "del-period") {
      const entry = act === "del-entry", p = periodOf(bu.start), id = entry ? bu.edit.id : p.id;
      if (!confirm(entry ? "Diese Buchung löschen?" : "Das Budget für diesen Zeitraum löschen? Die Buchungen bleiben gespeichert.")) return;
      b.disabled = true;
      const { error } = await sb.from(entry ? "budget_entries" : "budget_periods").delete().eq("id", id);
      if (error) { b.disabled = false; toast(hint(error), true); return; }
      if (entry) { bu.entries = bu.entries.filter(x => x.id !== id); bu.edit = null; } else { bu.periods = bu.periods.filter(x => x.id !== id); bu.setup = false; }
      render(); refreshTile();
    }
  });

  async function refreshTile() {
    if (!state.session) return;
    const el = $("#tile-bu-status"), start = startOf(today());
    try {
      const d = await load(start), p = d.periods.find(x => x.start_day === start);
      if (!p) { el.textContent = "Budget festlegen"; return; }
      const c = calc(p, d.entries, today());
      el.textContent = c.rest < 0 ? `${eur(-c.rest)} überzogen` : c.left < 0 ? `Heute ${eur(-c.left)} drüber` : `Heute noch ${eur(c.left)}`;
    } catch { el.textContent = "15. bis 14."; }
  }

  PP.budget = { calc, startOf, move, lastOf, parseAmount };
  PP.modules.budget = {
    enter() { bu.active = true; bu.day = today(); bu.start = startOf(today()); bu.edit = null; bu.setup = false; render(); reload(); },
    leave() { bu.active = false; bu.run++; },
    resume() {
      if (!bu.active) { refreshTile(); return; }
      // Über Nacht offen geblieben: neuer Tag, vielleicht neuer Zeitraum
      if (bu.day !== today()) { bu.day = today(); if (!bu.edit && !bu.setup) bu.start = startOf(today()); }
      reload();
    },
    refreshTile,
    reset() { bu.active = bu.ready = false; bu.run++; bu.periods = []; bu.entries = []; bu.edit = null; bu.setup = false; bu.error = ""; $("#bu-body").innerHTML = ""; $("#tile-bu-status").textContent = "15. bis 14."; }
  };
})();
