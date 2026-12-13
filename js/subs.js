// =========================================================
// Pichis Planner – Abos & Verträge
// Kosten pro Monat/Jahr, Laufzeiten und Kündigungsfristen (mit
// Erinnerung als Aufgabe), wer nutzt/zahlt, Verknüpfung mit dem Archiv.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, storageGet, storageSet, memberName, openSheet, closeSheets } = PP;

  const CATS = [
    ["streaming", "📺", "Streaming & TV"], ["musik", "🎵", "Musik & Hörbücher"], ["software", "☁️", "Software & Cloud"],
    ["handy", "📱", "Handy & Internet"], ["versicherung", "🛡️", "Versicherungen"], ["energie", "⚡", "Strom, Gas & Wasser"],
    ["sport", "🏋️", "Sport & Fitness"], ["presse", "📰", "Zeitung & Magazine"], ["mitglied", "🎫", "Vereine & Mitgliedschaften"],
    ["finanzen", "🏦", "Bank & Finanzen"], ["mobil", "🚗", "Auto & Mobilität"], ["sonstiges", "📦", "Sonstiges"]
  ];
  const catOf = k => CATS.find(c => c[0] === k) || CATS[CATS.length - 1];
  const CYCLES = { "wöchentlich": 52 / 12, "monatlich": 1, "vierteljährlich": 1 / 3, "halbjährlich": 1 / 6, "jährlich": 1 / 12 };
  const CYCLE_MONTHS = { "monatlich": 1, "vierteljährlich": 3, "halbjährlich": 6, "jährlich": 12 };
  const CYCLE_SHORT = { "wöchentlich": "Woche", "monatlich": "Monat", "vierteljährlich": "Quartal", "halbjährlich": "Halbjahr", "jährlich": "Jahr" };

  const sx = { active: false, list: [], filter: storageGet("pp_subs_filter") || "", editId: null, docs: null, users: new Set() };
  const hid = () => state.household.id;
  const me = () => state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
  const today = () => iso(new Date());
  const addMonths = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth() + n, 1); x.setDate(Math.min(d.getDate(), new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate())); return x; };
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const daysTo = s => Math.round((parse(s) - parse(today())) / 864e5);
  const inDays = n => n < 0 ? `vor ${-n} Tag${n === -1 ? "" : "en"}` : n === 0 ? "heute" : n === 1 ? "morgen" : `in ${n} Tagen`;
  const fmt = s => parse(s).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" });
  const eur = v => Number(v).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
  const num = v => { const x = parseFloat(String(v ?? "").replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".")); return Number.isFinite(x) ? x : null; };

  function sqlHint(err) {
    const m = (err && err.message) || "";
    return /subscriptions|does not exist|schema cache/.test(m) ? "Bitte zuerst das SQL für die Tabelle subscriptions in Supabase ausführen." : translateError(err);
  }

  // ---------- Berechnungen ----------
  const monthly = s => +s.amount * (CYCLES[s.cycle] || 1);
  const ended = s => s.cancelled_on && s.cancelled_on < today();
  // nächste Verlängerung / Vertragsende (rollt bei automatischer Verlängerung weiter)
  function renewal(s) {
    if (!s.renews_on) return null;
    let d = parse(s.renews_on);
    const t = parse(today());
    for (let i = 0; d < t && s.term_months > 0 && i < 600; i++) d = addMonths(d, s.term_months);
    return iso(d);
  }
  // nächste noch erreichbare Kündigungsfrist und die Verlängerung, zu der sie gehört
  function cancelInfo(s) {
    let r = renewal(s);
    if (!r || !s.notice_count || !s.notice_unit) return null;
    const minus = d => s.notice_unit === "monate" ? addMonths(d, -s.notice_count) : addDays(d, -(s.notice_unit === "wochen" ? 7 : 1) * s.notice_count);
    let cb = iso(minus(parse(r)));
    for (let i = 0; cb < today() && s.term_months > 0 && i < 600; i++) { r = iso(addMonths(parse(r), s.term_months)); cb = iso(minus(parse(r))); }
    return { r, cb };
  }
  const cancelBy = s => { const c = cancelInfo(s); return c ? c.cb : null; };
  function nextPayment(s) {
    if (!s.next_payment) return null;
    let d = parse(s.next_payment);
    const t = parse(today());
    for (let i = 0; d < t && i < 2000; i++) d = s.cycle === "wöchentlich" ? addDays(d, 7) : addMonths(d, CYCLE_MONTHS[s.cycle] || 1);
    return iso(d);
  }
  const noticeText = s => !s.notice_count || !s.notice_unit ? "" :
    `${s.notice_count} ${s.notice_unit === "tage" ? (s.notice_count === 1 ? "Tag" : "Tage") : s.notice_unit === "wochen" ? (s.notice_count === 1 ? "Woche" : "Wochen") : (s.notice_count === 1 ? "Monat" : "Monate")}`;

  // ---------- Daten ----------
  async function load() {
    const { data, error } = await sb.from("subscriptions").select("*").eq("household_id", hid()).order("name");
    if (error) throw error;
    sx.list = data;
  }
  async function loadDocs() {
    if (sx.docs) return sx.docs;
    const [d, dl] = await Promise.all([
      sb.from("archive_docs").select("id, title, category, doc_date").eq("household_id", hid()).order("doc_date", { ascending: false }).limit(800),
      sb.from("archive_deadlines").select("id, doc_id, kind, title, due_date, renew_months, note, done").eq("household_id", hid()).in("kind", ["kuendigung", "vertragsende"])
    ]);
    sx.docs = { docs: d.error ? [] : d.data, deadlines: dl.error ? [] : dl.data };
    return sx.docs;
  }

  // Erinnerung an die Kündigungsfrist als Aufgabe (nur für eigene Einträge, damit nichts doppelt entsteht)
  async function syncReminder(s) {
    if (s.created_by !== me()) return;
    const cb = cancelBy(s);
    const want = s.remind && cb && !s.cancelled_on && daysTo(cb) >= 0;
    let todo = null;
    if (s.todo_id) {
      const { data } = await sb.from("todos").select("id, due_date, is_done, title").eq("id", s.todo_id).maybeSingle();
      todo = data;
    }
    if (!want) {
      if (todo && !todo.is_done) await sb.from("todos").delete().eq("id", todo.id);
      if (s.todo_id) { await sb.from("subscriptions").update({ todo_id: null }).eq("id", s.id); s.todo_id = null; }
      return;
    }
    const remindDay = addDays(parse(cb), -(s.remind_days || 14));
    const remindAt = new Date(Math.max(remindDay.getTime(), Date.now() + 6e4));
    if (remindDay.getTime() > Date.now()) remindAt.setHours(9, 0, 0, 0);
    const row = {
      title: `Kündigen? ${s.name} (bis ${parse(cb).toLocaleDateString("de-DE")})`.slice(0, 200),
      due_date: cb, remind_at: remindAt.toISOString(), remind_offset: null,
      assigned_to: s.payer_id || null, is_private: !!s.is_private
    };
    if (todo && !todo.is_done && todo.due_date === cb && todo.title === row.title) return;
    if (todo && !todo.is_done) {
      await sb.from("todos").update(row).eq("id", todo.id);
      return;
    }
    if (todo && todo.is_done && todo.due_date === cb) return;   // für diese Frist schon erledigt
    const { data, error } = await sb.from("todos").insert({ household_id: hid(), ...row, notes: "Automatisch aus „Abos & Verträge“." }).select("id").single();
    if (error) { console.warn("Abo-Erinnerung:", error); return; }
    await sb.from("subscriptions").update({ todo_id: data.id }).eq("id", s.id);
    s.todo_id = data.id;
  }
  const syncAll = () => Promise.all(sx.list.map(s => syncReminder(s).catch(err => console.warn(err))));

  // ---------- Anzeige ----------
  function avatars(ids) {
    return (ids || []).filter(id => memberName(id)).map(id => {
      const n = memberName(id);
      return `<span class="avatar avatar-sm" title="${escapeHtml(n)}">${escapeHtml(n.charAt(0).toUpperCase())}</span>`;
    }).join("");
  }

  function visible() {
    return sx.list.filter(s => {
      if (sx.filter === "ended") return !!s.cancelled_on;
      if (s.cancelled_on && ended(s)) return false;
      if (sx.filter && sx.filter !== "ended") return (s.user_ids || []).includes(sx.filter) || s.payer_id === sx.filter;
      return true;
    });
  }

  function row(s) {
    const c = catOf(s.category);
    const ci = cancelInfo(s), cb = ci && ci.cb, r = ci ? ci.r : renewal(s), np = nextPayment(s);
    const sub = [];
    sub.push(s.cycle === "monatlich" ? `${eur(s.amount)} / Monat` : `${eur(s.amount)} / ${CYCLE_SHORT[s.cycle]} · ≈ ${eur(monthly(s))} / Monat`);
    if (s.cancelled_on) sub.push(`<strong class="sx-end">gekündigt zum ${fmt(s.cancelled_on)}</strong>`);
    else if (cb && daysTo(cb) >= 0) { const n = daysTo(cb); sub.push(`kündbar bis ${fmt(cb)} <strong class="${n <= 30 ? "sx-soon" : ""}">(${inDays(n)})</strong>`); }
    else if (r) sub.push(`${s.term_months ? "verlängert sich" : "endet"} ${fmt(r)}`);
    if (np) sub.push(`nächste Zahlung ${fmt(np)}`);
    return `<li><button class="ar-doc sx-row${s.cancelled_on ? " sx-cancelled" : ""}" data-sub="${s.id}"><span class="ar-icon">${c[1]}</span>
      <span class="ar-main"><span class="ar-title">${escapeHtml(s.name)}${s.is_private ? " 🔒" : ""}${s.doc_id ? " 📄" : ""}${s.remind && cb && !s.cancelled_on ? " ⏰" : ""}</span>
      <span class="ar-sub">${sub.join(" · ")}</span></span>
      <span class="event-people">${avatars([...new Set([...(s.user_ids || []), ...(s.payer_id ? [s.payer_id] : [])])])}</span></button></li>`;
  }

  function render() {
    const box = $("#subs-body");
    if (!box) return;
    const active = sx.list.filter(s => !ended(s) && !s.cancelled_on);
    const counted = sx.list.filter(s => !ended(s));   // gekündigte zählen bis zum Ende mit
    const scope = sx.filter && sx.filter !== "ended" ? counted.filter(s => (s.user_ids || []).includes(sx.filter) || s.payer_id === sx.filter) : counted;
    const perMonth = scope.reduce((a, s) => a + monthly(s), 0);
    const byCat = new Map();
    for (const s of scope) byCat.set(s.category, (byCat.get(s.category) || 0) + monthly(s));
    const bars = [...byCat].sort((a, b) => b[1] - a[1]);
    const max = Math.max(...bars.map(b => b[1]), 1);
    const soon = active.map(s => ({ s, cb: cancelBy(s) })).filter(x => x.cb && daysTo(x.cb) >= 0 && daysTo(x.cb) <= 60).sort((a, b) => a.cb.localeCompare(b.cb));
    const members = state.members || [];

    $("#subs-chips").innerHTML = `<button class="chip${!sx.filter ? " active" : ""}" data-sub-filter="">Alle</button>` +
      (members.length > 1 ? members.map(m => `<button class="chip${sx.filter === m.id ? " active" : ""}" data-sub-filter="${m.id}">${escapeHtml(m.name)}</button>`).join("") : "") +
      `<button class="chip${sx.filter === "ended" ? " active" : ""}" data-sub-filter="ended">Gekündigt</button>`;

    if (!sx.list.length) {
      box.innerHTML = `<div class="empty"><div class="empty-icon">🔁</div><p><strong>Noch keine Abos oder Verträge.</strong></p>
        <p class="muted small">Trag Streaming, Handy, Versicherungen, Fitnessstudio &amp; Co. ein – die App rechnet die Kosten pro Monat und Jahr aus und erinnert dich rechtzeitig vor der Kündigungsfrist.</p>
        <div class="btn-row" style="justify-content:center"><button class="btn btn-primary" data-sub-new>＋ Abo / Vertrag</button><button class="btn" data-sub-import>📄 Aus dem Archiv</button></div></div>`;
      return;
    }
    const list = visible();
    const groups = new Map();
    for (const s of list) { if (!groups.has(s.category)) groups.set(s.category, []); groups.get(s.category).push(s); }
    box.innerHTML = `
      <section class="card sx-sum">
        <div class="sx-sum-head"><div><div class="car-big sx-big">${eur(perMonth)} <small>/ Monat</small></div>
          <p class="muted small">${eur(perMonth * 12)} im Jahr · ${scope.length} ${scope.length === 1 ? "Abo/Vertrag" : "Abos/Verträge"}${sx.filter && sx.filter !== "ended" ? ` · ${escapeHtml(memberName(sx.filter) || "")}` : ""}</p></div></div>
        ${bars.length ? `<ul class="car-bars">${bars.map(([k, v]) => { const c = catOf(k); return `<li><span class="car-bar-l">${c[1]} ${escapeHtml(c[2])}</span><span class="car-bar-v">${eur(v)}</span>
          <span class="car-bar"><span style="width:${Math.max(2, v / max * 100).toFixed(1)}%"></span></span></li>`; }).join("")}</ul>` : ""}
      </section>
      ${soon.length ? `<section class="card sx-soonbox"><h4 class="cal-sub">⏰ Demnächst kündbar</h4><ul class="sx-soonlist">${soon.map(x => `<li><button class="link" data-sub="${x.s.id}">${escapeHtml(x.s.name)}</button>
        <span class="muted small">bis ${fmt(x.cb)} · <strong class="${daysTo(x.cb) <= 14 ? "sx-soon" : ""}">${inDays(daysTo(x.cb))}</strong> · ${eur(monthly(x.s) * 12)} / Jahr</span></li>`).join("")}</ul></section>` : ""}
      <div class="btn-row sx-actions"><button class="btn btn-primary btn-small" data-sub-new>＋ Abo / Vertrag</button><button class="btn btn-small" data-sub-import>📄 Aus dem Archiv</button></div>
      ${list.length ? [...groups].sort((a, b) => catOf(a[0])[2].localeCompare(catOf(b[0])[2], "de")).map(([k, arr]) => `<h4 class="cal-sub">${catOf(k)[1]} ${escapeHtml(catOf(k)[2])} <span class="muted small">· ${eur(arr.filter(s => !ended(s)).reduce((a, s) => a + monthly(s), 0))} / Monat</span></h4>
        <ul class="ar-list">${arr.sort((a, b) => monthly(b) - monthly(a)).map(row).join("")}</ul>`).join("") : `<p class="muted small">Hier ist nichts.</p>`}`;
  }

  // ---------- Bearbeiten ----------
  function renderUsers() {
    $("#sub-users").innerHTML = (state.members || []).map(m => `<button type="button" class="chip${sx.users.has(m.id) ? " active" : ""}" data-sub-user="${m.id}">${escapeHtml(m.name)}</button>`).join("");
  }

  async function openEdit(id, preset) {
    const s = id ? sx.list.find(x => x.id === id) : null;
    sx.editId = id || null;
    const v = s || { name: "", category: "streaming", amount: "", cycle: "monatlich", next_payment: null, renews_on: null, term_months: 0, notice_count: null, notice_unit: "monate",
      remind: true, remind_days: 14, user_ids: [], payer_id: me(), customer_no: "", url: "", doc_id: null, note: "", cancelled_on: null, is_private: false, created_by: me(), ...(preset || {}) };
    const f = $("#form-sub");
    f.reset();
    f.sub_name.value = v.name;
    f.category.value = v.category;
    f.amount.value = v.amount !== "" && v.amount != null ? Number(v.amount).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "";
    f.cycle.value = v.cycle;
    f.next_payment.value = v.next_payment || "";
    f.renews_on.value = v.renews_on || "";
    f.term_months.value = String(v.term_months || 0);
    f.notice_count.value = v.notice_count || "";
    f.notice_unit.value = v.notice_unit || "monate";
    f.remind.checked = !!v.remind;
    f.remind_days.value = String(v.remind_days || 14);
    f.payer_id.innerHTML = `<option value="">–</option>` + (state.members || []).map(m => `<option value="${m.id}">${escapeHtml(m.name)}</option>`).join("");
    f.payer_id.value = v.payer_id || "";
    f.customer_no.value = v.customer_no || "";
    f.url.value = v.url || "";
    f.note.value = v.note || "";
    f.cancelled_on.value = v.cancelled_on || "";
    f.is_private.checked = !!v.is_private;
    f.is_private.disabled = !!s && s.created_by !== me();
    sx.users = new Set(v.user_ids || []);
    renderUsers();
    f.doc_id.innerHTML = `<option value="">– kein Dokument –</option>`;
    $("#sub-sheet-title").textContent = s ? s.name : "Neues Abo / Vertrag";
    $("#btn-sub-delete").hidden = !s;
    $("#btn-sub-doc").hidden = !v.doc_id;
    updateHint();
    openSheet("sheet-sub");
    f.parentElement.scrollTop = 0;
    if (!s && !preset && !matchMedia("(pointer: coarse)").matches) setTimeout(() => f.sub_name.focus(), 60);
    // Archiv-Dokumente nachladen (Verträge & Versicherungen zuerst)
    try {
      const { docs } = await loadDocs();
      const first = docs.filter(d => /vertr|versicher/i.test(d.category || ""));
      const rest = docs.filter(d => !first.includes(d));
      const opt = d => `<option value="${d.id}">${escapeHtml(d.title)}${d.doc_date ? ` (${fmt(d.doc_date)})` : ""}</option>`;
      f.doc_id.innerHTML = `<option value="">– kein Dokument –</option>` +
        (first.length ? `<optgroup label="Verträge & Versicherungen">${first.map(opt).join("")}</optgroup>` : "") +
        (rest.length ? `<optgroup label="Weitere Dokumente">${rest.map(opt).join("")}</optgroup>` : "");
      f.doc_id.value = v.doc_id || "";
    } catch { /* Archiv nicht da – egal */ }
  }

  // Live-Hinweis: kündbar bis …, Kosten pro Monat/Jahr
  function updateHint() {
    const f = $("#form-sub");
    const s = {
      amount: num(f.amount.value) || 0, cycle: f.cycle.value, renews_on: f.renews_on.value || null, term_months: +f.term_months.value || 0,
      notice_count: +f.notice_count.value || null, notice_unit: f.notice_unit.value
    };
    const parts = [];
    if (s.amount) parts.push(`≈ ${eur(monthly(s))} im Monat · ${eur(monthly(s) * 12)} im Jahr`);
    const ci = cancelInfo(s), cb = ci && ci.cb, r = ci ? ci.r : renewal(s);
    if (cb && daysTo(cb) >= 0) parts.push(`Kündbar bis <strong>${fmt(cb)}</strong> (${inDays(daysTo(cb))}), ${s.term_months ? "sonst Verlängerung" : "Vertragsende"} am ${fmt(r)}`);
    else if (r) parts.push(`${s.term_months ? "Nächste Verlängerung" : "Vertragsende"}: ${fmt(r)}`);
    $("#sub-hint").innerHTML = parts.join("<br>");
  }

  $("#form-sub").addEventListener("input", updateHint);
  $("#form-sub").addEventListener("change", updateHint);
  $("#sub-users").addEventListener("click", e => {
    const b = e.target.closest("[data-sub-user]");
    if (!b) return;
    const id = b.dataset.subUser;
    if (sx.users.has(id)) sx.users.delete(id); else sx.users.add(id);
    renderUsers();
  });
  $("#btn-sub-doc").addEventListener("click", () => {
    const id = $("#form-sub").doc_id.value;
    if (!id) return;
    closeSheets();
    PP.openLater("archive", { id }, "#/archiv");
  });
  $("#form-sub").doc_id.addEventListener("change", e => {
    $("#btn-sub-doc").hidden = !e.target.value;
    // Fristen aus dem Archiv übernehmen, wenn noch nichts eingetragen ist
    const f = $("#form-sub");
    if (!e.target.value || f.renews_on.value || !sx.docs) return;
    const dl = sx.docs.deadlines.filter(x => x.doc_id === e.target.value && !x.done);
    if (dl.length) {
      Object.entries(fromDeadline(dl[0])).forEach(([k, v]) => { const el = f.elements.namedItem(k); if (el && v != null && k !== "doc_id") el.value = String(v); });
      updateHint(); toast("Frist aus dem Archiv übernommen.");
    }
  });

  $("#form-sub").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      const amount = num(f.amount.value);
      const name = f.sub_name.value.trim().slice(0, 120);
      if (!name) throw new Error("Bitte einen Namen eingeben, z. B. „Netflix“.");
      if (amount == null || amount < 0) throw new Error("Bitte den Betrag eintragen, z. B. 13,99.");
      const nc = f.notice_count.value.trim() ? Math.round(num(f.notice_count.value)) : null;
      const url = f.url.value.trim();
      const row = {
        name, category: f.category.value, amount: Math.round(amount * 100) / 100, cycle: f.cycle.value,
        next_payment: f.next_payment.value || null, renews_on: f.renews_on.value || null, term_months: +f.term_months.value || 0,
        notice_count: nc && nc > 0 ? nc : null, notice_unit: nc && nc > 0 ? f.notice_unit.value : null,
        remind: f.remind.checked, remind_days: +f.remind_days.value || 14,
        user_ids: [...sx.users], payer_id: f.payer_id.value || null,
        customer_no: f.customer_no.value.trim().slice(0, 80), url: url && !/^https?:\/\//i.test(url) ? "https://" + url : url.slice(0, 300),
        doc_id: f.doc_id.value || null, note: f.note.value.trim().slice(0, 1000), cancelled_on: f.cancelled_on.value || null,
        updated_at: new Date().toISOString()
      };
      if (!f.is_private.disabled) row.is_private = f.is_private.checked;
      if (row.remind && !row.renews_on) row.remind = false;
      const q = sx.editId ? sb.from("subscriptions").update(row).eq("id", sx.editId) : sb.from("subscriptions").insert({ ...row, household_id: hid() });
      const { data, error } = await q.select().single();
      if (error) throw new Error(sqlHint(error));
      sx.list = [...sx.list.filter(x => x.id !== data.id), data];
      closeSheets(); render(); refreshTile();
      await syncReminder(data);
      const cb = cancelBy(data);
      toast(data.remind && cb && !data.cancelled_on ? `Gespeichert · Erinnerung ${data.remind_days} Tage vor dem ${fmt(cb)} als Aufgabe.` : "Gespeichert.");
    });
  });

  $("#btn-sub-delete").addEventListener("click", async () => {
    const s = sx.list.find(x => x.id === sx.editId);
    if (!s || !confirm(`„${s.name}“ löschen? Tipp: Gekündigte Verträge kannst du stattdessen mit „Gekündigt zum“ markieren.`)) return;
    if (s.todo_id && s.created_by === me()) await sb.from("todos").delete().eq("id", s.todo_id).eq("is_done", false);
    const { error } = await sb.from("subscriptions").delete().eq("id", s.id);
    if (error) { toast(sqlHint(error), true); return; }
    sx.list = sx.list.filter(x => x.id !== s.id);
    closeSheets(); render(); refreshTile();
  });

  // ---------- Aus dem Archiv übernehmen ----------
  const ARCH_CAT = [[/versicher|police|haftpflicht|hausrat|kfz/i, "versicherung"], [/handy|mobilfunk|telekom|vodafone|o2|internet|dsl|glasfaser/i, "handy"],
    [/strom|gas|wasser|energie|stadtwerke/i, "energie"], [/fitness|fitx|mcfit|clever ?fit|gym|urban ?sports|sport|club/i, "sport"], [/mitgliedschaft|verein|adac|mitgliedsbeitrag/i, "mitglied"], [/netflix|disney|prime|sky|dazn|rtl|joyn|waipu/i, "streaming"],
    [/spotify|audible|deezer|apple music/i, "musik"], [/zeitung|magazin|abo/i, "presse"], [/kredit|konto|bank|depot/i, "finanzen"]];
  const guessCat = t => (ARCH_CAT.find(([re]) => re.test(t)) || [, "sonstiges"])[1];
  function fromDeadline(x) {
    const doc = sx.docs && sx.docs.docs.find(d => d.id === x.doc_id);
    const out = { term_months: x.renew_months || 0, notice_unit: "monate" };
    if (x.kind === "vertragsende") { out.renews_on = x.due_date; out.notice_count = ""; }
    else { out.notice_count = 3; out.renews_on = iso(addMonths(parse(x.due_date), 3)); }   // „Kündigen bis“: Frist vorerst 3 Monate annehmen
    out.name = (doc && doc.title) || x.title;
    return out;
  }

  async function openImport() {
    openSheet("sheet-subimport");
    const box = $("#subimport-list");
    box.innerHTML = `<p class="muted small">Lade Archiv …</p>`;
    sx.docs = null;
    const { docs, deadlines } = await loadDocs();
    const linked = new Set(sx.list.map(s => s.doc_id).filter(Boolean));
    const dls = deadlines.filter(x => !x.done && !linked.has(x.doc_id));
    const withDl = new Set(deadlines.map(x => x.doc_id));
    const contracts = docs.filter(d => /vertr|versicher/i.test(d.category || "") && !linked.has(d.id) && !withDl.has(d.id));
    box.innerHTML = (dls.length ? `<h4 class="cal-sub">Mit Frist</h4><ul class="ar-list">${dls.map(x => {
      const d = docs.find(y => y.id === x.doc_id);
      return `<li><button class="ar-doc" data-imp-dl="${x.id}"><span class="ar-icon">${x.kind === "kuendigung" ? "📝" : "📄"}</span><span class="ar-main">
        <span class="ar-title">${escapeHtml((d && d.title) || x.title)}</span><span class="ar-sub">${x.kind === "kuendigung" ? "Kündigen bis" : "Vertrag endet"} ${fmt(x.due_date)}${x.renew_months ? ` · verlängert sich um ${x.renew_months} Mon.` : ""}</span></span></button></li>`;
    }).join("")}</ul>` : "") +
      (contracts.length ? `<h4 class="cal-sub">Verträge &amp; Versicherungen ohne Frist</h4><ul class="ar-list">${contracts.map(d => `<li><button class="ar-doc" data-imp-doc="${d.id}"><span class="ar-icon">📄</span><span class="ar-main">
        <span class="ar-title">${escapeHtml(d.title)}</span><span class="ar-sub">${escapeHtml(d.category || "")}${d.doc_date ? " · " + fmt(d.doc_date) : ""}</span></span></button></li>`).join("")}</ul>` : "") ||
      `<p class="muted small">Im Archiv gibt es keine Verträge oder Fristen, die noch nicht als Abo erfasst sind.</p>`;
  }

  $("#subimport-list").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b || !sx.docs) return;
    if (b.dataset.impDl) {
      const x = sx.docs.deadlines.find(y => y.id === b.dataset.impDl);
      const p = fromDeadline(x);
      openEdit(null, { ...p, category: guessCat(p.name), doc_id: x.doc_id, note: x.note || "", amount: "" });
    } else if (b.dataset.impDoc) {
      const d = sx.docs.docs.find(y => y.id === b.dataset.impDoc);
      openEdit(null, { name: d.title, category: guessCat(d.title + " " + (d.category || "")), doc_id: d.id, amount: "" });
    }
  });

  // ---------- Vorschlag aus Text (Dokument oder Mail) ----------
  const DE_DATE = /(\d{1,2})\.(\d{1,2})\.(\d{2,4})/;
  const toIso = m => { let y = +m[3]; if (y < 100) y += 2000; return `${y}-${pad(+m[2])}-${pad(+m[1])}`; };
  function guessFromText(text) {
    const t = String(text || "").replace(/\s+/g, " ");
    const out = {};
    // Betrag: bevorzugt in der Nähe von „monatlich“, „Beitrag“, „Preis“ …
    const amounts = [...t.matchAll(/(?:(?:€|EUR)\s?(\d{1,4}(?:\.\d{3})*,\d{2})|(\d{1,4}(?:\.\d{3})*,\d{2})\s?(?:€|EUR|Euro))/gi)]
      .map(m => ({ v: parseFloat((m[1] || m[2]).replace(/\./g, "").replace(",", ".")), i: m.index }));
    const near = re => amounts.find(a => re.test(t.slice(Math.max(0, a.i - 80), a.i + 40)));
    const kw = /monatlich|mtl\.?|pro monat|\/\s?monat|monatsbeitrag|beitrag|preis|grundgebühr|gesamtbetrag|rechnungsbetrag|jahresbeitrag|pro jahr|\/\s?jahr|abbuchung|lastschrift/i;
    const a = near(kw) || amounts.find(x => x.v > 0);
    if (a) out.amount = a.v;
    const around = a ? t.slice(Math.max(0, a.i - 80), a.i + 60) : t;
    if (/jährlich|jahresbeitrag|pro jahr|\/\s?jahr|jahresgebühr/i.test(around)) out.cycle = "jährlich";
    else if (/vierteljährlich|quartal/i.test(around)) out.cycle = "vierteljährlich";
    else if (/halbjährlich/i.test(around)) out.cycle = "halbjährlich";
    else if (/monatlich|mtl\.?|pro monat|\/\s?monat|monatsbeitrag/i.test(around)) out.cycle = "monatlich";
    let m = t.match(/kündigungsfrist[^.]{0,60}?(\d{1,2})\s*(monat|woche|tag)/i);
    if (m) { out.notice_count = +m[1]; out.notice_unit = /monat/i.test(m[2]) ? "monate" : /woche/i.test(m[2]) ? "wochen" : "tage"; }
    m = t.match(/(?:vertragsende|laufzeit bis|endet am|gültig bis|läuft bis|mindestlaufzeit bis|verlängert sich (?:am|zum))[^0-9]{0,20}(\d{1,2}\.\d{1,2}\.\d{2,4})/i);
    if (m) { const d = m[1].match(DE_DATE); if (d) out.renews_on = toIso(d); }
    if (/verlängert sich[^.]{0,60}(12 monate|ein(?:em)? jahr|1 jahr|jährlich)/i.test(t)) out.term_months = 12;
    else if (/verlängert sich[^.]{0,60}(einen monat|1 monat|monatlich)/i.test(t)) out.term_months = 1;
    m = t.match(/(?:kunden|vertrags|mitglieds|versicherungs)(?:-|\s)?(?:nummer|nr\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/]{3,24})/i);
    if (m) out.customer_no = m[1];
    return out;
  }
  // „Netflix <info@mailer.netflix.com>“ → „Netflix“
  function nameFromSender(from) {
    const f = String(from || "");
    const disp = f.replace(/<[^>]*>/, "").replace(/"/g, "").trim();
    if (disp && !/@/.test(disp) && !/^(no-?reply|info|service|kundenservice|rechnung)/i.test(disp)) return disp.replace(/\s*(GmbH|AG|SE|Kundenservice|Service|Team)\b.*$/i, "").trim() || disp;
    const dom = (f.match(/@([^>\s]+)/) || [])[1] || "";
    const parts = dom.split(".").filter(x => !/^(mail|mailer|email|e|news|info|service|noreply|de|com|net|org|eu|co|uk)$/i.test(x));
    const n = parts[parts.length - 1] || dom;
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : "";
  }

  async function createFrom(src) {
    let preset = null;
    if (src.docId) {
      const { docs, deadlines } = await loadDocs();
      const d = docs.find(x => x.id === src.docId);
      const { data } = await sb.from("archive_docs").select("title, category, text_content").eq("id", src.docId).maybeSingle();
      const title = (data && data.title) || (d && d.title) || "";
      const dl = deadlines.filter(x => x.doc_id === src.docId && !x.done)[0];
      preset = { name: title, category: guessCat(title + " " + ((data && data.category) || "")), doc_id: src.docId, amount: "",
        ...guessFromText(data && data.text_content), ...(dl ? fromDeadline(dl) : {}) };
      preset.name = title || preset.name;
    } else if (src.mail) {
      const ml = src.mail;
      const name = nameFromSender(ml.from) || ml.subject || "";
      const when = ml.date ? new Date(ml.date).toLocaleDateString("de-DE") : "";
      preset = { name, category: guessCat(`${name} ${ml.subject || ""} ${ml.from || ""}`), amount: "",
        note: `Aus Mail${when ? " vom " + when : ""}: ${ml.subject || ""}`.slice(0, 300), ...guessFromText(`${ml.subject || ""} ${ml.text || ""}`) };
    }
    if (!preset) return;
    const dup = sx.list.find(x => (preset.doc_id && x.doc_id === preset.doc_id) || x.name.toLowerCase() === String(preset.name).toLowerCase());
    if (dup && confirm(`„${dup.name}“ gibt es schon. Diesen Eintrag öffnen statt einen neuen anzulegen?`)) { openEdit(dup.id); return; }
    await openEdit(null, preset);
    toast(preset.amount ? "Vorschlag übernommen – bitte Betrag und Fristen prüfen." : "Bitte noch den Betrag ergänzen.");
  }

  // ---------- Klicks ----------
  $("#view-subs").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-sub-new")) { openEdit(null); return; }
    if (b.hasAttribute("data-sub-import")) { openImport().catch(err => toast(err.message, true)); return; }
    if (b.dataset.sub) { openEdit(b.dataset.sub); return; }
    if (b.dataset.subFilter !== undefined) { sx.filter = b.dataset.subFilter; storageSet("pp_subs_filter", sx.filter); render(); }
  });

  // ---------- Startseite ----------
  async function refreshTile() {
    const el = $("#tile-subs-status");
    if (!el || !state.household) return;
    const { data, error } = await sb.from("subscriptions").select("amount, cycle, cancelled_on, renews_on, term_months, notice_count, notice_unit").eq("household_id", hid());
    if (error || !data || !data.length) { el.textContent = "Kosten & Fristen"; return; }
    const live = data.filter(s => !ended(s));
    const soon = live.filter(s => !s.cancelled_on).map(cancelBy).filter(cb => cb && daysTo(cb) >= 0 && daysTo(cb) <= 30).length;
    el.textContent = `${eur(live.reduce((a, s) => a + monthly(s), 0))} / Monat${soon ? ` · ⏰ ${soon} kündbar` : ""}`;
  }

  // Von außen: aus Archiv-Dokument oder Mail ein Abo anlegen
  PP.subs = {
    fromDoc(docId) { PP.openLater("subs", { docId }, "#/abos"); },
    fromMail(mail) { PP.openLater("subs", { mail }, "#/abos"); }
  };

  PP.modules.subs = {
    async enter() {
      sx.active = true;
      sx.docs = null;
      try { await load(); } catch (err) { console.error(err); toast(sqlHint(err), true); }
      render();
      const go = PP.takePending && PP.takePending("subs");
      if (go) createFrom(go).catch(err => toast(err.message, true));
      syncAll().then(() => {});
    },
    leave() { sx.active = false; closeSheets(); },
    async resume() { if (sx.active) { try { await load(); render(); } catch { /* egal */ } } else refreshTile(); },
    refreshTile,
    reset() { sx.list = []; sx.docs = null; }
  };
})();
