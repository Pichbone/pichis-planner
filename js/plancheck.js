// =========================================================
// Pichis Planner – Planungs-Check
// 1. Aufgeschobenes: Aufgaben, die lange liegen, überfällig sind oder oft
//    verschoben wurden – die KI schlägt je Aufgabe einen Ausweg vor.
// 2. Fristen aus dem Archiv: rechtzeitig eine Vorbereitungs-Aufgabe.
// 3. Dokumente aus dem Mail-Archiv: nach Dringlichkeit, mit einem Satz,
//    was zu tun ist (nur für Personen mit Zugriff aufs Mail-Archiv).
// An die KI gehen nur Titel, Daten und freie Minuten je Tag – keine Termine,
// keine Notizen. Bei Dokumenten zusätzlich Art und Kurzhinweis (z. B. Betrag). Geändert wird erst etwas, wenn du es antippst.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, openSheet, storageGet, storageSet } = PP;
  const P = PP._planner;

  const CFG = "pp_plancheck";
  const DAYS = 14;            // so weit werden freie Zeiten gesucht
  const DL_DAYS = 90;         // so weit voraus werden Fristen betrachtet
  const OLD_DAYS = 21;        // ohne Datum gilt ab hier als „liegt lange“
  const MAX = 12;
  const MAX_DOCS = 20;        // so viele bewertet die KI …
  const SHOW_DOCS = 8;        // … und so viele (die dringendsten) werden gezeigt
  const PAPER = "Papierkram:";
  const URGENT = { hoch: "🔴 Dringend", mittel: "🟠 Bald", niedrig: "🟢 Hat Zeit" };
  const KIND_RANK = { Mahnung: 0, "Kündigung": 1, Bescheid: 1, Rechnung: 2, Vertrag: 2 };
  const WORK_TAG = /dienst|arbeit|beruf|büro|firma|\bAG\b|\bGmbH\b/i;
  const KINDS = { kuendigung: ["📝", "Kündigen bis"], vertragsende: ["📄", "Vertrag endet"], garantie: ["🛡️", "Garantie endet"], ablauf: ["🪪", "Läuft ab"], frist: ["⏰", "Frist"] };
  const ACTIONS = { schedule: "📅 Fest einplanen", step: "👣 Klein anfangen", split: "🧩 Aufteilen", delegate: "🤝 Abgeben", drop: "🗑️ Streichen" };

  const ck = { token: 0, at: 0, tags: [], tasks: [], deadlines: [], docs: [], docCount: 0, paper: null, cards: new Map(), skipped: 0, summary: "", source: "", note: "", notNeeded: 0 };

  const me = () => state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoDate(new Date());
  const addDays = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return isoDate(new Date(y, m - 1, d + n)); };
  const daysBetween = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
  const toMin = s => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
  const toHHMM = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const longDate = iso => new Date(iso + "T12:00:00").toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "short" });
  const others = () => (state.members || []).map(m => m.user_id || m.id).filter(id => id && id !== me());

  // ---------- Was darf zur KI? (je Gerät gemerkt) ----------
  function config() {
    let c = null;
    try { c = JSON.parse(storageGet(CFG) || "null"); } catch { /* Standard */ }
    return {
      priv: !!(c && c.priv),
      off: new Set(c && Array.isArray(c.off) ? c.off : ck.tags.filter(t => WORK_TAG.test(t.name)).map(t => t.id))
    };
  }
  function saveConfig(c) { storageSet(CFG, JSON.stringify({ priv: c.priv, off: [...c.off] })); }

  // ---------- Daten ----------
  const ageOf = t => Math.max(0, daysBetween(isoDate(new Date(t.created_at)), today()));
  const overdueOf = t => (t.due_date && t.due_date < today() ? daysBetween(t.due_date, today()) : 0);

  function isStuck(t) {
    if (t.is_done || (t.repeat && t.repeat !== "none")) return false;
    if (t.check_snoozed_until && t.check_snoozed_until > today()) return false;
    return overdueOf(t) > 0 || (t.postponed_count || 0) >= 2 || (!t.due_date && ageOf(t) >= OLD_DAYS);
  }
  const score = t => overdueOf(t) + (t.postponed_count || 0) * 5 + ageOf(t) / 7 + (t.priority ? 5 : 0);

  async function load() {
    const hid = state.household.id, t0 = today();
    const dates = Array.from({ length: DAYS }, (_, i) => addDays(t0, i));
    const [todos, tags, dls, ctx] = await Promise.all([
      sb.from("todos").select("*").eq("household_id", hid).eq("is_done", false),
      sb.from("event_tags").select("id, name, color").eq("household_id", hid).order("name"),
      sb.from("archive_deadlines").select("*, archive_docs(title, is_private)").eq("household_id", hid).eq("done", false)
        .gte("due_date", t0).lte("due_date", addDays(t0, DL_DAYS)).order("due_date"),
      P.loadContext(dates)
    ]);
    if (todos.error) throw todos.error;
    ck.tags = tags.error ? [] : tags.data;
    const cfg = config();

    const stuck = todos.data.filter(t => P.isMine(t) && isStuck(t)).sort((a, b) => score(b) - score(a));
    const allowed = stuck.filter(t => (cfg.priv || !t.is_private) && !(t.tag_ids || []).some(id => cfg.off.has(id)));
    ck.tasks = allowed.slice(0, MAX);

    const open = (dls.error ? [] : dls.data).filter(x => !x.prep_todo_id && !(x.check_snoozed_until && x.check_snoozed_until > t0));
    const dlOk = open.filter(x => cfg.priv || !(x.archive_docs && x.archive_docs.is_private));
    ck.deadlines = dlOk.slice(0, MAX);
    ck.skipped = (stuck.length - allowed.length) + (open.length - dlOk.length);
    ck.more = (allowed.length - ck.tasks.length) + (dlOk.length - ck.deadlines.length);
    ck.note = [dls.error ? "Fristen konnten nicht geladen werden." : "", ctx.calendarNote ? "Kalender: " + ctx.calendarNote : ""].filter(Boolean).join(" ");

    await loadDocs(todos.data);

    // Freie Zeit je Tag
    const pc = P.settings();
    ck.free = new Map(dates.map(d => [d, P.freeSlots(d, P.busyOn(d, ctx, pc), pc).map(s => [toMin(s.start), toMin(s.end)])]));
    ck.buffer = pc.buffer;
    ck.defaultMinutes = pc.defaultMinutes;
  }

  // Steht am Anfang der Notiz einer Aufgabe – so erkennen wir, dass es für die Mail schon eine gibt
  const mailRef = m => `Aus der Mail „${String(m.subject || "ohne Betreff").replace(/\s+/g, " ").trim().slice(0, 150)}“ vom ${new Date(m.sent_at).toLocaleDateString("de-DE")}`;

  async function loadDocs(openTodos) {
    ck.docs = []; ck.docCount = 0; ck.hasPaper = true;
    try {
      if (!PP.mailAccess || !(await PP.mailAccess())) return;
      const [docs, made] = await Promise.all([
        sb.from("mail_archive").select("id, subject, from_addr, sent_at, doc_kind, doc_suggestion").eq("doc_state", "offen")
          .order("sent_at", { ascending: false }).limit(500),
        sb.from("todos").select("notes").eq("household_id", state.household.id).eq("created_by", me()).like("notes", "Aus der Mail „%")
      ]);
      if (docs.error) throw docs.error;
      const known = (made.data || []).map(t => t.notes || "");
      const open = docs.data.filter(m => !(m.doc_suggestion && m.doc_suggestion.is_document === false));
      ck.docCount = open.length;
      ck.docs = open.filter(m => !known.some(n => n.startsWith(mailRef(m))))
        .sort((a, b) => kindRank(a) - kindRank(b) || String(b.sent_at).localeCompare(String(a.sent_at))).slice(0, MAX_DOCS);
      ck.hasPaper = openTodos.some(t => t.created_by === me() && t.title.startsWith(PAPER));
    } catch (err) {
      console.warn("Mail-Dokumente:", err);
      ck.note = [ck.note, "Dokumente aus Mails konnten nicht geladen werden."].filter(Boolean).join(" ");
    }
  }
  const kindRank = m => KIND_RANK[m.doc_kind] ?? 3;
  const docTitle = m => (m.doc_suggestion && m.doc_suggestion.title) || m.subject || "(kein Betreff)";

  const freeMinutes = d => (ck.free.get(d) || []).reduce((a, [s, e]) => a + e - s, 0);

  // Lücke an einem Tag belegen, damit zwei Vorschläge nicht dieselbe Zeit bekommen
  function take(date, minutes) {
    const seg = (ck.free.get(date) || []).find(([s, e]) => e - s >= minutes);
    if (!seg) return null;
    const start = seg[0];
    seg[0] = Math.min(seg[1], start + minutes + ck.buffer);
    return toHHMM(start);
  }
  // Ab einem Wunschtag die erste passende Lücke (bis spätestens „last“)
  function place(date, minutes, last) {
    const t0 = today(), end = last || addDays(t0, DAYS - 1);
    const want = date && date >= t0 ? date : t0;
    for (let d = want; d <= end && ck.free.has(d); d = addDays(d, 1)) {
      const time = take(d, minutes);
      if (time) return { date: d, time, minutes };
    }
    return { date: want <= end ? want : end, time: null, minutes };
  }

  // ---------- Vorschläge: KI, sonst Regeln ----------
  function ruleTask(t) {
    const n = t.postponed_count || 0;
    if (!t.due_date && !t.priority && ageOf(t) >= 120) return { action: "drop", reason: `Liegt seit ${ageOf(t)} Tagen ohne Datum – noch nötig?` };
    return { action: "schedule", reason: n >= 2 ? `Schon ${n}-mal verschoben – gib ihr einen festen Platz.` : "Ein fester Termin hilft, sie loszuwerden." };
  }
  function ruleDeadline(x) {
    const lead = x.kind === "kuendigung" ? 21 : x.kind === "ablauf" ? 42 : 14;
    const what = x.title;
    const date = addDays(x.due_date, -lead), late = date < today();
    return { needed: true, title: x.kind === "kuendigung" ? `Kündigung prüfen: ${what}` : `Vorbereiten: ${what}`, date: late ? today() : date, minutes: 30, reason: late ? "Die Zeit wird knapp – am besten bald." : `${lead / 7} Wochen Vorlauf.` };
  }

  function ruleDoc(m) {
    const r = kindRank(m);
    const what = { Mahnung: "Prüfen, ob noch etwas offen ist, und bei Bedarf bezahlen.", Rechnung: "Prüfen, ob die Rechnung stimmt und bezahlt ist.", Bescheid: "Durchlesen und auf Fristen achten.", "Kündigung": "Durchlesen und auf Fristen achten." }[m.doc_kind];
    return { urgency: r <= 1 ? "hoch" : r === 2 ? "mittel" : "niedrig", todo: what || "Kurz ansehen und ablegen.", task_title: r <= 2 ? `${m.doc_kind} prüfen: ${docTitle(m)}` : "", date: null, minutes: 15 };
  }

  async function ask() {
    const pc = P.settings();
    if (!pc.ai) return { tasks: [], deadlines: [], summary: "", source: "rules" };
    try {
      const canDelegate = others().length > 0;
      const r = await P.invoke("plan", {
        mode: "check", today: today(), model: pc.model, default_minutes: pc.defaultMinutes,
        days: [...ck.free.keys()].map(d => ({ date: d, free: freeMinutes(d) })),
        tasks: ck.tasks.map(t => ({
          id: t.id, title: t.title, minutes: t.duration_minutes || null, due: t.due_date || null, important: !!t.priority,
          days_open: ageOf(t), days_overdue: overdueOf(t), postponed: t.postponed_count || 0, can_delegate: canDelegate && !t.is_private
        })),
        deadlines: ck.deadlines.map(x => ({ id: x.id, title: x.title, kind: x.kind, due: x.due_date, doc: (x.archive_docs && x.archive_docs.title) || "" })),
        docs: ck.docs.map(m => {
          const s = m.doc_suggestion || {};
          return { id: m.id, title: docTitle(m), kind: m.doc_kind || "", date: s.doc_date || String(m.sent_at || "").slice(0, 10), notes: s.notes || "",
            deadlines: (s.deadlines || []).map(x => ({ title: x.title, due: x.due_date })) };
        })
      });
      if (!Array.isArray(r.tasks) || !Array.isArray(r.deadlines)) throw new Error("unerwartete Antwort");
      return { ...r, source: "ai" };
    } catch (err) {
      return { tasks: [], deadlines: [], summary: "", source: "rules", note: `KI nicht verfügbar (${err.message}) – einfache Vorschläge verwendet.` };
    }
  }

  function buildCards(r) {
    ck.cards = new Map();
    ck.notNeeded = 0;
    const t0 = today();
    // Fristen zuerst: sie brauchen ihre Zeit am dringendsten
    for (const x of ck.deadlines) {
      const s = r.deadlines.find(y => y.id === x.id) || ruleDeadline(x);
      if (s.needed === false) { ck.notNeeded++; continue; }
      const minutes = s.minutes || 30;
      let date = s.date && s.date >= t0 && s.date <= x.due_date ? s.date : ruleDeadline(x).date;
      if (date < t0) date = t0;
      const spot = ck.free.has(date) ? place(date, minutes, x.due_date) : { date, time: null, minutes };
      ck.cards.set("d:" + x.id, { type: "deadline", row: x, title: s.title || ruleDeadline(x).title, reason: s.reason || "", spot });
    }
    const order = ["hoch", "mittel", "niedrig"];
    const docs = ck.docs.map(m => [m, (r.docs || []).find(y => y.id === m.id) || ruleDoc(m)])
      .sort((a, b) => order.indexOf(a[1].urgency) - order.indexOf(b[1].urgency)).slice(0, SHOW_DOCS);
    for (const [m, s] of docs) {
      const minutes = Math.min(s.minutes || 15, 60);
      ck.cards.set("m:" + m.id, { type: "doc", row: m, urgency: s.urgency, todo: s.todo, title: s.task_title || "", spot: s.task_title ? place(s.date, minutes) : null });
    }
    // Fester Block zum Sichten und Ablegen
    ck.paper = null;
    if (ck.docCount >= 3 && !ck.hasPaper) {
      const n = ck.docCount;
      ck.paper = { type: "paper", title: `${PAPER} Dokumente aus Mails sichten und ablegen`, count: n, spot: place(addDays(t0, 1), Math.max(15, Math.min(45, Math.ceil(n * 3 / 15) * 15))) };
      ck.cards.set("p:paper", ck.paper);
    }
    for (const t of ck.tasks) {
      const s = { ...(r.tasks.find(y => y.id === t.id) || ruleTask(t)) };
      if (s.action === "delegate" && (t.is_private || !others().length)) s.action = "schedule";
      if (s.action === "split" && (s.steps || []).length < 2) s.action = "schedule";
      if (s.action === "step" && !s.first_step) s.action = "schedule";
      const own = t.duration_minutes || s.minutes || ck.defaultMinutes;
      const card = { type: "task", row: t, action: s.action, reason: s.reason || "" };
      if (s.action === "schedule") card.spot = place(s.date, own);
      if (s.action === "step") { card.first = s.first_step; card.spot = place(s.date, Math.min(s.minutes || 15, 30)); }
      if (s.action === "split") { card.steps = s.steps; card.picked = new Set(s.steps.map((_, i) => i)); card.spot = place(s.date, 30); }
      ck.cards.set("t:" + t.id, card);
    }
  }

  // ---------- Ablauf ----------
  async function open(force) {
    openSheet("sheet-plancheck");
    if (!force && ck.at && Date.now() - ck.at < 10 * 60000) { render(); return; }
    const token = ++ck.token;
    ck.at = 0;
    $("#plancheck-source").innerHTML = "";
    $("#plancheck-body").innerHTML = `<p class="muted plan-wait">🧭 Aufgaben und Fristen werden geprüft …</p>`;
    $("#btn-plancheck-again").hidden = true;
    try {
      await load();
      if (token !== ck.token) return;
      const r = ck.tasks.length || ck.deadlines.length || ck.docs.length ? await ask() : { tasks: [], deadlines: [], summary: "", source: "" };
      if (token !== ck.token) return;
      buildCards(r);
      ck.summary = r.summary || ""; ck.source = r.source; ck.model = r.model;
      ck.note = [r.note, ck.note].filter(Boolean).join(" ");
      ck.at = Date.now();
      render();
    } catch (err) {
      if (token !== ck.token) return;
      $("#plancheck-body").innerHTML = `<p class="plan-empty">${escapeHtml(translateError(err))}</p>`;
      $("#btn-plancheck-again").hidden = false;
    }
  }

  // ---------- Anzeige ----------
  const whenText = s => `${longDate(s.date)}${s.time ? `, ${s.time} Uhr` : ""} · ${s.minutes} Min.`;

  function facts(t) {
    const out = [];
    const o = overdueOf(t), n = t.postponed_count || 0;
    if (o) out.push(`${o} Tag${o === 1 ? "" : "e"} überfällig`);
    if (n) out.push(`${n}× verschoben`);
    out.push(`seit ${ageOf(t)} Tag${ageOf(t) === 1 ? "" : "en"} offen`);
    return out.join(" · ");
  }

  function cardHtml(key, c) {
    if (c.done) return `<li class="pc-card pc-done">✓ ${escapeHtml(c.done)}</li>`;
    const k = escapeHtml(key);
    if (c.type === "deadline") {
      const x = c.row, [icon, label] = KINDS[x.kind] || KINDS.frist;
      return `<li class="pc-card">
        <div class="pc-facts">${icon} ${label} ${escapeHtml(longDate(x.due_date))} · in ${daysBetween(today(), x.due_date)} Tagen</div>
        <div class="pc-title">${escapeHtml(x.title)}</div>
        <div class="pc-idea"><strong>${escapeHtml(c.title)}</strong><span>${escapeHtml(whenText(c.spot))}</span>${c.reason ? `<span class="muted">${escapeHtml(c.reason)}</span>` : ""}</div>
        <div class="btn-row"><button type="button" class="btn btn-primary btn-small pc-main" data-pc-do="${k}">Aufgabe anlegen</button>
          <button type="button" class="link small" data-pc-later="${k}">Nicht nötig</button></div></li>`;
    }
    if (c.type === "paper") {
      return `<li class="pc-card">
        <div class="pc-title">🗂️ ${escapeHtml(c.title)}</div>
        <div class="pc-idea"><span>${escapeHtml(whenText(c.spot))}</span><span class="muted">${c.count} Dokumente sind noch offen. Ein fester Termin hilft, den Stapel abzubauen.</span></div>
        <div class="btn-row"><button type="button" class="btn btn-primary btn-small pc-main" data-pc-do="${k}">Einplanen</button>
          <button type="button" class="link small" data-pc-file="${k}">Jetzt ablegen</button></div></li>`;
    }
    if (c.type === "doc") {
      const m = c.row;
      return `<li class="pc-card">
        <div class="pc-facts">${URGENT[c.urgency]} · ${escapeHtml(m.doc_kind || "Dokument")} · Mail vom ${new Date(m.sent_at).toLocaleDateString("de-DE")}</div>
        <div class="pc-title">${escapeHtml(docTitle(m))}</div>
        <div class="pc-idea"><span>${escapeHtml(c.todo)}</span>${c.title ? `<strong>${escapeHtml(c.title)}</strong><span>${escapeHtml(whenText(c.spot))}</span>` : ""}</div>
        <div class="btn-row">${c.title
          ? `<button type="button" class="btn btn-primary btn-small pc-main" data-pc-do="${k}">Aufgabe anlegen</button><button type="button" class="link small" data-pc-file="${k}">Ablegen</button>`
          : `<button type="button" class="btn btn-primary btn-small pc-main" data-pc-file="${k}">Ablegen</button>`}
          <button type="button" class="link small" data-pc-ignore="${k}">Ignorieren</button></div></li>`;
    }
    const t = c.row;
    let idea = "", main = "";
    if (c.action === "schedule") { idea = escapeHtml(whenText(c.spot)); main = "Einplanen"; }
    if (c.action === "step") { idea = `<strong>${escapeHtml(c.first)}</strong><br>${escapeHtml(whenText(c.spot))}`; main = "Schritt anlegen"; }
    if (c.action === "split") {
      idea = c.steps.map((s, i) => `<label class="pc-step"><input type="checkbox" data-pc-step="${k}" value="${i}"${c.picked.has(i) ? " checked" : ""}> <span>${escapeHtml(s)}</span></label>`).join("") +
        `<span class="muted">Der erste Schritt kommt auf ${escapeHtml(whenText(c.spot))}</span>`;
      main = "Schritte anlegen";
    }
    if (c.action === "delegate") {
      idea = `<select data-pc-who="${k}" aria-label="Abgeben an">${others().map(id => `<option value="${escapeHtml(id)}">${escapeHtml(PP.memberName(id) || "?")}</option>`).join("")}</select>`;
      main = "Abgeben";
    }
    if (c.action === "drop") main = "Streichen";
    return `<li class="pc-card">
      <div class="pc-facts">${escapeHtml(facts(t))}</div>
      <div class="pc-title">${t.priority ? '<span class="prio">!</span>' : ""}${escapeHtml(t.title)}</div>
      <div class="pc-idea"><span class="pc-action">${ACTIONS[c.action]}</span>${idea ? `<div>${idea}</div>` : ""}${c.reason ? `<span class="muted">${escapeHtml(c.reason)}</span>` : ""}</div>
      <div class="btn-row"><button type="button" class="btn btn-primary btn-small pc-main" data-pc-do="${k}">${main}</button>
        <button type="button" class="link small" data-pc-edit="${k}">Bearbeiten</button>
        <button type="button" class="link small" data-pc-later="${k}">Später</button>
        ${c.action === "drop" ? "" : `<button type="button" class="link small" data-pc-drop="${k}">Streichen</button>`}</div></li>`;
  }

  function settingsHtml() {
    const c = config();
    return `<details class="pc-settings"><summary>Was wird geprüft?</summary>
      <label class="switch-sm"><input type="checkbox" id="pc-priv"${c.priv ? " checked" : ""}> <span>Auch private Aufgaben und Dokumente</span></label>
      ${ck.tags.length ? `<p class="muted small">Aufgaben mit diesen Tags gehen an die KI. Abgewählte bleiben außen vor:</p>
      <div class="chip-wrap">${ck.tags.map(t => `<button type="button" class="chip chip-tag${c.off.has(t.id) ? "" : " active"}" data-pc-tag="${escapeHtml(t.id)}" aria-pressed="${!c.off.has(t.id)}" style="--tag:${escapeHtml(t.color)}"><span class="dot"></span>${escapeHtml(t.name)}</button>`).join("")}</div>` : ""}
      <p class="muted small">Änderungen gelten ab dem nächsten Prüfen, auf diesem Gerät.</p></details>`;
  }

  function render() {
    const cards = [...ck.cards];
    const label = ck.source === "ai" ? `✨ Vorschläge von Claude (${ck.model === "sonnet" ? "Sonnet" : "Haiku"})` : ck.source === "rules" ? "🧮 Einfache Vorschläge ohne KI" : "";
    $("#plancheck-source").innerHTML = (label ? `<span class="plan-badge">${label}</span>` : "") +
      (ck.summary ? `<span class="plan-summary">${escapeHtml(ck.summary)}</span>` : "") +
      (ck.note ? `<span class="plan-note">${escapeHtml(ck.note)}</span>` : "");
    const dl = cards.filter(([, c]) => c.type === "deadline"), ts = cards.filter(([, c]) => c.type === "task");
    const ds = cards.filter(([, c]) => c.type === "doc"), pp = cards.filter(([, c]) => c.type === "paper");
    const hints = [
      ck.skipped ? `${ck.skipped} private oder abgewählte Einträge nicht geprüft.` : "",
      ck.more ? `${ck.more} weitere kommen beim nächsten Prüfen dran.` : "",
      ck.docCount > SHOW_DOCS ? `Gezeigt werden die ${SHOW_DOCS} dringendsten von ${ck.docCount} Dokumenten.` : "",
      ck.notNeeded ? `${ck.notNeeded} Frist${ck.notNeeded === 1 ? "" : "en"} ohne nötige Vorbereitung.` : ""
    ].filter(Boolean);
    $("#plancheck-body").innerHTML =
      (dl.length ? `<h3 class="cat-title">Fristen <span class="cat-count">${dl.length}</span></h3><ul class="pc-list">${dl.map(x => cardHtml(...x)).join("")}</ul>` : "") +
      (ds.length || pp.length ? `<h3 class="cat-title">Dokumente aus Mails <span class="cat-count">${ds.length}</span></h3><ul class="pc-list">${[...pp, ...ds].map(x => cardHtml(...x)).join("")}</ul>` : "") +
      (ts.length ? `<h3 class="cat-title">Aufgeschoben <span class="cat-count">${ts.length}</span></h3><ul class="pc-list">${ts.map(x => cardHtml(...x)).join("")}</ul>` : "") +
      (cards.length ? "" : `<p class="plan-empty">🎉 Nichts Aufgeschobenes und keine Frist und kein Dokument, um das du dich kümmern musst.</p>`) +
      (hints.length ? `<p class="muted small">${hints.map(escapeHtml).join(" ")}</p>` : "") + settingsHtml();
    $("#btn-plancheck-again").hidden = false;
  }

  // ---------- Übernehmen ----------
  async function must(q) { const { data, error } = await q; if (error) throw error; return data; }
  const updTodo = (id, u) => must(sb.from("todos").update(u).eq("id", id));
  const spotFields = s => ({ due_date: s.date, due_time: s.time, duration_minutes: s.minutes });

  function childTodo(t, title, extra) {
    return { household_id: state.household.id, title: String(title).slice(0, 300), notes: `Gehört zu: ${t.title}`, is_private: !!t.is_private,
      assigned_to: t.assigned_to || null, tag_ids: t.tag_ids || [], priority: t.priority || 0, ...(t.category ? { category: t.category } : {}), ...extra };
  }

  async function apply(c, li) {
    const t = c.row;
    if (c.type === "paper") {
      await must(sb.from("todos").insert({ household_id: state.household.id, title: c.title, is_private: true, notes: "Zu finden unter Archiv → „Dokumente in deinen Mails“.", ...spotFields(c.spot) }));
      return `${c.title} – ${whenText(c.spot)}`;
    }
    if (c.type === "doc") {
      // Privat, weil nicht alle im Haushalt das Mail-Archiv sehen dürfen
      await must(sb.from("todos").insert({ household_id: state.household.id, title: c.title.slice(0, 300), is_private: true, notes: `${mailRef(t)}\n${c.todo}`, ...spotFields(c.spot) }));
      return `${c.title} – ${whenText(c.spot)}`;
    }
    if (c.type === "deadline") {
      const doc = t.archive_docs || {};
      const row = await must(sb.from("todos").insert({ household_id: state.household.id, title: c.title.slice(0, 300), is_private: !!doc.is_private,
        notes: `Für die Frist „${t.title}“ am ${new Date(t.due_date + "T12:00:00").toLocaleDateString("de-DE")}${doc.title ? `\nDokument: ${doc.title}` : ""}`, ...spotFields(c.spot) }).select("id").single());
      await must(sb.from("archive_deadlines").update({ prep_todo_id: row.id }).eq("id", t.id));
      return `${c.title} – ${whenText(c.spot)}`;
    }
    if (c.action === "schedule") { await updTodo(t.id, spotFields(c.spot)); return `${t.title} – ${whenText(c.spot)}`; }
    if (c.action === "step" || c.action === "split") {
      const steps = c.action === "step" ? [c.first] : c.steps.filter((_, i) => c.picked.has(i));
      if (!steps.length) throw new Error("Bitte mindestens einen Schritt auswählen.");
      // Nur der erste Schritt bekommt einen Termin, der Rest folgt ohne Druck
      await must(sb.from("todos").insert(steps.map((s, i) => childTodo(t, s, i ? { due_date: null, due_time: null, duration_minutes: null } : spotFields(c.spot)))));
      await updTodo(t.id, { check_snoozed_until: addDays(today(), 7) });
      return `${t.title} – ${steps.length === 1 ? "erster Schritt angelegt" : steps.length + " Schritte angelegt"}`;
    }
    if (c.action === "delegate") {
      const who = li.querySelector("[data-pc-who]").value;
      await updTodo(t.id, { assigned_to: who });
      if (PP.notify) PP.notify.task(t.id);
      return `${t.title} – jetzt bei ${PP.memberName(who)}`;
    }
    return drop(t);
  }
  async function drop(t) {
    await updTodo(t.id, { is_done: true });
    return `${t.title} – gestrichen (liegt unter „Erledigt“)`;
  }
  async function ignore(c) {
    await must(sb.from("mail_archive").update({ doc_state: "ignoriert" }).eq("id", c.row.id));
    return `${docTitle(c.row)} – wird nicht mehr vorgeschlagen`;
  }
  async function later(c) {
    if (c.type === "deadline") { await must(sb.from("archive_deadlines").update({ check_snoozed_until: addDays(c.row.due_date, 1) }).eq("id", c.row.id)); return `${c.row.title} – keine Aufgabe nötig`; }
    await updTodo(c.row.id, { check_snoozed_until: addDays(today(), 14) });
    return `${c.row.title} – in 2 Wochen wieder`;
  }

  $("#sheet-plancheck").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    if (b.id === "btn-plancheck-again") { open(true); return; }
    if (d.pcTag) {
      const c = config();
      c.off.has(d.pcTag) ? c.off.delete(d.pcTag) : c.off.add(d.pcTag);
      saveConfig(c);
      b.classList.toggle("active", !c.off.has(d.pcTag));
      b.setAttribute("aria-pressed", String(!c.off.has(d.pcTag)));
      return;
    }
    const key = d.pcDo || d.pcLater || d.pcDrop || d.pcEdit || d.pcFile || d.pcIgnore;
    const c = key && ck.cards.get(key);
    if (!c) return;
    if (d.pcEdit) { ck.at = 0; PP._todos.edit(c.row.id); return; }
    if (d.pcFile) { ck.at = 0; PP.openLater("archive", { mailDocs: true, mailId: c.row ? c.row.id : "" }, "#/archiv"); return; }
    const li = b.closest("li");
    li.querySelectorAll("button").forEach(x => { x.disabled = true; });
    try {
      c.done = d.pcDo ? await apply(c, li) : d.pcDrop ? await drop(c.row) : d.pcIgnore ? await ignore(c) : await later(c);
      li.outerHTML = cardHtml(key, c);
      PP._todos.reload();
      if (PP.calendarRefreshExtras) PP.calendarRefreshExtras();
    } catch (err) {
      li.querySelectorAll("button").forEach(x => { x.disabled = false; });
      toast(/postponed_count|check_snoozed_until|prep_todo_id/.test(err.message || "") ? "Bitte zuerst das SQL zum Planungs-Check in Supabase ausführen." : translateError(err), true);
    }
  });

  $("#sheet-plancheck").addEventListener("change", e => {
    if (e.target.id === "pc-priv") { const c = config(); c.priv = e.target.checked; saveConfig(c); return; }
    const key = e.target.dataset.pcStep, c = key && ck.cards.get(key);
    if (c) e.target.checked ? c.picked.add(+e.target.value) : c.picked.delete(+e.target.value);
  });

  PP.modules.plancheck = {
    enter() {}, leave() {}, resume() {}, refreshTile() {},
    reset() { ck.token++; ck.at = 0; ck.tasks = []; ck.deadlines = []; ck.docs = []; ck.tags = []; ck.cards = new Map(); }
  };
  PP.plancheck = { open };
})();
