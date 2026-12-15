// =========================================================
// Pichis Planner – Dokumentenarchiv (Dateien in STRATO HiDrive)
// Ablegen mit Kategorie, Datum, Tags; PDF-Text wird für die Suche gelesen.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, cfg, $, toast, escapeHtml, translateError, storageGet, storageSet, openSheet, closeSheets } = PP;

  const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
  const PDFJS_WORKER = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const MAX_TEXT = 400000;
  const MAX_FILE = 100 * 1024 * 1024;
  const CATEGORIES = ["Verträge", "Versicherungen", "Rechnungen & Belege", "Steuer", "Bank & Finanzen", "Gesundheit", "Auto",
    "Haus & Wohnung", "Arbeit", "Schule & Ausbildung", "Ausweise & Urkunden", "Garantie & Anleitungen", "Sonstiges"];
  const TAG_COLORS = ["#E0703F", "#2F5D50", "#3B6EA5", "#8E5BB5", "#B7791F", "#0F766E", "#BE185D", "#4B5563", "#C2410C"];

  const ar = {
    active: false,
    status: null,
    docs: [],
    tags: [],
    filter: storageGet("pp_ar_filter") || "",
    tagFilter: storageGet("pp_ar_tag") || "",
    recipeLinks: new Map(),   // Archiv-Dokument → Rezept im Essensplan
    limit: 50,                // „Alle“: so viele Dokumente zeigen, dann „Weitere anzeigen“
    years: new Map(),         // Jahr → auf-/zugeklappt (von Hand)
    folders: [],          // Unterordner in HiDrive = Kategorien
    ai: storageGet("pp_ar_ai") !== "0",   // KI-Vorschläge beim Ablegen
    textCache: new Map(), // Datei → { text, pages } (schon ausgelesen)
    dirty: new Set(),     // Felder, die von Hand geändert wurden
    aiToken: 0,   // z. B. Person oder „Steuer 2026“
    query: "",
    results: null,
    editing: null,
    draftTags: new Set(),
    pending: [],          // ausgewählte Dateien beim Ablegen
    token: 0,
    channel: null
  };
  const me = () => state.session.user.id;
  const hid = () => state.household.id;

  // ---------- Server ----------
  async function call(action, payload = {}) {
    const { data, error } = await sb.functions.invoke("hidrive", { body: { action, ...payload } });
    if (error) {
      let msg = error.message || "Fehler";
      try {
        const res = error.context;
        if (res && res.status === 404 && !/Dokument|Datei/.test(msg)) msg = "Die Funktion „hidrive“ ist noch nicht eingerichtet.";
        const j = await res.json(); if (j && j.error) msg = j.error;
      } catch { /* keine JSON-Antwort */ }
      throw new Error(msg);
    }
    return data;
  }

  async function authHeaders() {
    const { data } = await sb.auth.getSession();
    return { Authorization: `Bearer ${data.session.access_token}`, apikey: cfg.SUPABASE_KEY };
  }

  // Dateiname nach Schema „2026-10-02 Elektro Müller – Rechnung Bad.pdf“
  // (gleiche Regeln wie in der Funktion „hidrive“ → fileNameFor)
  function fileNameFor(title, date, oldName) {
    const dot = oldName.lastIndexOf(".");
    const ext = dot > 0 && oldName.length - dot <= 6 ? oldName.slice(dot).toLowerCase() : "";
    const t = String(title || "").normalize("NFC").replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim().slice(0, 120).trim() || "Dokument";
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? `${date} ` : "";
    return `${d}${t}${ext}`;
  }
  const isRecipeCat = c => /rezept/i.test(c || "");
  // Rezepte ohne Datum im Namen („Lasagne Bolognese.pdf“)
  const nameFor = (title, date, category, oldName) => fileNameFor(title, isRecipeCat(category) ? null : date, oldName);
  const sameName = (cur, want) => cur === want || cur.replace(/ \(\d+\)(\.[^.]*)?$/, "$1") === want;

  // „2026-10-02 Rechnung.pdf“, „20261002_Rechnung.pdf“, „02.10.2026 Rechnung.pdf“ → Datum + Titel
  function splitName(fileName) {
    let base = fileName.replace(/\.[^.]+$/, "");
    let date = null;
    let m = base.match(/^(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})(?=[\s_\-–]|$)[\s_\-–]*/);
    if (m) date = `${m[1]}-${m[2]}-${m[3]}`;
    else if ((m = base.match(/^(\d{2})\.(\d{2})\.(\d{4})(?=[\s_\-–]|$)[\s_\-–]*/))) date = `${m[3]}-${m[2]}-${m[1]}`;
    if (date && isNaN(new Date(date + "T12:00:00"))) date = null;
    if (date) base = base.slice(m[0].length);
    const title = base.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
    return { date, title: title || fileName.replace(/\.[^.]+$/, "") };
  }

  async function uploadFile(file, folder, name = file.name) {
    const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/hidrive`, {
      method: "POST",
      headers: { ...(await authHeaders()), "Content-Type": "application/octet-stream", "x-pp-action": "upload",
        "x-pp-name": encodeURIComponent(name), "x-pp-folder": encodeURIComponent(folder) },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Hochladen fehlgeschlagen (${res.status}).`);
    return data;
  }

  async function downloadBlob(doc) {
    const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/hidrive`, {
      method: "POST",
      headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ action: "download", doc_id: doc.id })
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `Öffnen fehlgeschlagen (${res.status}).`);
    }
    return new Blob([await res.arrayBuffer()], { type: doc.mime || res.headers.get("content-type") || "application/octet-stream" });
  }

  // ---------- HiDrive verbinden (WebDAV, Benutzername + Passwort) ----------
  function openConnect() {
    const f = $("#form-hidrive");
    f.reset();
    f.username.value = (ar.status && ar.status.alias) || "";
    const folder = ar.status && ar.status.folder;
    f.folder.value = folder && ar.status.alias && folder.startsWith(`/users/${ar.status.alias}/`)
      ? folder.slice(`/users/${ar.status.alias}/`.length) : (folder || "Pichis Planner Archiv");
    openSheet("sheet-hidrive");
  }

  $("#form-hidrive").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      const r = await call("connect", { username: f.username.value.trim(), password: f.password.value, folder: f.folder.value.trim() });
      f.password.value = "";
      ar.status = { ...(ar.status || {}), error: null, connected: true, alias: r.alias, folder: r.folder, can_manage: true };
      closeSheets();
      render(); renderFooter();
      toast(`HiDrive verbunden – Ordner „${r.folder.split("/").pop()}“ ist bereit.`);
    });
  });


  // ---------- Daten ----------
  const LIST_FIELDS = "id, title, category, doc_date, notes, tag_ids, file_name, file_path, size, mime, pages, has_text, is_private, created_by, created_at, updated_at";

  async function loadAll() {
    const [d, t] = await Promise.all([
      sb.from("archive_docs").select(LIST_FIELDS).eq("household_id", hid())
        .order("doc_date", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }),
      sb.from("event_tags").select("id, name, color").eq("household_id", hid()).order("name")
    ]);
    if (d.error) throw d.error;
    ar.docs = d.data;
    ar.tags = t.error ? [] : t.data;
    // Welche Rezept-Dokumente sind schon im Essensplan? (Schritt 35)
    const r = await sb.from("recipes").select("id, archive_doc_id").eq("household_id", hid()).not("archive_doc_id", "is", null);
    ar.recipeLinks = new Map(r.error ? [] : r.data.map(x => [x.archive_doc_id, x.id]));
    // Fristen (Schritt 45) – fehlt die Tabelle noch, bleibt der Bereich einfach aus
    const dl = await sb.from("archive_deadlines").select("*").eq("household_id", hid()).order("due_date");
    ar.deadlines = dl.error ? null : dl.data;
    if (ar.deadlines) {
      const ck = await sb.from("archive_docs").select("id").eq("household_id", hid()).eq("deadlines_checked", true);
      const set = new Set(ck.error ? [] : ck.data.map(x => x.id));
      for (const d of ar.docs) d.deadlines_checked = set.has(d.id);
    }
  }

  function subscribe() {
    unsubscribe();
    ar.channel = sb.channel("archive-" + hid())
      .on("postgres_changes", { event: "*", schema: "public", table: "archive_docs", filter: `household_id=eq.${hid()}` }, () => reload())
      .on("postgres_changes", { event: "DELETE", schema: "public", table: "archive_docs" }, p => {
        ar.docs = ar.docs.filter(x => x.id !== (p.old && p.old.id)); render();
      })
      .subscribe();
  }
  function unsubscribe() { if (ar.channel) { sb.removeChannel(ar.channel); ar.channel = null; } }
  let reloadTimer = null;
  function reload() { clearTimeout(reloadTimer); reloadTimer = setTimeout(async () => { try { await loadAll(); render(); } catch { /* egal */ } }, 400); }

  // ---------- Darstellung ----------
  const fileIcon = m => /pdf/.test(m) ? "📕" : /^image\//.test(m) ? "🖼️" : /word|document|text/.test(m) ? "📝" : /sheet|excel|csv/.test(m) ? "📊" : "📄";
  const dateText = iso => iso ? new Date(iso + "T12:00:00").toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" }) : "";
  function sizeText(b) {
    if (!b) return "";
    if (b < 1024) return b + " B";
    if (b < 1048576) return Math.round(b / 1024) + " KB";
    return (Math.round(b / 104857.6) / 10).toString().replace(".", ",") + " MB";
  }
  const tagChip = t => `<span class="tag" style="--tag:${escapeHtml(t.color)}">${escapeHtml(t.name)}</span>`;

  function row(d, snippet) {
    const tags = (d.tag_ids || []).map(id => ar.tags.find(t => t.id === id)).filter(Boolean);
    const sub = [d.category, dateText(d.doc_date), sizeText(d.size)].filter(Boolean).map(escapeHtml).join(" · ") + (ar.recipeLinks.has(d.id) ? " · 🍽️" : "");
    return `<li><button class="ar-doc" data-ar-doc="${d.id}">
      <span class="ar-icon">${fileIcon(d.mime || "")}</span>
      <span class="ar-main">
        <span class="ar-title">${escapeHtml(d.title)}${d.is_private ? ' <span class="muted">🔒</span>' : ""}</span>
        <span class="ar-sub">${sub}</span>
        ${snippet ? `<span class="wiki-snippet">${escapeHtml(snippet).replace(/«/g, "<mark>").replace(/»/g, "</mark>")}</span>` : ""}
        ${tags.length ? `<span class="tag-row">${tags.map(tagChip).join("")}</span>` : ""}
      </span>
    </button></li>`;
  }

  function renderStatus() {
    const s = ar.status;
    const box = $("#ar-status");
    if (!s) { box.innerHTML = ""; return; }
    if (s.error) {
      // Verbindung zu HiDrive konnte nicht geprüft werden – Grund dauerhaft anzeigen
      box.innerHTML = `<div class="banner banner-action">
        <div><strong>📂 HiDrive-Verbindung kann nicht geprüft werden</strong>
        <div class="small">${escapeHtml(s.error)}</div></div>
        <button class="btn btn-small" id="btn-ar-retry">Erneut</button>
      </div>`;
      $("#btn-ar-add").hidden = true;
      return;
    }
    if (!s.connected) {
      box.innerHTML = `<div class="banner banner-action">
        <div><strong>📂 Mit STRATO HiDrive verbinden</strong>
        <div class="small">${s.can_manage
          ? "Die Dokumente werden in deinem HiDrive im Ordner „Pichis Planner Archiv“ abgelegt. Dazu einmal den HiDrive-Benutzernamen und das Passwort eingeben (WebDAV)."
          : "Das Archiv muss einmal von der Verwaltung des Haushalts mit HiDrive verbunden werden."}</div></div>
        ${s.can_manage ? `<button class="btn btn-primary btn-small" id="btn-ar-connect">Verbinden</button>` : ""}
      </div>`;
    } else {
      box.innerHTML = "";
    }
    $("#btn-ar-add").hidden = !s.connected;
  }

  function render() {
    if (!ar.active) return;
    renderStatus();
    renderDeadlineBar();
    const cats = [...new Set(ar.docs.map(d => d.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, "de"));
    if (ar.filter && !cats.includes(ar.filter)) ar.filter = "";
    $("#ar-chips").innerHTML = cats.length
      ? `<button class="chip${ar.filter ? "" : " active"}" data-ar-filter="">Alle</button>` +
        cats.map(c => `<button class="chip${ar.filter === c ? " active" : ""}" data-ar-filter="${escapeHtml(c)}">${escapeHtml(c)} <span class="chip-count">${ar.docs.filter(d => d.category === c).length}</span></button>`).join("")
      : "";

    if (ar.query.trim().length >= 2) {
      const r = ar.results;
      $("#ar-items").innerHTML = !r ? `<p class="muted cal-empty">Suche …</p>`
        : r.length ? `<ul class="ar-list">${r.map(h => row(ar.docs.find(d => d.id === h.id) || h, h.snippet)).join("")}</ul>`
        : `<p class="muted cal-empty">Nichts gefunden.</p>`;
      return;
    }
    // Tags, die im Archiv vorkommen (für Person, Steuerjahr usw.)
    const usedTags = ar.tags.filter(t => ar.docs.some(d => (d.tag_ids || []).includes(t.id)));
    if (ar.tagFilter && !usedTags.some(t => t.id === ar.tagFilter)) ar.tagFilter = "";
    // „Alle“ ohne Rezepte – die gibt es über ihren eigenen Chip
    const recipeCount = ar.filter ? 0 : ar.docs.filter(d => isRecipeCat(d.category)).length;
    const inCat = ar.filter ? ar.docs.filter(d => d.category === ar.filter) : ar.docs.filter(d => !isRecipeCat(d.category));
    $("#ar-tagchips").innerHTML = usedTags.length
      ? usedTags.map(t => `<button class="chip chip-tag${ar.tagFilter === t.id ? " active" : ""}" data-ar-tag="${t.id}" style="--tag:${escapeHtml(t.color)}"><span class="dot"></span>${escapeHtml(t.name)} <span class="chip-count">${inCat.filter(d => (d.tag_ids || []).includes(t.id)).length}</span></button>`).join("")
      : "";
    const list = ar.tagFilter ? inCat.filter(d => (d.tag_ids || []).includes(ar.tagFilter)) : inCat;
    const openRecipes = isRecipeCat(ar.filter) ? list.filter(d => !ar.recipeLinks.has(d.id)).length : 0;
    const recipeHint = recipeCount
      ? `<p class="muted small ar-recipe-hint">🍽️ ${recipeCount} Rezept${recipeCount === 1 ? "" : "e"} findest du unter ${[...new Set(ar.docs.filter(d => isRecipeCat(d.category)).map(d => `„${escapeHtml(d.category)}“`))].join(", ")}.</p>` : "";
    $("#ar-items").innerHTML = list.length
      ? (openRecipes ? `<div class="ar-recipe-bar"><span>🍽️ ${openRecipes} Rezept${openRecipes === 1 ? "" : "e"} noch nicht im Essensplan</span><button class="btn btn-small" id="btn-ar-recipes-all">Alle übernehmen</button></div>` : "") +
        (isRecipeCat(ar.filter) ? recipeList(list) : yearList(list)) + recipeHint
      : recipeHint || (ar.status && ar.status.connected ? `<div class="empty"><div class="empty-icon">🗄️</div>
          <p><strong>Noch keine Dokumente.</strong></p>
          <p class="muted small">Mit dem orangen + Verträge, Rechnungen oder Bescheide ablegen. Der Text in PDFs wird automatisch durchsuchbar.</p></div>` : "");
  }

  // Rezepte: alphabetisch, ohne Jahre
  function recipeList(list) {
    return `<ul class="ar-list">${[...list].sort((a, b) => a.title.localeCompare(b.title, "de", { numeric: true })).map(d => row(d)).join("")}</ul>`;
  }

  // Nach Jahren gruppiert, ältere Jahre zugeklappt; in „Alle“ nur die neuesten ar.limit
  function yearList(list) {
    const groups = new Map();
    for (const d of list) {
      const y = d.doc_date ? d.doc_date.slice(0, 4) : "";
      if (!groups.has(y)) groups.set(y, []);
      groups.get(y).push(d);
    }
    const years = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : b.localeCompare(a)));
    const autoOpen = new Set(years.filter(y => y).slice(0, 2));   // die zwei neuesten Jahre
    const limited = !ar.filter && !ar.tagFilter;
    let left = limited ? ar.limit : Infinity, hidden = 0;
    const html = years.map(y => {
      const docs = groups.get(y);
      const open = ar.years.has(y) ? ar.years.get(y) : (autoOpen.has(y) || years.length === 1 || (y === "" && years.length <= 2));
      let items = "";
      if (open) {
        // von Hand aufgeklappte Jahre ganz zeigen, sonst bis zur Grenze
        const manual = ar.years.get(y) === true;
        const show = manual ? docs : docs.slice(0, Math.max(0, left));
        if (!manual) { left -= show.length; hidden += docs.length - show.length; }
        items = show.length ? `<ul class="ar-list">${show.map(d => row(d)).join("")}</ul>` : "";
      }
      return `<section class="ar-year">
        <button type="button" class="ar-year-head" data-ar-year="${y}" aria-expanded="${open}">
          <span class="ar-year-arrow">${open ? "▾" : "▸"}</span>
          <span class="ar-year-name">${y || "Ohne Datum"}</span>
          <span class="chip-count">${docs.length}</span>
        </button>${items}</section>`;
    }).join("");
    return html + (hidden ? `<button type="button" class="btn btn-secondary btn-block ar-more" id="btn-ar-more">Weitere anzeigen (${hidden})</button>` : "");
  }

  let searchTimer = null;
  $("#ar-search").addEventListener("input", e => {
    ar.query = e.target.value;
    clearTimeout(searchTimer);
    if (ar.query.trim().length < 2) { ar.results = null; render(); return; }
    ar.results = null;
    render();
    searchTimer = setTimeout(async () => {
      const token = ++ar.token;
      const { data, error } = await sb.rpc("archive_search", { p_household: hid(), p_query: ar.query.trim() });
      if (token !== ar.token) return;
      ar.results = (error || !data) ? ar.docs.filter(d => d.title.toLowerCase().includes(ar.query.toLowerCase())).map(d => ({ id: d.id, title: d.title, snippet: "" })) : data;
      // Treffer über Tag-Namen ergänzen (z. B. „Tim“ oder „Steuer 2026“)
      const q = ar.query.trim().toLowerCase();
      const tagIds = ar.tags.filter(t => t.name.toLowerCase().includes(q)).map(t => t.id);
      if (tagIds.length) {
        const have = new Set(ar.results.map(r => r.id));
        ar.results = ar.results.concat(ar.docs.filter(d => !have.has(d.id) && (d.tag_ids || []).some(id => tagIds.includes(id)))
          .map(d => ({ id: d.id, title: d.title, snippet: "" })));
      }
      render();
    }, 300);
  });

  // ---------- PDF-Text ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement("script");
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error("PDF-Leser konnte nicht geladen werden."));
      document.head.appendChild(s);
    });
  }
  // ---------- Word (.docx) lesen – ohne Bibliothek ----------
  // .docx ist ein ZIP-Archiv; der Text steht in word/document.xml
  async function zipEntry(buf, wanted) {
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("Keine gültige Word-Datei.");
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen));
      if (name === wanted) {
        const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
        const data = new Uint8Array(buf, start, csize);
        if (method === 0) return new TextDecoder().decode(data);
        if (method === 8) {
          const out = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
          return new TextDecoder().decode(out);
        }
        throw new Error("Unbekannte Komprimierung in der Word-Datei.");
      }
      p += 46 + nlen + elen + clen;
    }
    return null;
  }
  async function docxText(blob) {
    const xml = await zipEntry(await blob.arrayBuffer(), "word/document.xml");
    if (!xml) return "";
    return xml
      .replace(/<w:tab\/>/g, "\t").replace(/<w:br\/>|<w:cr\/>/g, "\n").replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
      .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_TEXT);
  }
  const isDocx = (name, mime) => /\.docx$/i.test(name || "") || /wordprocessingml/.test(mime || "");
  const isPlain = (name, mime) => /^text\//.test(mime || "") || /\.(txt|md|csv)$/i.test(name || "");

  // Text aus PDF, Word oder Textdatei – { text, pages }
  async function extractText(blob, name, mime, progress = () => {}) {
    const r = await rawText(blob, name, mime, progress);
    return { ...r, text: cleanText(r.text) };
  }
  async function rawText(blob, name, mime, progress) {
    if (/pdf/i.test(mime || "") || /\.pdf$/i.test(name || "")) return pdfText(blob, progress);
    if (isDocx(name, mime)) return { text: await docxText(blob), pages: null };
    if (isPlain(name, mime) && blob.size < 2 * 1024 * 1024) return { text: (await blob.text()).slice(0, MAX_TEXT), pages: null };
    return { text: "", pages: null };
  }
  // Steuerzeichen (v. a. \u0000 aus PDFs) und kaputte Unicode-Reste mag die Datenbank nicht
  function cleanText(t) {
    let s = String(t || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, " ");
    s = typeof s.toWellFormed === "function" ? s.toWellFormed() : s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, " ");
    return s.replace(/[ \t]{2,}/g, " ").slice(0, 300000);
  }
  // Kürzlich gelöschte Dateien: HiDrive zeigt sie manchmal noch ein paar Minuten in der Liste
  const GONE_KEY = "pp_ar_gone", GONE_MS = 60 * 60 * 1000;
  const goneList = () => { try { return JSON.parse(storageGet(GONE_KEY) || "[]").filter(x => Date.now() - x.t < GONE_MS); } catch { return []; } };
  const markGone = path => { if (path) storageSet(GONE_KEY, JSON.stringify([...goneList(), { p: path.normalize("NFC"), t: Date.now() }].slice(-200))); };
  const isGone = path => goneList().some(x => x.p === String(path || "").normalize("NFC"));
  // Nur echte Kalendertage (kein 30.02.)
  const validDate = d => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "")) return null;
    const x = new Date(d + "T12:00:00Z");
    return !isNaN(x) && x.toISOString().slice(0, 10) === d ? d : null;
  };
  const canRead = (name, mime) => /pdf/i.test(mime || "") || /\.pdf$/i.test(name || "") || isDocx(name, mime) || isPlain(name, mime);

  async function pdfText(file, progress) {
    await loadScript(PDFJS);
    const lib = window.pdfjsLib;
    lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const pdf = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
    let text = "";
    for (let i = 1; i <= Math.min(pdf.numPages, 1000) && text.length < MAX_TEXT; i++) {
      progress(i, pdf.numPages);
      const tc = await (await pdf.getPage(i)).getTextContent();
      text += tc.items.map(it => it.str + (it.hasEOL ? "\n" : " ")).join("").replace(/[ \t]+/g, " ") + "\n\n";
    }
    return { text: text.replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_TEXT), pages: pdf.numPages };
  }

  // ---------- Kategorien = Unterordner in HiDrive ----------
  function catList() {
    const used = ar.docs.map(d => d.category).filter(Boolean);
    // Mit HiDrive-Ordnern: genau diese (plus schon benutzte), sonst die Vorschläge
    return [...new Set(ar.folders.length ? [...ar.folders, ...used] : [...used, ...CATEGORIES])].sort((a, b) => a.localeCompare(b, "de"));
  }
  function renderCats() {
    const cur = $("#form-ar").category.value.trim();
    const list = catList();
    $("#ar-cats").innerHTML = list.map(c => `<option value="${escapeHtml(c)}"></option>`).join("");
    $("#ar-cat-chips").innerHTML = list.map(c =>
      `<button type="button" class="chip${c === cur ? " active" : ""}" data-ar-cat="${escapeHtml(c)}">${ar.folders.includes(c) ? "📁 " : ""}${escapeHtml(c)}</button>`).join("");
  }
  async function loadFolders() {
    if (!(ar.status && ar.status.connected)) return;
    try { ar.folders = (await call("folders")).folders || []; } catch (err) { console.warn("Ordner:", err); }
  }
  $("#form-ar").category.addEventListener("input", renderCats);

  // ---------- Vorschau ----------
  let previewUrl = null, previewBack = null, previewToken = 0;
  async function showPreview(title, getBlob, mime, back) {
    const token = ++previewToken;
    previewBack = back;
    $("#arp-title").textContent = title;
    $("#btn-arp-back").hidden = !back;
    const body = $("#arp-body");
    body.innerHTML = `<p class="muted cal-empty">Vorschau wird geladen …</p>`;
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
    openSheet("sheet-ar-preview");
    try {
      const blob = await getBlob();
      if (token !== previewToken) return;
      const type = mime || blob.type || "";
      if (/^image\//.test(type) && !/heic/i.test(type)) {
        previewUrl = URL.createObjectURL(blob);
        body.innerHTML = `<img class="arp-img" src="${previewUrl}" alt="">`;
      } else if (/pdf/.test(type)) {
        await loadScript(PDFJS);
        const lib = window.pdfjsLib;
        lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        const pdf = await lib.getDocument({ data: await blob.arrayBuffer() }).promise;
        const max = Math.min(pdf.numPages, 5);
        body.innerHTML = "";
        const width = Math.min(body.clientWidth || 360, 900);
        for (let i = 1; i <= max; i++) {
          if (token !== previewToken) return;
          const page = await pdf.getPage(i);
          const v1 = page.getViewport({ scale: 1 });
          const scale = (width / v1.width) * Math.min(window.devicePixelRatio || 1, 2);
          const vp = page.getViewport({ scale });
          const c = document.createElement("canvas");
          c.className = "arp-page";
          c.width = vp.width; c.height = vp.height;
          body.appendChild(c);
          await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
        }
        if (pdf.numPages > max) body.insertAdjacentHTML("beforeend", `<p class="muted small">Vorschau zeigt die ersten ${max} von ${pdf.numPages} Seiten – „Öffnen“ zeigt alles.</p>`);
      } else if (/^text\//.test(type) && blob.size < 1024 * 1024) {
        body.innerHTML = `<pre class="arp-text">${escapeHtml(await blob.text())}</pre>`;
      } else {
        body.innerHTML = `<p class="muted cal-empty">Für diesen Dateityp gibt es keine Vorschau.${/heic/i.test(type) ? " (HEIC-Fotos kann der Browser nicht anzeigen.)" : ""}</p>`;
      }
    } catch (err) {
      if (token === previewToken) body.innerHTML = `<p class="muted cal-empty">${escapeHtml(err.message || "Vorschau nicht möglich.")}</p>`;
    }
  }
  $("#btn-arp-back").addEventListener("click", () => {
    previewToken++;
    if (previewBack) openSheet(previewBack); else closeSheets();
  });

  // ---------- KI: Angaben aus dem Inhalt vorschlagen ----------
  async function aiSuggest(text, fileName) {
    const { data, error } = await sb.functions.invoke("assist", { body: {
      action: "docmeta", text: text.slice(0, 20000), file_name: fileName,
      categories: catList(), tags: ar.tags.map(t => t.name)
    } });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); msg = j.error || msg; } catch { /* egal */ }
      throw new Error(msg);
    }
    return { ...data, tag_ids: (data.tags || []).map(n => (ar.tags.find(t => t.name === n) || {}).id).filter(Boolean) };
  }

  function aiStatus(msg, kind = "") {
    const el = $("#ar-ai-status");
    el.hidden = !msg;
    el.textContent = msg || "";
    el.className = "ar-ai-status small" + (kind ? " " + kind : "");
  }

  // Vorschlag ins Formular – von Hand Geändertes bleibt (außer bei „überschreiben“)
  function applySuggestion(s, overwrite) {
    const f = $("#form-ar");
    const set = (name, val) => { if (val && (overwrite || !ar.dirty.has(name))) f[name].value = val; };
    set("title", s.title);
    set("doc_date", s.doc_date);
    set("category", s.category);
    if (s.notes && (overwrite ? !f.notes.value.includes(s.notes) : !f.notes.value.trim())) {
      f.notes.value = f.notes.value.trim() ? `${f.notes.value.trim()}\n${s.notes}` : s.notes;
    }
    for (const id of s.tag_ids || []) ar.draftTags.add(id);
    renderCats();
    renderTagPicker();
    // Fristen-Vorschläge (nur neue, die es so noch nicht gibt)
    const have = ar.editing ? docDeadlines(ar.editing.id) : [];
    ar.sugDeadlines = (s.deadlines || []).filter(x => !have.some(h => h.due_date === x.due_date && h.kind === x.kind))
      .map(x => ({ ...x, on: true }));
    renderDocDeadlines();
  }

  async function readPending(file) {
    if (ar.textCache.has(file)) return ar.textCache.get(file);
    const r = await extractText(file, file.name, file.type, (i, total) => aiStatus(`📖 Text wird gelesen … ${i}/${total}`));
    ar.textCache.set(file, r);
    return r;
  }

  // Beim Auswählen einer einzelnen PDF gleich lesen und Vorschlag holen
  async function autoSuggest() {
    if (!ar.ai || ar.editing || ar.pending.length !== 1) { aiStatus(""); return; }
    const file = ar.pending[0];
    if (!canRead(file.name, file.type)) { aiStatus(""); return; }
    const token = ++ar.aiToken;
    try {
      const { text } = await readPending(file);
      if (token !== ar.aiToken) return;
      if (text.trim().length < 20) { aiStatus("Kein lesbarer Text (eingescannt?) – bitte die Angaben selbst eintragen.", "warn"); return; }
      aiStatus("✨ KI liest das Dokument …");
      const s = await aiSuggest(text, file.name);
      if (token !== ar.aiToken) return;
      applySuggestion(s, false);
      aiStatus("✨ Vorschlag übernommen – bitte kurz prüfen.", "ok");
    } catch (err) {
      if (token === ar.aiToken) aiStatus(`KI-Vorschlag nicht möglich: ${err.message}`, "warn");
    }
  }

  ["title", "doc_date", "category"].forEach(n => $("#form-ar")[n].addEventListener("input", () => ar.dirty.add(n)));
  $("#ar-ai-toggle").addEventListener("change", e => {
    ar.ai = e.target.checked;
    storageSet("pp_ar_ai", ar.ai ? "1" : "0");
    if (ar.ai) autoSuggest(); else { ar.aiToken++; aiStatus(""); }
  });

  // ---------- Ablegen / Bearbeiten ----------
  function renderTagPicker() {
    $("#ar-edit-tags").innerHTML = ar.tags.length
      ? ar.tags.map(t => `<button type="button" class="chip chip-tag${ar.draftTags.has(t.id) ? " active" : ""}" data-pick-ar-tag="${t.id}" style="--tag:${escapeHtml(t.color)}"><span class="dot"></span>${escapeHtml(t.name)}</button>`).join("")
      : `<span class="muted small">Noch keine Tags.</span>`;
  }
  function renderPending() {
    $("#ar-files").innerHTML = ar.pending.length
      ? ar.pending.map((f, i) => `<li class="file-row"><span class="file-open"><span class="file-icon">${fileIcon(f.type)}</span>
          <span class="file-text"><span class="file-name">${escapeHtml(f.name)}</span><span class="file-size">${sizeText(f.size)}</span></span></span>
          <button type="button" class="icon-btn small" data-ar-unpick="${i}" aria-label="Entfernen">✕</button></li>`).join("")
      : "";
    $("#ar-title-row").hidden = ar.pending.length > 1;
    $("#ar-multi-hint").hidden = ar.pending.length < 2;
  }

  function openAdd(files = []) {
    ar.mailDoc = null;
    ar.editing = null;
    ar.pending = [...files];
    ar.draftTags = new Set();
    const f = $("#form-ar");
    f.reset();
    f.category.value = ar.filter || "";
    renderCats();
    if (!ar.folders.length) loadFolders().then(renderCats);
    if (files.length === 1) f.title.value = splitName(files[0].name).title;
    ar.dirty = new Set();
    ar.textCache = new Map();
    ar.aiToken++;
    aiStatus("");
    $("#ar-ai-toggle").checked = ar.ai;
    $("#ar-sheet-title").textContent = "Dokument ablegen";
    $("#ar-file-block").hidden = false;
    $("#ar-detail").hidden = true;
    $("#btn-ar-save").textContent = "Ablegen";
    $("#btn-ar-delete").hidden = true;
    $("#form-ar").is_private.disabled = false;
    renderPending();
    renderTagPicker();
    ar.sugDeadlines = [];
    ar.dlEdit = null;
    renderDocDeadlines();
    openSheet("sheet-archive");
    autoSuggest();
  }

  function openDoc(id) {
    const d = ar.docs.find(x => x.id === id);
    if (!d) return;
    ar.editing = d;
    ar.pending = [];
    ar.draftTags = new Set(d.tag_ids || []);
    const f = $("#form-ar");
    f.reset();
    f.title.value = d.title;
    f.category.value = d.category;
    f.doc_date.value = d.doc_date || "";
    f.notes.value = d.notes || "";
    f.is_private.checked = d.is_private;
    f.is_private.disabled = d.created_by !== me();
    renderCats();
    if (!ar.folders.length) loadFolders().then(renderCats);
    $("#ar-sheet-title").textContent = d.title;
    $("#ar-file-block").hidden = true;
    $("#ar-title-row").hidden = false;
    $("#ar-multi-hint").hidden = true;
    $("#ar-detail").hidden = false;
    ar.dirty = new Set();
    ar.aiToken++;
    aiStatus("");
    $("#btn-ar-ai").hidden = !d.has_text;
    $("#btn-ar-recipe").hidden = !isRecipeCat(d.category);
    $("#btn-ar-recipe").textContent = ar.recipeLinks.has(d.id) ? "🍽️ Im Essensplan ✓ – neu auslesen" : "🍽️ In den Essensplan übernehmen";
    $("#ar-detail-file").innerHTML = `${fileIcon(d.mime || "")} ${escapeHtml(d.file_name)} · ${sizeText(d.size)}${d.pages ? ` · ${d.pages} Seiten` : ""}` +
      (/pdf/.test(d.mime || "") ? (d.has_text ? " · durchsuchbar ✓" : " · kein Text (eingescannt)") : "");
    $("#btn-ar-save").textContent = "Speichern";
    $("#btn-ar-delete").hidden = false;
    renderTagPicker();
    ar.sugDeadlines = [];
    ar.dlEdit = null;
    renderDocDeadlines();
    openSheet("sheet-archive");
  }

  $("#ar-file-input").addEventListener("change", e => {
    const files = [...e.target.files].filter(f => {
      if (f.size > MAX_FILE) { toast(`„${f.name}“ ist größer als 100 MB.`, true); return false; }
      return true;
    });
    e.target.value = "";
    if (!files.length) return;
    if ($("#sheet-archive").hidden) openAdd(files);
    else {
      ar.pending.push(...files);
      const f = $("#form-ar");
      if (ar.pending.length === 1 && !f.title.value) f.title.value = splitName(files[0].name).title;
      renderPending();
      autoSuggest();
    }
  });

  $("#sheet-archive").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.pickArTag) {
      const id = b.dataset.pickArTag;
      ar.draftTags.has(id) ? ar.draftTags.delete(id) : ar.draftTags.add(id);
      renderTagPicker();
    } else if (b.dataset.arUnpick !== undefined) {
      ar.pending.splice(+b.dataset.arUnpick, 1);
      renderPending();
    } else if (b.id === "btn-ar-pick") {
      $("#ar-file-input").click();
    } else if (b.id === "btn-ar-tag-add") {
      addTag();
    } else if (b.dataset.arCat !== undefined) {
      $("#form-ar").category.value = b.dataset.arCat;
      renderCats();
    } else if (b.id === "btn-ar-sub") {
      if (!ar.editing || !PP.subs) return;
      const id = ar.editing.id;
      closeSheets();
      PP.subs.fromDoc(id);
    } else if (b.id === "btn-ar-recipe") {
      const d = ar.editing;
      b.disabled = true;
      aiStatus("🍽️ Rezept wird ausgelesen …");
      try {
        const r = await toRecipe(d, msg => aiStatus(msg));
        aiStatus(`🍽️ „${r.name}“ ist im Essensplan – ${r.count} Zutaten.`, "ok");
        b.textContent = "🍽️ Im Essensplan ✓ – neu auslesen";
        render();
      } catch (err) {
        aiStatus(`Rezept nicht übernommen: ${err.message}`, "warn");
      } finally { b.disabled = false; }
    } else if (b.id === "btn-ar-ai") {
      const d = ar.editing;
      b.disabled = true;
      aiStatus("✨ KI liest das Dokument …");
      try {
        const { data: row, error } = await sb.from("archive_docs").select("text_content").eq("id", d.id).single();
        if (error) throw error;
        if (!row.text_content || row.text_content.trim().length < 20) throw new Error("Dieses Dokument hat keinen lesbaren Text (eingescannt oder Foto).");
        applySuggestion(await aiSuggest(row.text_content, d.file_name), true);
        aiStatus("✨ Vorschlag eingetragen – mit „Speichern“ übernehmen.", "ok");
      } catch (err) {
        aiStatus(`KI-Vorschlag nicht möglich: ${err.message}`, "warn");
      } finally { b.disabled = false; }
    } else if (b.id === "btn-ar-preview") {
      const d = ar.editing;
      showPreview(d.title, () => downloadBlob(d), d.mime, "sheet-archive");
    } else if (b.id === "btn-ar-open") {
      openFile(ar.editing, false);
    } else if (b.id === "btn-ar-share") {
      openFile(ar.editing, true);
    } else if (b.id === "btn-ar-delete") {
      const d = ar.editing;
      if (!d || !confirm(`„${d.title}“ löschen? Die Datei wird auch aus HiDrive entfernt.`)) return;
      try {
        await call("delete", { doc_id: d.id });
      } catch (err) {
        if (!confirm(`${err.message}\n\nEintrag trotzdem aus der App entfernen?`)) return;
        await call("delete", { doc_id: d.id, force: true });
      }
      markGone(d.file_path);
      ar.docs = ar.docs.filter(x => x.id !== d.id);
      closeSheets();
      toast("Gelöscht.");
      render();
    }
  });

  async function addTag() {
    const input = $("#form-ar").new_tag;
    const name = input.value.trim().slice(0, 40);
    if (!name) return;
    let tag = ar.tags.find(t => t.name.toLowerCase() === name.toLowerCase());
    if (!tag) {
      const { data, error } = await sb.from("event_tags").insert({ household_id: hid(), name, color: TAG_COLORS[ar.tags.length % TAG_COLORS.length] }).select("id, name, color").single();
      if (error) { toast(translateError(error), true); return; }
      tag = data; ar.tags.push(tag);
    }
    ar.draftTags.add(tag.id);
    input.value = "";
    renderTagPicker();
  }
  $("#form-ar").new_tag.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); addTag(); } });

  $("#form-ar").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      const btn = $("#btn-ar-save");
      const meta = {
        category: f.category.value.trim().slice(0, 60) || "Sonstiges",
        doc_date: f.doc_date.value || null,
        notes: f.notes.value.trim().slice(0, 2000),
        tag_ids: [...ar.draftTags].filter(id => ar.tags.some(t => t.id === id))
      };
      if (!f.is_private.disabled) meta.is_private = f.is_private.checked;

      // Bearbeiten
      if (ar.editing) {
        const title = f.title.value.trim();
        if (!title) throw new Error("Bitte einen Titel eingeben.");
        const d0 = ar.editing;
        const wantName = nameFor(title, meta.doc_date, meta.category, d0.file_name);
        if (ar.status && ar.status.connected &&
            (meta.category !== d0.category || !sameName(d0.file_name, wantName))) {
          // Datei in HiDrive in den Ordner der Kategorie verschieben und nach Datum + Titel benennen
          const r = await call("place", { doc_id: d0.id, category: meta.category, title: title.slice(0, 200), doc_date: meta.doc_date });
          meta.category = r.category;
          if (r.moved && !ar.folders.includes(r.category)) ar.folders.push(r.category);
        }
        const { error } = await sb.from("archive_docs").update({ ...meta, title: title.slice(0, 200) }).eq("id", ar.editing.id);
        if (error) throw error;
        await saveSuggested(ar.editing.id);
        closeSheets();
        toast("Gespeichert.");
        await loadAll(); render();
        return;
      }

      // Ablegen
      if (!ar.pending.length) throw new Error("Bitte zuerst eine Datei auswählen.");
      let done = 0;
      try {
        for (const file of ar.pending) {
          const n = ar.pending.length > 1 ? ` (${done + 1}/${ar.pending.length})` : "";
          let text = "", pages = null;
          const isPdf = /pdf/i.test(file.type) || /\.pdf$/i.test(file.name);
          if (ar.textCache.has(file)) {
            ({ text, pages } = ar.textCache.get(file));
          } else if (canRead(file.name, file.type)) {
            try {
              ({ text, pages } = await extractText(file, file.name, file.type, (i, total) => { btn.textContent = `Text wird gelesen${n} … ${i}/${total}`; }));
            } catch (err) { console.warn("Text:", err); }
          }
          btn.textContent = `Wird in HiDrive abgelegt${n} …`;
          const parts = splitName(file.name);
          const title = (ar.pending.length === 1 && f.title.value.trim()) || parts.title;
          const date = meta.doc_date || parts.date;
          const up = await uploadFile(file, meta.category, nameFor(title, date, meta.category, file.name));
          const { data: newDoc, error } = await sb.from("archive_docs").insert({
            household_id: hid(), ...meta, doc_date: date, is_private: !!meta.is_private,
            title: title.slice(0, 200), file_name: (up.name || file.name).slice(0, 255), file_path: up.path,
            size: file.size, mime: file.type || (isPdf ? "application/pdf" : ""), pages, text_content: text
          }).select("id").single();
          if (error) {
            if (/archive_docs/.test(error.message || "")) throw new Error("Bitte zuerst das SQL aus Schritt 30 in Supabase ausführen.");
            throw error;
          }
          if (ar.pending.length === 1 && newDoc) await saveSuggested(newDoc.id);
          done++;
        }
      } finally {
        btn.textContent = "Ablegen";
        if (done) { await loadAll(); render(); loadFolders(); }
      }
      closeSheets();
      toast(done === 1 ? "Dokument abgelegt." : `${done} Dokumente abgelegt.`);
      // kam aus einer Mail → dort als abgelegt merken
      if (done && ar.mailDoc) { const id = ar.mailDoc; ar.mailDoc = null; markMail(id, "abgelegt"); }
    });
  });

  // Öffnen: Fenster sofort öffnen (sonst blockiert Safari), dann füllen
  async function openFile(doc, share) {
    if (!doc) return;
    const win = share ? null : window.open("", "_blank");
    try {
      if (win) win.document.write("<p style='font:16px -apple-system,sans-serif;padding:20px'>Dokument wird aus HiDrive geladen …</p>");
      const blob = await downloadBlob(doc);
      if (share && navigator.canShare) {
        const file = new File([blob], doc.file_name, { type: blob.type });
        if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: doc.title }); return; }
      }
      const url = URL.createObjectURL(blob);
      if (win) win.location.href = url;
      else {
        const a = document.createElement("a");
        a.href = url; a.download = doc.file_name;
        document.body.appendChild(a); a.click(); a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    } catch (err) {
      if (win) win.close();
      if (err && err.name === "AbortError") return;
      toast(err.message || "Öffnen fehlgeschlagen.", true);
    }
  }

  // ---------- Klicks ----------
  $("#view-archive").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.arFilter !== undefined) { ar.filter = b.dataset.arFilter; ar.limit = 50; storageSet("pp_ar_filter", ar.filter); render(); return; }
    if (b.dataset.arYear !== undefined) {
      const y = b.dataset.arYear;
      ar.years.set(y, b.getAttribute("aria-expanded") !== "true");
      render();
      return;
    }
    if (b.id === "btn-ar-more") { ar.limit += 50; render(); return; }
    if (b.dataset.arTag) { ar.tagFilter = ar.tagFilter === b.dataset.arTag ? "" : b.dataset.arTag; storageSet("pp_ar_tag", ar.tagFilter); render(); return; }
    if (b.dataset.arDoc) { openDoc(b.dataset.arDoc); return; }
    if (b.id === "btn-ar-add") { openAdd(); return; }
    if (b.id === "btn-ar-retry") {
      b.disabled = true;
      ar.status = await call("status").catch(err => ({ error: err.message || "Unbekannter Fehler" }));
      render(); renderFooter();
      return;
    }
    if (b.id === "btn-ar-connect" || b.id === "btn-ar-relogin") { openConnect(); return; }
    if (b.id === "btn-ar-import") { openImport(); return; }
    if (b.id === "btn-ar-sync") {
      b.disabled = true; b.textContent = "🔄 Wird abgeglichen …";
      try {
        const r = await call("scan");
        if (r.fixed) { await loadAll(); render(); }
        toast([r.fixed ? `${r.fixed} Eintr${r.fixed === 1 ? "ag" : "äge"} an HiDrive angepasst` : "Alles passt zu HiDrive",
          r.files && r.files.filter(f => !isGone(f.path)).length ? `${r.files.filter(f => !isGone(f.path)).length} neue Datei${r.files.filter(f => !isGone(f.path)).length === 1 ? "" : "en"} zum Übernehmen` : "",
          r.missing ? `${r.missing} Datei${r.missing === 1 ? "" : "en"} in HiDrive nicht gefunden` : ""].filter(Boolean).join(" · ") + ".", !!r.missing);
      } catch (err) { toast(err.message, true); }
      finally { renderFooter(); }
      return;
    }
    if (b.id === "btn-ar-recipes-all") { recipesAll(b); return; }
    if (b.id === "btn-ar-rename-all") { renameAll(b); return; }
    if (b.id === "btn-ar-disconnect") {
      if (!confirm("HiDrive-Verbindung trennen? Die Dateien bleiben in HiDrive, sind in der App aber erst nach dem erneuten Verbinden wieder abrufbar.")) return;
      try { await call("disconnect"); ar.status = { ...ar.status, connected: false }; render(); renderFooter(); toast("Verbindung getrennt."); }
      catch (err) { toast(err.message, true); }
    }
  });

  function renderFooter() {
    const s = ar.status;
    // Übernehmen und Abgleichen oben über der Suche
    const top = $("#ar-actions");
    top.hidden = !(s && s.connected);
    top.innerHTML = s && s.connected
      ? `<button class="btn btn-small" id="btn-ar-import">📥 Aus HiDrive übernehmen</button><button class="btn btn-small" id="btn-ar-sync">🔄 Mit HiDrive abgleichen</button>`
      : "";
    $("#ar-footer").innerHTML = s && s.connected
      ? `<p class="muted small">📂 HiDrive${s.alias ? " · " + escapeHtml(s.alias) : ""} · Ordner „${escapeHtml((s.folder || "").split("/").pop())}“${s.can_manage ? ` · <button class="link" id="btn-ar-rename-all">Dateinamen angleichen</button> · <button class="link" id="btn-ar-relogin">Zugang ändern</button> · <button class="link" id="btn-ar-disconnect">Trennen</button>` : ""}</p>`
      : "";
  }

  // ---------- Rezepte → Essensplan ----------
  // Foto (auch HEIC in Safari) als verkleinertes JPEG für die KI
  async function imageForAi(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      try { await img.decode(); } catch { throw new Error("Dieses Bild kann der Browser nicht lesen (HEIC? – bitte in Safari öffnen oder als JPEG ablegen)."); }
      return drawJpeg(img, img.naturalWidth, img.naturalHeight);
    } finally { URL.revokeObjectURL(url); }
  }
  function drawJpeg(src, w, h) {
    const s = Math.min(1, 1568 / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85).split(",")[1];
  }
  // Eingescannte PDF ohne Text: erste Seite als Bild
  async function pdfPageImage(blob) {
    await loadScript(PDFJS);
    const lib = window.pdfjsLib;
    lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const pdf = await lib.getDocument({ data: await blob.arrayBuffer() }).promise;
    const page = await pdf.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 1568 / Math.max(v1.width, v1.height) });
    const c = document.createElement("canvas");
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    return drawJpeg(c, c.width, c.height);
  }

  async function recipeSource(doc, status) {
    const { data } = await sb.from("archive_docs").select("text_content").eq("id", doc.id).single();
    const stored = (data && data.text_content) || "";
    if (stored.trim().length >= 40) return { text: stored };
    const mime = doc.mime || "";
    status("📥 Datei wird aus HiDrive geladen …");
    const blob = await downloadBlob(doc);
    if (/^image\//.test(mime) || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(doc.file_name)) return { image: await imageForAi(blob) };
    if (canRead(doc.file_name, mime)) {
      const r = await extractText(blob, doc.file_name, mime);
      if (r.text.trim().length >= 40) {
        // gleich für die Suche merken
        sb.from("archive_docs").update({ text_content: r.text, pages: r.pages }).eq("id", doc.id).then(() => {});
        return { text: r.text };
      }
      if (/pdf/i.test(mime) || /\.pdf$/i.test(doc.file_name)) return { image: await pdfPageImage(blob) };
    }
    throw new Error("Aus diesem Dateityp lässt sich kein Rezept lesen (z. B. alte .doc-Dateien – bitte als .docx oder PDF speichern).");
  }

  async function toRecipe(doc, status = () => {}) {
    const src = await recipeSource(doc, status);
    status(src.image ? "✨ KI liest das Foto …" : "✨ KI liest das Rezept …");
    const { data, error } = await sb.functions.invoke("assist", { body: { action: "recipe", ...src, file_name: doc.file_name } });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); msg = j.error || msg; } catch { /* egal */ }
      throw new Error(msg);
    }
    const row = {
      name: data.name.slice(0, 120), servings: data.servings,
      ingredients: (data.ingredients || []).map(s => s.slice(0, 120)).join("\n").slice(0, 5000),
      instructions: (data.instructions || "").slice(0, 20000), archive_doc_id: doc.id
    };
    const known = ar.recipeLinks.get(doc.id);
    let res;
    if (known) res = await sb.from("recipes").update(row).eq("id", known).select("id").single();
    else res = await sb.from("recipes").insert({ ...row, household_id: hid() }).select("id").single();
    if (res.error) {
      if (/archive_doc_id/.test(res.error.message || "")) throw new Error("Bitte zuerst das SQL aus Schritt 35 in Supabase ausführen.");
      if (/recipes/.test(res.error.message || "")) throw new Error("Bitte zuerst das SQL aus Schritt 32 in Supabase ausführen.");
      throw res.error;
    }
    ar.recipeLinks.set(doc.id, res.data.id);
    return { name: row.name, count: (data.ingredients || []).length };
  }

  async function recipesAll(btn) {
    const todo = ar.docs.filter(d => d.category === ar.filter && !ar.recipeLinks.has(d.id));
    if (!todo.length) return;
    if (!confirm(`${todo.length} Rezept${todo.length === 1 ? "" : "e"} von der KI auslesen und in den Essensplan übernehmen?`)) return;
    btn.disabled = true;
    let ok = 0;
    const bad = [];
    for (const d of todo) {
      btn.textContent = `${ok + bad.length + 1}/${todo.length} …`;
      try { await toRecipe(d); ok++; } catch (err) { console.warn(d.file_name, err); bad.push(`${d.title}: ${err.message}`); }
    }
    render();
    toast(bad.length ? `${ok} übernommen, ${bad.length} nicht: ${bad.slice(0, 2).join(" · ")}${bad.length > 2 ? " …" : ""}` : `${ok} Rezept${ok === 1 ? "" : "e"} im Essensplan.`, !!bad.length);
  }

  // Für den Essensplan: Original eines Rezepts anzeigen
  PP.archiveDoc = {
    async preview(docId, back) {
      const { data: doc, error } = await sb.from("archive_docs").select("id, title, mime, file_name").eq("id", docId).maybeSingle();
      if (error || !doc) { toast("Das Original ist im Archiv nicht mehr vorhanden.", true); return; }
      showPreview(doc.title, () => downloadBlob(doc), doc.mime, back);
    }
  };

  // ---------- Alle Dateinamen an Datum + Titel angleichen ----------
  async function renameAll(btn) {
    const todo = ar.docs.filter(d => !sameName(d.file_name, nameFor(d.title, d.doc_date, d.category, d.file_name)));
    if (!todo.length) { toast("Alle Dateinamen passen schon zu Datum und Titel."); return; }
    const ex = todo[0];
    if (!confirm(`${todo.length} Datei${todo.length === 1 ? "" : "en"} in HiDrive umbenennen?\n\nBeispiel:\n${ex.file_name}\n→ ${nameFor(ex.title, ex.doc_date, ex.category, ex.file_name)}`)) return;
    btn.disabled = true;
    let ok = 0, bad = 0;
    for (const d of todo) {
      btn.textContent = `Umbenennen … ${ok + bad + 1}/${todo.length}`;
      try { await call("place", { doc_id: d.id }); ok++; } catch (err) { console.warn(d.file_name, err); bad++; }
    }
    await loadAll(); render(); renderFooter();
    toast(bad ? `${ok} umbenannt, ${bad} nicht möglich (Datei fehlt in HiDrive?).` : `${ok} Datei${ok === 1 ? "" : "en"} umbenannt.`, !!bad);
  }

  // ---------- Aus HiDrive übernehmen ----------
  const imp = { files: [], picked: new Set(), tags: new Set(), busy: false };
  const MIME = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", gif: "image/gif", webp: "image/webp",
    txt: "text/plain", csv: "text/csv", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pages: "application/vnd.apple.pages", zip: "application/zip" };
  const mimeOf = f => {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    return MIME[ext] || (f.type && !/directory/i.test(f.type) ? f.type : "");
  };

  function renderImport() {
    const list = $("#ar-imp-list");
    if (!imp.files.length) {
      list.innerHTML = "";
      $("#ar-imp-opts").hidden = true;
      return;
    }
    list.innerHTML = imp.files.map((f, i) => `<li class="ar-imp-li"><button type="button" class="icon-btn small ar-imp-eye" data-imp-preview="${i}" aria-label="Vorschau" title="Vorschau">👁</button><label class="ar-imp-row">
        <input type="checkbox" data-imp="${i}"${imp.picked.has(i) ? " checked" : ""}>
        <span class="file-icon">${fileIcon(mimeOf(f))}</span>
        <span class="ar-imp-text"><span class="ar-imp-name">${escapeHtml(f.name)}</span>
        <span class="muted small">${escapeHtml(f.folder || "Sonstiges")} · ${escapeHtml(sizeText(f.size))}${f.modified ? " · " + escapeHtml(dateText(f.modified.slice(0, 10))) : ""}</span></span>
      </label></li>`).join("");
    $("#ar-imp-tags").innerHTML = ar.tags.length
      ? ar.tags.map(t => `<button type="button" class="chip chip-tag${imp.tags.has(t.id) ? " active" : ""}" data-imp-tag="${t.id}" style="--tag:${escapeHtml(t.color)}"><span class="dot"></span>${escapeHtml(t.name)}</button>`).join("")
      : `<span class="muted small">Noch keine Tags.</span>`;
    $("#ar-imp-opts").hidden = false;
    $("#btn-ar-imp").textContent = imp.picked.size ? `${imp.picked.size} übernehmen` : "Nichts ausgewählt";
    $("#btn-ar-imp").disabled = !imp.picked.size || imp.busy;
  }

  async function openImport() {
    imp.files = []; imp.picked = new Set(); imp.tags = new Set();
    $("#form-ar-import").reset();
    $("#ar-imp-info").textContent = "HiDrive-Ordner wird durchsucht …";
    renderImport();
    openSheet("sheet-ar-import");
    try {
      const r = await call("scan");
      if (r.fixed) { await loadAll(); render(); }
      imp.files = (r.files || []).filter(f => !isGone(f.path));
      imp.picked = new Set(imp.files.map((_, i) => i));
      $("#ar-imp-info").textContent = imp.files.length
        ? `${imp.files.length} neue Datei${imp.files.length === 1 ? "" : "en"} im Ordner „${(r.root || "").split("/").pop()}“ gefunden.`
        : `Keine neuen Dateien – alles im Ordner „${(r.root || "").split("/").pop()}“ ist schon im Archiv.`;
      if (r.fixed) $("#ar-imp-info").textContent += ` ${r.fixed} vorhandene Eintr${r.fixed === 1 ? "ag" : "äge"} an HiDrive angepasst (Ordner/Name).`;
    } catch (err) {
      $("#ar-imp-info").textContent = err.message;
    }
    renderImport();
  }

  async function fetchBlob(path) {
    const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/hidrive`, {
      method: "POST",
      headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ action: "fetch", path })
    });
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `Lesen fehlgeschlagen (${res.status}).`); }
    return await res.blob();
  }

  $("#sheet-ar-import").addEventListener("change", e => {
    const c = e.target.closest("[data-imp]");
    if (!c) return;
    const i = +c.dataset.imp;
    c.checked ? imp.picked.add(i) : imp.picked.delete(i);
    renderImport();
  });
  $("#sheet-ar-import").addEventListener("click", e => {
    const pv = e.target.closest("[data-imp-preview]");
    if (pv) {
      const file = imp.files[+pv.dataset.impPreview];
      if (file) showPreview(file.name, () => fetchBlob(file.path), mimeOf(file), "sheet-ar-import");
      return;
    }
    const t = e.target.closest("[data-imp-tag]");
    if (!t) return;
    const id = t.dataset.impTag;
    imp.tags.has(id) ? imp.tags.delete(id) : imp.tags.add(id);
    renderImport();
  });

  $("#form-ar-import").addEventListener("submit", async e => {
    e.preventDefault();
    if (imp.busy || !imp.picked.size) return;
    const f = e.target, btn = $("#btn-ar-imp");
    const chosen = [...imp.picked].sort((a, b) => a - b).map(i => imp.files[i]);
    imp.busy = true; btn.disabled = true;
    let done = 0, aiFail = "", failMsg = "";
    const failed = [];
    try {
      for (const file of chosen) {
        const n = `${done + failed.length + 1}/${chosen.length}`;
        const mime = mimeOf(file);
        let text = "", pages = null;
        if (canRead(file.name, mime) && file.size <= 30 * 1024 * 1024) {
          try {
            btn.textContent = `Wird gelesen ${n} …`;
            const blob = await fetchBlob(file.path);
            ({ text, pages } = await extractText(blob, file.name, mime, (i, total) => { btn.textContent = `Text wird gelesen ${n} … ${i}/${total}`; }));
          } catch (err) { console.warn("Text:", err); }
        }
        const parts = splitName(file.name);
        let sug = null;
        if (f.ai.checked && text.trim().length >= 20) {
          btn.textContent = `✨ KI liest ${n} …`;
          try { sug = await aiSuggest(text, file.name); } catch (err) { console.warn("KI:", err); aiFail = err.message; }
        }
        btn.textContent = `Wird übernommen ${n} …`;
        // Unterordner bleibt die Kategorie; nur Dateien direkt im Archiv-Ordner bekommen die KI-Kategorie
        const category = (file.folder || (sug && sug.category) || "Sonstiges").slice(0, 60);
        const tagIds = [...new Set([...imp.tags, ...((sug && sug.tag_ids) || [])])].filter(id => ar.tags.some(t => t.id === id));
        const rec = {
          household_id: hid(), title: (((sug && sug.title) || "").trim() || parts.title).slice(0, 200), category,
          doc_date: validDate(sug && sug.doc_date) || validDate(parts.date) || validDate(file.modified ? file.modified.slice(0, 10) : null),
          notes: ((sug && sug.notes) || "").slice(0, 2000),
          tag_ids: tagIds, is_private: f.is_private.checked,
          file_name: file.name.slice(0, 255), file_path: file.path, size: file.size || 0, mime, pages, text_content: text
        };
        let { data: row, error } = await sb.from("archive_docs").insert(rec).select("id, title, doc_date, file_name").single();
        // Zweiter Versuch ohne ausgelesenen Text (falls der die Datenbank stört)
        if (error && text) ({ data: row, error } = await sb.from("archive_docs").insert({ ...rec, text_content: "" }).select("id, title, doc_date, file_name").single());
        if (error) { console.warn(file.name, error); failed.push(file.name); if (!failMsg) failMsg = translateError(error); continue; }
        done++;
        if (sug) {
          const dls = (sug.deadlines || []).map(x => dlRow(row.id, x));
          if (dls.length && ar.deadlines) await sb.from("archive_deadlines").insert(dls);
          sb.from("archive_docs").update({ deadlines_checked: true }).eq("id", row.id).then(() => {});
        }
        const wrongFolder = category !== (file.folder || "");
        const wrongName = f.rename.checked && !sameName(row.file_name, nameFor(row.title, row.doc_date, category, row.file_name));
        if (wrongFolder || wrongName) {
          btn.textContent = `Wird einsortiert ${n} …`;
          try { await call(f.rename.checked ? "place" : "move", { doc_id: row.id, category }); } catch (err) { console.warn("Einsortieren:", err); }
        }
      }
    } finally {
      imp.busy = false;
      if (done) { await loadAll(); render(); }
    }
    closeSheets();
    toast(failed.length
      ? `${done} übernommen, ${failed.length} fehlgeschlagen: ${failed.slice(0, 3).join(", ")}${failed.length > 3 ? " …" : ""}${failMsg ? ` – Grund: ${failMsg}` : ""}`
      : `${done} Dokument${done === 1 ? "" : "e"} übernommen.${aiFail ? ` KI-Vorschläge teilweise nicht möglich: ${aiFail}` : ""}`, !!failed.length || !!aiFail);
  });


  // =========================================================
  // Fristen & Garantien (Schritt 45)
  // =========================================================
  const DL_KINDS = { kuendigung: ["📝", "Kündigen bis"], vertragsende: ["📄", "Vertrag endet"], garantie: ["🛡️", "Garantie endet"], ablauf: ["🪪", "Läuft ab"], frist: ["⏰", "Frist"] };
  const DL_HINT = /kündig|laufzeit|vertrag|garantie|gewährleist|frist|gültig bis|gültig vom|ablauf|läuft ab|verlänger|widerspruch|einspruch|police|versicherungs|abonnement|abo\b|mindestlaufzeit/i;
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const daysTo = iso => Math.round((new Date(iso + "T12:00:00") - new Date(todayIso() + "T12:00:00")) / 864e5);
  const inDays = n => n < 0 ? `vor ${-n} Tag${n === -1 ? "" : "en"}` : n === 0 ? "heute" : n === 1 ? "morgen" : `in ${n} Tagen`;
  const docDeadlines = id => (ar.deadlines || []).filter(x => x.doc_id === id).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const dlRow = (docId, x) => ({ household_id: hid(), doc_id: docId, kind: x.kind, title: String(x.title).slice(0, 160), due_date: x.due_date,
    renew_months: x.renew_months || 0, note: String(x.note || "").slice(0, 500), remind_days: x.kind === "garantie" || x.kind === "ablauf" ? 60 : 30 });

  async function saveSuggested(docId) {
    const list = (ar.sugDeadlines || []).filter(x => x.on);
    ar.sugDeadlines = [];
    if (!list.length || !ar.deadlines) return;
    const { error } = await sb.from("archive_deadlines").insert(list.map(x => dlRow(docId, x)));
    if (error) toast(`Fristen nicht gespeichert: ${translateError(error)}`, true);
    else toast(`⏰ ${list.length} Frist${list.length === 1 ? "" : "en"} gespeichert – du wirst rechtzeitig erinnert.`);
  }

  function dlLine(x, withDoc) {
    const [icon, label] = DL_KINDS[x.kind] || DL_KINDS.frist;
    const n = daysTo(x.due_date);
    const doc = withDoc && ar.docs.find(d => d.id === x.doc_id);
    return `<span class="dl-icon">${icon}</span><span class="dl-main"><span class="dl-title${x.done ? " done" : ""}">${escapeHtml(x.title)}</span>
      <span class="ar-sub">${label} ${dateText(x.due_date)}${x.done ? " · ✓ erledigt" : ` · <strong class="${n <= 7 ? "dl-soon" : ""}">${inDays(n)}</strong>`}${x.renew_months ? ` · verlängert sich um ${x.renew_months} Mon.` : ""}${x.note ? " · " + escapeHtml(x.note) : ""}${doc ? ` · 📄 ${escapeHtml(doc.title)}` : ""}</span></span>`;
  }

  function dlForm(x) {
    const v = x || { kind: "kuendigung", title: "", due_date: "", remind_days: 30, renew_months: 0, note: "" };
    return `<div class="dl-form" data-dl-form="${x ? x.id : "new"}">
      <div class="form-row form-row-even">
        <label>Art <select name="kind">${Object.entries(DL_KINDS).map(([k, [i, l]]) => `<option value="${k}"${v.kind === k ? " selected" : ""}>${i} ${l}</option>`).join("")}</select></label>
        <label>Datum <input type="date" name="due_date" value="${escapeHtml(v.due_date || "")}"></label>
      </div>
      <label>Bezeichnung <input type="text" name="title" maxlength="160" value="${escapeHtml(v.title)}" placeholder="z. B. Kfz-Versicherung kündigen"></label>
      <div class="form-row form-row-even">
        <label>Erinnern <select name="remind_days">${[[7, "1 Woche vorher"], [14, "2 Wochen vorher"], [30, "1 Monat vorher"], [60, "2 Monate vorher"], [90, "3 Monate vorher"]].map(([d, l]) => `<option value="${d}"${+v.remind_days === d ? " selected" : ""}>${l}</option>`).join("")}</select></label>
        <label>Verlängert sich <select name="renew_months">${[[0, "nein"], [1, "monatlich"], [12, "um 1 Jahr"], [24, "um 2 Jahre"]].map(([m, l]) => `<option value="${m}"${+v.renew_months === m ? " selected" : ""}>${l}</option>`).join("")}</select></label>
      </div>
      <label>Notiz <input type="text" name="note" maxlength="500" value="${escapeHtml(v.note || "")}" placeholder="z. B. 3 Monate zum Jahresende"></label>
      <div class="btn-row"><button type="button" class="btn btn-primary btn-small" data-dl-save>Speichern</button><button type="button" class="link" data-dl-cancel>Abbrechen</button></div>
    </div>`;
  }

  // Block im Dokument-Blatt
  function renderDocDeadlines() {
    const box = $("#ar-deadlines");
    if (!box) return;
    if (!ar.deadlines) { box.hidden = true; return; }
    const d = ar.editing;
    const list = d ? docDeadlines(d.id) : [];
    const sug = ar.sugDeadlines || [];
    box.hidden = !d && !sug.length;
    box.innerHTML = `<h3 class="sheet-sub">⏰ Fristen & Garantien</h3>
      ${list.map(x => ar.dlEdit === x.id ? dlForm(x) : `<div class="dl-row">${dlLine(x)}
        <button type="button" class="icon-btn small" data-dl-done="${x.id}" title="${x.done ? "Wieder offen" : "Erledigt"}" aria-label="Erledigt">${x.done ? "↺" : "✓"}</button>
        <button type="button" class="icon-btn small" data-dl-edit="${x.id}" aria-label="Bearbeiten">✏️</button>
        <button type="button" class="icon-btn small" data-dl-del="${x.id}" aria-label="Löschen">✕</button></div>`).join("")}
      ${sug.length ? `<p class="muted small">✨ Die KI hat ${sug.length === 1 ? "eine Frist" : "diese Fristen"} gefunden – wird beim Speichern übernommen:</p>
        ${sug.map((x, i) => `<label class="dl-row dl-sug"><input type="checkbox" data-dl-sug="${i}"${x.on ? " checked" : ""}>${dlLine(x)}</label>`).join("")}` : ""}
      ${d ? (ar.dlEdit === "new" ? dlForm(null) : `<button type="button" class="link small" data-dl-add>+ Frist hinzufügen</button>`) : ""}`;
  }

  $("#ar-deadlines").addEventListener("change", e => {
    const c = e.target.closest("[data-dl-sug]");
    if (c) ar.sugDeadlines[+c.dataset.dlSug].on = c.checked;
  });
  $("#ar-deadlines").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-dl-add")) { ar.dlEdit = "new"; renderDocDeadlines(); return; }
    if (b.hasAttribute("data-dl-cancel")) { ar.dlEdit = null; renderDocDeadlines(); return; }
    if (b.dataset.dlEdit) { ar.dlEdit = b.dataset.dlEdit; renderDocDeadlines(); return; }
    if (b.dataset.dlDel) {
      if (!confirm("Diese Frist löschen?")) return;
      const { error } = await sb.from("archive_deadlines").delete().eq("id", b.dataset.dlDel);
      if (error) { toast(translateError(error), true); return; }
      ar.deadlines = ar.deadlines.filter(x => x.id !== b.dataset.dlDel);
      renderDocDeadlines(); renderDeadlineBar(); return;
    }
    if (b.dataset.dlDone) { await toggleDone(b.dataset.dlDone); renderDocDeadlines(); return; }
    if (b.hasAttribute("data-dl-save")) {
      const f = b.closest(".dl-form");
      const v = n => f.querySelector(`[name=${n}]`).value;
      const row = { kind: v("kind"), title: v("title").trim().slice(0, 160), due_date: v("due_date"), remind_days: +v("remind_days"), renew_months: +v("renew_months"), note: v("note").trim().slice(0, 500) };
      if (!row.title) { toast("Bitte eine Bezeichnung eingeben.", true); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.due_date)) { toast("Bitte ein Datum wählen.", true); return; }
      const id = f.dataset.dlForm;
      const q = id === "new" ? sb.from("archive_deadlines").insert({ ...row, household_id: hid(), doc_id: ar.editing.id }) : sb.from("archive_deadlines").update(row).eq("id", id);
      const { data, error } = await q.select().single();
      if (error) { toast(translateError(error), true); return; }
      ar.deadlines = [...ar.deadlines.filter(x => x.id !== data.id), data];
      ar.dlEdit = null;
      renderDocDeadlines(); renderDeadlineBar();
    }
  });

  async function toggleDone(id) {
    const x = ar.deadlines.find(y => y.id === id);
    if (!x) return;
    const { data, error } = await sb.from("archive_deadlines").update({ done: !x.done }).eq("id", id).select().single();
    if (error) { toast(translateError(error), true); return; }
    Object.assign(x, data);
    renderDeadlineBar();
  }

  // Leiste oben im Archiv
  function renderDeadlineBar() {
    const box = $("#ar-dl-bar");
    if (!box) return;
    if (!ar.deadlines || !ar.docs.length) { box.hidden = true; return; }
    const open = ar.deadlines.filter(x => !x.done && ar.docs.some(d => d.id === x.doc_id));
    const soon = open.filter(x => daysTo(x.due_date) <= 60);
    box.hidden = false;
    box.innerHTML = soon.length
      ? `<button type="button" class="ar-recipe-bar dl-bar" id="btn-ar-dl"><span>⏰ <strong>${soon.length} Frist${soon.length === 1 ? "" : "en"}</strong> in den nächsten 60 Tagen · nächste: ${escapeHtml(soon[0].title)} (${inDays(daysTo(soon[0].due_date))})</span><span>›</span></button>`
      : `<button type="button" class="link small dl-link" id="btn-ar-dl">⏰ Fristen & Garantien${open.length ? ` (${open.length})` : ""}</button>`;
  }

  function renderDeadlineSheet() {
    const all = (ar.deadlines || []).filter(x => ar.docs.some(d => d.id === x.doc_id));
    const open = all.filter(x => !x.done).sort((a, b) => a.due_date.localeCompare(b.due_date));
    const done = all.filter(x => x.done);
    const unchecked = ar.docs.filter(d => d.has_text && !d.deadlines_checked && !isRecipeCat(d.category)).length;
    const item = x => `<li class="dl-row">${dlLine(x, true).replace('<span class="dl-main">', `<span class="dl-main" data-dl-open="${x.doc_id}">`)}
        <button type="button" class="icon-btn small" data-dl-done="${x.id}" aria-label="${x.done ? "Wieder offen" : "Erledigt"}">${x.done ? "↺" : "✓"}</button></li>`;
    $("#ar-dl-body").innerHTML = `
      ${open.length ? `<ul class="dl-list">${open.map(item).join("")}</ul>` : `<p class="muted small">Keine offenen Fristen. Beim Ablegen mit KI-Vorschlag erkennt die App Kündigungsfristen, Vertragslaufzeiten und Garantien automatisch.</p>`}
      ${done.length ? `<details class="tr-past"><summary>Erledigt (${done.length})</summary><ul class="dl-list">${done.map(item).join("")}</ul></details>` : ""}
      <h3 class="sheet-sub">Im Bestand suchen</h3>
      <p class="muted small">${unchecked ? `${unchecked} Dokument${unchecked === 1 ? "" : "e"} mit Text wurde${unchecked === 1 ? "" : "n"} noch nicht auf Fristen geprüft. Die App liest nur Dokumente, in denen Wörter wie „Kündigung“, „Laufzeit“ oder „Garantie“ vorkommen, mit der KI (kostet nur wenige Cent).` : "Alle Dokumente mit Text sind geprüft."}</p>
      ${unchecked ? `<button type="button" class="btn btn-small" id="btn-ar-dl-scan">✨ Fristen im Bestand suchen</button>` : ""}
      <p class="muted small" id="ar-dl-progress"></p>
      <h3 class="sheet-sub">Erinnerung</h3>
      <label class="switch"><input type="checkbox" id="ar-dl-push"${state.profile && state.profile.deadline_push === false ? "" : " checked"}><span>Push-Erinnerung für Fristen</span></label>
      <p class="muted small">Zur eingestellten Vorlaufzeit und noch einmal 7 Tage vorher. Anstehende Fristen stehen außerdem in der Morgen-Mail.</p>`;
  }

  $("#ar-dl-bar").addEventListener("click", e => {
    if (!e.target.closest("#btn-ar-dl")) return;
    renderDeadlineSheet();
    openSheet("sheet-ar-deadlines");
  });
  $("#ar-dl-body").addEventListener("click", async e => {
    const done = e.target.closest("[data-dl-done]");
    if (done) { await toggleDone(done.dataset.dlDone); renderDeadlineSheet(); return; }
    const o = e.target.closest("[data-dl-open]");
    if (o) { closeSheets(); openDoc(o.dataset.dlOpen); return; }
    if (e.target.closest("#btn-ar-dl-scan")) scanDeadlines(e.target.closest("#btn-ar-dl-scan"));
  });

  $("#ar-dl-body").addEventListener("change", async e => {
    if (e.target.id !== "ar-dl-push") return;
    const v = e.target.checked;
    const { error } = await sb.from("profiles").update({ deadline_push: v }).eq("id", me());
    if (error) { toast(translateError(error), true); e.target.checked = !v; return; }
    state.profile.deadline_push = v;
    toast(v ? "Erinnerung an." : "Erinnerung aus.");
  });

  // Bestand nachträglich prüfen
  async function scanDeadlines(btn) {
    const todo = ar.docs.filter(d => d.has_text && !d.deadlines_checked && !isRecipeCat(d.category));
    if (!todo.length) return;
    btn.disabled = true;
    const prog = $("#ar-dl-progress");
    let found = 0, asked = 0, failed = 0, lastErr = "";
    for (let i = 0; i < todo.length; i += 20) {
      const batch = todo.slice(i, i + 20);
      const { data, error } = await sb.from("archive_docs").select("id, title, doc_date, file_name, text_content").in("id", batch.map(d => d.id));
      if (error) { lastErr = translateError(error); failed += batch.length; continue; }
      for (const d of data) {
        prog.textContent = `Geprüft ${i + data.indexOf(d) + 1} von ${todo.length} · ${found} Frist${found === 1 ? "" : "en"} gefunden …`;
        let ok = true;
        if (DL_HINT.test(d.title + " " + d.text_content)) {
          asked++;
          try {
            const r = await sb.functions.invoke("assist", { body: { action: "deadlines", text: d.text_content.slice(0, 20000), title: d.title, doc_date: d.doc_date, file_name: d.file_name } });
            if (r.error) {
              let msg = r.error.message;
              try { const j = await r.error.context.json(); msg = j.error || msg; } catch { /* egal */ }
              throw new Error(msg);
            }
            const have = docDeadlines(d.id);
            const rows = (r.data.deadlines || []).filter(x => !have.some(h => h.due_date === x.due_date && h.kind === x.kind)).map(x => dlRow(d.id, x));
            if (rows.length) {
              const ins = await sb.from("archive_deadlines").insert(rows).select();
              if (ins.error) throw ins.error;
              ar.deadlines.push(...ins.data);
              found += rows.length;
            }
          } catch (err) {
            ok = false; failed++; lastErr = err.message;
            if (/Guthaben|API-Schlüssel/.test(lastErr)) { i = todo.length; break; }
          }
        }
        if (ok) {
          await sb.from("archive_docs").update({ deadlines_checked: true }).eq("id", d.id);
          const local = ar.docs.find(x => x.id === d.id);
          if (local) local.deadlines_checked = true;
        }
      }
    }
    toast(`${todo.length - failed} Dokumente geprüft, ${asked} davon mit KI · ${found} Frist${found === 1 ? "" : "en"} gefunden.${failed ? ` ${failed} nicht: ${lastErr}` : ""}`, !!failed);
    renderDeadlineSheet(); renderDeadlineBar();
  }


  // =========================================================
  // Dokumente aus dem Mail-Archiv (Schritt 51 + 53)
  // Erkennen (Rechnung, Vertrag, Bescheid …) und den KI-Vorschlag für Titel,
  // Datum, Kategorie und Fristen macht der Server (Funktion digest, alle 5 Min.).
  // Hier: Liste mit Vorschlag, Ablegen mit einem Klick – oder über das Formular.
  // =========================================================
  const MAIL_DOC_FILE = /\.(pdf|docx?|odt|jpe?g|png|heic|heif|tiff?)$/i;
  const MAIL_DOC_JUNK = /^(image\d*|img_?\d{0,3}|logo|signatur|signature|unnamed|outlook-|icon|banner|facebook|instagram|twitter|linkedin|xing|youtube|spacer|pixel)/i;
  const isDocFile = n => MAIL_DOC_FILE.test(String(n || "")) && !MAIL_DOC_JUNK.test(String(n || ""));
  const noDoc = m => !!(m.doc_suggestion && m.doc_suggestion.is_document === false);
  const sugOf = m => (m && m.doc_suggestion && !m.doc_suggestion.error && m.doc_suggestion.title) ? m.doc_suggestion : null;

  // Erkennen läuft jetzt auf dem Server – hier nur laden
  async function scanMails() { await loadMailDocs(); }

  async function loadMailDocs() {
    let { data, error } = await sb.from("mail_archive").select("id, subject, from_addr, sent_at, attachment_names, doc_kind, doc_suggestion")
      .eq("doc_state", "offen").order("sent_at", { ascending: false }).limit(500);
    if (error && /doc_suggestion/.test(error.message || "")) {
      ({ data, error } = await sb.from("mail_archive").select("id, subject, from_addr, sent_at, attachment_names, doc_kind")
        .eq("doc_state", "offen").order("sent_at", { ascending: false }).limit(500));
    }
    // „wahrscheinlich kein Dokument“ (laut KI) nach unten
    // … und das im Planungs-Check gewählte ganz nach oben
    const first = m => Number(m.id !== ar.mailFirst);
    ar.mailDocs = error ? [] : (data || []).sort((a, b) => first(a) - first(b) || Number(noDoc(a)) - Number(noDoc(b)));
    renderMailBar();
    if (!$("#sheet-ar-maildocs").hidden) renderMailDocs();
  }

  function renderMailBar() {
    const box = $("#ar-mail-bar");
    if (!box) return;
    const n = (ar.mailDocs || []).filter(m => !noDoc(m)).length;
    box.hidden = !n;
    box.innerHTML = n ? `<button type="button" class="ar-recipe-bar ml-doc-bar" id="btn-ar-maildocs"><span>📧 <strong>${n} Dokument${n === 1 ? "" : "e"}</strong> in deinen Mails gefunden – ablegen?</span><span>›</span></button>` : "";
  }

  const mailFrom = s => { const m = String(s || "").match(/^\s*"?([^"<]+?)"?\s*</); return m ? m[1].trim() : String(s || "").split(",")[0].trim(); };
  function renderMailDocs() {
    const list = ar.mailDocs || [];
    $("#ar-maildocs-body").innerHTML = list.length ? `<p class="muted small">Erkannt an Betreff, Anhang und Text. Die KI schlägt Titel, Kategorie, Datum und Fristen vor – „Ablegen“ legt das Dokument damit sofort in HiDrive ab, „Anpassen“ öffnet vorher das Formular.</p>
      <ul class="ml-doc-list">${list.map(m => {
        const s = sugOf(m);
        const files = (m.attachment_names || []).filter(isDocFile);
        const pending = !m.doc_suggestion;
        const meta = s ? [s.category ? `→ ${s.category}` : "", s.doc_date ? new Date(s.doc_date + "T12:00:00").toLocaleDateString("de-DE") : "", s.file ? `📎 ${s.file}` : ""].filter(Boolean) : [];
        const dls = s ? (s.deadlines || []).length : 0;
        return `<li class="ml-doc${noDoc(m) ? " ml-doc-nodoc" : ""}">
        <div class="ml-doc-top"><span class="ml-doc-kind">${escapeHtml(m.doc_kind || "Dokument")}</span><span class="muted small">${m.sent_at ? new Date(m.sent_at).toLocaleDateString("de-DE") : ""}</span></div>
        ${s ? `<div class="ml-doc-subj">🗄️ ${escapeHtml(s.title)}</div>
          <div class="small">${escapeHtml(meta.join(" · "))}${dls ? ` · ⏰ ${dls} Frist${dls === 1 ? "" : "en"}` : ""}</div>
          ${s.notes ? `<div class="muted small">${escapeHtml(s.notes)}</div>` : ""}
          <div class="muted small">✉️ ${escapeHtml(m.subject || "(kein Betreff)")} · ${escapeHtml(mailFrom(m.from_addr))}</div>`
        : `<div class="ml-doc-subj">${escapeHtml(m.subject || "(kein Betreff)")}</div>
          <div class="muted small">${escapeHtml(mailFrom(m.from_addr))}${files.length ? " · 📎 " + escapeHtml(files.join(", ")) : ""}</div>
          <div class="muted small">${pending ? "✨ KI-Vorschlag folgt in ein paar Minuten …" : "Kein KI-Vorschlag – bitte über „Ablegen“ selbst ausfüllen."}</div>`}
        ${noDoc(m) ? `<div class="small warn-text">KI: wahrscheinlich kein Dokument (Werbung, Newsletter …)</div>` : ""}
        <div class="btn-row">${s
          ? `<button type="button" class="btn btn-primary btn-small" data-md-quick="${escapeHtml(m.id)}">✅ Ablegen</button>
             <button type="button" class="btn btn-small" data-md-take="${escapeHtml(m.id)}">✏️ Anpassen</button>`
          : `<button type="button" class="btn btn-primary btn-small" data-md-take="${escapeHtml(m.id)}">🗄️ Ablegen</button>`}
          <button type="button" class="link small" data-md-skip="${escapeHtml(m.id)}">Kein Dokument – ignorieren</button></div></li>`;
      }).join("")}</ul>
      <p class="small"><button type="button" class="link" id="btn-md-skipall">Alle ${list.length} ignorieren</button></p>`
      : `<div class="empty"><div class="empty-icon">✅</div><p><strong>Alles erledigt.</strong></p><p class="muted small">Neue Rechnungen und Verträge aus deinen Mails erscheinen hier automatisch.</p></div>`;
  }

  async function markMail(id, state) {
    const ids = Array.isArray(id) ? id : [id];
    const { error } = await sb.from("mail_archive").update({ doc_state: state }).in("id", ids);
    if (error) { toast(translateError(error), true); return false; }
    ar.mailDocs = (ar.mailDocs || []).filter(m => !ids.includes(m.id));
    renderMailBar();
    if (!$("#sheet-ar-maildocs").hidden) renderMailDocs();
    return true;
  }

  // Anhänge, die als Dokument taugen (PDF, Word, Fotos/Scans – keine Logos)
  function docParts(parsed) {
    let parts = parsed.files.filter(f => !f.inline && isDocFile(f.name));
    if (!parts.length) parts = parsed.files.filter(f => !f.inline && /pdf|word|officedocument|opendocument|^image\//i.test(f.type || "") && f.bytes.length > 15000);
    return parts;
  }

  // Formular-Weg: Anhang ins Ablegen-Formular, KI-Vorschlag schon eingetragen
  async function takeMail(id, btn) {
    if (!PP.mailTools) { toast("Bitte die App neu laden.", true); return; }
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = "Mail wird geladen …";
    try {
      const m = (ar.mailDocs || []).find(x => x.id === id);
      const s = sugOf(m);
      const parts = docParts(PP.mailTools.parseEml(await PP.mailTools.fetchEml(id)));
      if (!parts.length) throw new Error("In dieser Mail ist kein Anhang zum Ablegen.");
      const pick = s && s.file ? [parts.find(f => f.name === s.file) || parts[0]] : parts.slice(0, 5);
      const files = pick.map(f => new File([f.bytes], f.name, { type: f.type || "application/octet-stream" }));
      closeSheets();
      openAdd(files);
      ar.mailDoc = id;
      if (s && files.length === 1) {
        ar.aiToken++;   // eigene KI-Abfrage im Formular nicht mehr nötig
        applySuggestion({ ...s, tag_ids: [] }, true);
        aiStatus("✨ Vorschlag aus der Mail eingetragen – bitte prüfen.");
      }
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false; btn.textContent = label;
    }
  }

  // Ein-Klick-Weg: mit dem KI-Vorschlag direkt in HiDrive ablegen
  async function quickTake(id, btn) {
    const m = (ar.mailDocs || []).find(x => x.id === id);
    const s = sugOf(m);
    if (!s) { takeMail(id, btn); return; }
    if (!PP.mailTools) { toast("Bitte die App neu laden.", true); return; }
    btn.disabled = true; btn.textContent = "Mail wird geladen …";
    try {
      const parts = docParts(PP.mailTools.parseEml(await PP.mailTools.fetchEml(id)));
      const part = parts.find(f => f.name === s.file) || parts[0];
      if (!part) throw new Error("In dieser Mail ist kein Anhang zum Ablegen.");
      const file = new File([part.bytes], part.name, { type: part.type || "application/octet-stream" });
      let text = "", pages = null;
      if (canRead(file.name, file.type)) {
        btn.textContent = "Text wird gelesen …";
        try { ({ text, pages } = await extractText(file, file.name, file.type)); } catch (err) { console.warn("Text:", err); }
      }
      btn.textContent = "Wird abgelegt …";
      const category = (s.category || "Sonstiges").slice(0, 60);
      const title = (s.title || splitName(file.name).title).slice(0, 200);
      const date = s.doc_date || null;
      const up = await uploadFile(file, category, nameFor(title, date, category, file.name));
      const { data: doc, error } = await sb.from("archive_docs").insert({
        household_id: hid(), category, doc_date: date, notes: String(s.notes || "").slice(0, 2000), tag_ids: [], is_private: false,
        title, file_name: (up.name || file.name).slice(0, 255), file_path: up.path,
        size: file.size, mime: file.type || "", pages, text_content: text
      }).select("id").single();
      if (error) throw error;
      const dls = (s.deadlines || []).filter(x => x.title && x.due_date);
      if (dls.length && ar.deadlines) {
        const r = await sb.from("archive_deadlines").insert(dls.map(x => dlRow(doc.id, x)));
        if (r.error) console.warn("Fristen:", r.error);
      }
      await markMail(id, "abgelegt");
      toast(`Abgelegt: ${title} → ${category}${dls.length ? ` · ⏰ ${dls.length} Frist${dls.length === 1 ? "" : "en"}` : ""}`);
      await loadAll(); render(); loadFolders();
    } catch (err) {
      toast(err.message || translateError(err), true);
      btn.disabled = false; btn.textContent = "✅ Ablegen";
    }
  }
  $("#ar-mail-bar").addEventListener("click", e => {
    if (!e.target.closest("#btn-ar-maildocs")) return;
    renderMailDocs();
    openSheet("sheet-ar-maildocs");
  });
  $("#ar-maildocs-body").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.mdQuick) { quickTake(b.dataset.mdQuick, b); return; }
    if (b.dataset.mdTake) { takeMail(b.dataset.mdTake, b); return; }
    if (b.dataset.mdSkip) { markMail(b.dataset.mdSkip, "ignoriert"); return; }
    if (b.id === "btn-md-skipall" && confirm("Alle gefundenen Mails ignorieren? Sie bleiben im Mail-Archiv, werden hier aber nicht mehr vorgeschlagen.")) markMail((ar.mailDocs || []).map(m => m.id), "ignoriert");
  });

  // ---------- Modul ----------
  PP.modules.archive = {
    async enter() {
      ar.active = true;
      $("#ar-search").value = ar.query;
      render();
      try {
        const [st] = await Promise.all([call("status").catch(err => ({ error: err.message || "Unbekannter Fehler" })), loadAll()]);
        if (st) ar.status = st;
        subscribe();
        loadFolders();
      } catch (err) {
        console.error(err);
        toast(/archive_docs|does not exist/i.test(err.message || "") ? "Bitte zuerst das SQL aus Schritt 30 in Supabase ausführen." : translateError(err), true);
      }
      render();
      renderFooter();
      if (PP.mailAccess) PP.mailAccess().then(ok => { const b = $("#btn-ar-mails"); if (b) b.hidden = !ok; if (ok) scanMails(); }).catch(() => {});
      const go = PP.takePending && PP.takePending("archive");
      if (go && go.files) { openAdd(go.files); }
      else if (go && go.mailDocs) {
        // Aus dem Planungs-Check: gefundene Dokumente zeigen, das gewählte zuerst
        ar.mailFirst = go.mailId;
        await loadMailDocs();
        if (!ar.active) return;
        renderMailDocs();
        openSheet("sheet-ar-maildocs");
      }
      else if (go) {
        if (!ar.docs.some(x => x.id === go.id)) {
          const { data } = await sb.from("archive_docs").select(LIST_FIELDS).eq("id", go.id).maybeSingle();
          if (data) ar.docs.push(data);
        }
        openDoc(go.id);
      }
    },
    leave() { ar.active = false; ar.mailFirst = null; unsubscribe(); closeSheets(); },
    async resume() { if (ar.active) { try { await loadAll(); render(); } catch { /* egal */ } } },
    refreshTile() {
      sb.from("archive_docs").select("id", { count: "exact", head: true }).eq("household_id", hid())
        .then(({ count, error }) => { $("#tile-ar-status").textContent = error ? "Öffnen" : (count ? `${count} Dokument${count === 1 ? "" : "e"}` : "HiDrive"); });
    },
    reset() { this.leave(); ar.docs = []; ar.status = null; }
  };
})();
