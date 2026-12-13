// =========================================================
// Pichis Planner – Mail-Archiv
// Zeigt die Mails, die das Sicherungsskript (Strato → HiDrive) ablegt:
// Suche über Betreff, Absender, Text und PDF-Anhänge, Mail ansehen,
// Anhänge öffnen oder als Dokument ins Archiv übernehmen.
// Nur für Personen mit Mail-Zugang (Schritt 49).
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, cfg, $, toast, escapeHtml, translateError, storageGet, storageSet, openSheet, closeSheets } = PP;

  const ml = { active: false, query: "", folder: storageGet("pp_mail_folder") || "", attOnly: false, list: [], more: false, token: 0, timer: null, open: null, folders: [], lastSync: null };
  const PAGE = 50;

  function sqlHint(err) {
    const m = (err && err.message) || "";
    if (/mail_archive|search_mails/.test(m) && /does not exist|schema cache/.test(m)) return "Das Mail-Archiv ist noch nicht eingerichtet (supabase_schema.sql der Mail-Sicherung).";
    if (/mail_access|can_read_mail/.test(m)) return "Bitte zuerst das SQL aus Schritt 49 in Supabase ausführen.";
    return translateError(err);
  }

  // ---------- Daten ----------
  async function hasAccess() {
    const { data, error } = await sb.from("mail_access").select("user_id").eq("user_id", state.session.user.id).maybeSingle();
    return !error && !!data;
  }
  PP.mailAccess = hasAccess;

  async function loadMeta() {
    const { data } = await sb.from("mail_sync_state").select("folder, updated_at").order("updated_at", { ascending: false });
    ml.folders = (data || []).map(x => x.folder).sort((a, b) => (a === "INBOX" ? -1 : b === "INBOX" ? 1 : a.localeCompare(b, "de")));
    ml.lastSync = data && data[0] ? data[0].updated_at : null;
  }

  async function load(append) {
    const token = ++ml.token;
    const q = ml.query.trim();
    let rows, error;
    if (q.length >= 2) {
      ({ data: rows, error } = await sb.rpc("search_mails", { q, max_results: 200 }));
      if (!error && rows) {
        // Ordner/Anhang-Filter für Suchtreffer: Ordner fehlt in der Antwort → nachladen
        if (ml.folder) {
          const { data: f } = await sb.from("mail_archive").select("id").in("id", rows.map(r => r.id)).eq("folder", ml.folder);
          const ok = new Set((f || []).map(x => x.id));
          rows = rows.filter(r => ok.has(r.id));
        }
        if (ml.attOnly) rows = rows.filter(r => r.has_attachments);
      }
      ml.more = false;
    } else {
      let qb = sb.from("mail_archive").select("id, subject, from_addr, to_addr, sent_at, has_attachments, attachment_names, folder, tags")
        .order("sent_at", { ascending: false }).range(append ? ml.list.length : 0, (append ? ml.list.length : 0) + PAGE - 1);
      if (ml.folder) qb = qb.eq("folder", ml.folder);
      if (ml.attOnly) qb = qb.eq("has_attachments", true);
      ({ data: rows, error } = await qb);
      if (!error) ml.more = rows.length === PAGE;
    }
    if (token !== ml.token) return;
    if (error) { toast(sqlHint(error), true); return; }
    ml.list = append ? ml.list.concat(rows) : rows;
    renderList();
  }

  // ---------- Anzeige ----------
  const who = s => { const m = String(s || "").match(/^\s*"?([^"<]+?)"?\s*</); return m ? m[1].trim() : String(s || "").split(",")[0].trim(); };
  const when = iso => {
    if (!iso) return "";
    const d = new Date(iso), now = new Date();
    return d.toDateString() === now.toDateString() ? d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })
      : d.getFullYear() === now.getFullYear() ? d.toLocaleDateString("de-DE", { day: "numeric", month: "short" })
      : d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
  };
  // ts_headline liefert <mark>…</mark> um Fundstellen – alles andere wird escaped
  const safeSnippet = s => escapeHtml(String(s || "").replace(/\s+/g, " ")).replace(/&lt;mark&gt;/g, "<mark>").replace(/&lt;\/mark&gt;/g, "</mark>");

  function renderHead() {
    $("#ml-folders").innerHTML = [`<button class="chip${ml.folder ? "" : " active"}" data-ml-folder="">Alle Ordner</button>`,
      ...ml.folders.map(f => `<button class="chip${ml.folder === f ? " active" : ""}" data-ml-folder="${escapeHtml(f)}">${escapeHtml(f === "INBOX" ? "Posteingang" : f)}</button>`),
      `<button class="chip${ml.attOnly ? " active" : ""}" data-ml-att>📎 mit Anhang</button>`].join("");
    $("#ml-sync").textContent = ml.lastSync ? `Zuletzt gesichert: ${new Date(ml.lastSync).toLocaleString("de-DE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} Uhr` : "";
  }

  function renderList() {
    const box = $("#ml-items");
    if (!ml.list.length) {
      box.innerHTML = `<div class="empty"><div class="empty-icon">📧</div><p><strong>${ml.query.trim().length >= 2 ? "Keine Mail gefunden." : "Noch keine gesicherten Mails."}</strong></p>
        <p class="muted small">${ml.query.trim().length >= 2 ? "Tipp: einzelne Wörter probieren, z. B. „Strom Rechnung“." : "Die Sicherung läuft jede Nacht über GitHub (Mail-Sicherung). Nach dem ersten Lauf erscheinen die Mails hier."}</p></div>`;
      return;
    }
    box.innerHTML = `<ul class="ml-list">${ml.list.map(m => `<li><button class="ml-item" data-ml="${escapeHtml(m.id)}">
        <span class="ml-top"><span class="ml-from">${escapeHtml(who(m.from_addr) || "(unbekannt)")}</span><span class="ml-date">${when(m.sent_at)}</span></span>
        <span class="ml-subj">${m.has_attachments ? "📎 " : ""}${escapeHtml(m.subject || "(kein Betreff)")}</span>
        ${m.snippet ? `<span class="ml-snip">${safeSnippet(m.snippet)}</span>` : ""}
        ${(m.tags || []).length ? `<span class="ml-tags">${m.tags.map(t => `<span class="ml-tag">${escapeHtml(t)}</span>`).join("")}</span>` : ""}
      </button></li>`).join("")}</ul>
      ${ml.more ? `<button type="button" class="btn btn-small btn-block" id="btn-ml-more">Weitere anzeigen</button>` : ""}`;
  }

  // ---------- .eml lesen (MIME) ----------
  const dec = (bytes, cs) => { try { return new TextDecoder((cs || "utf-8").toLowerCase().replace(/^(x-)?unknown.*/, "utf-8"), { fatal: false }).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); } };
  // Bytes ↔ „binärer“ String (1 Zeichen = 1 Byte). TextDecoder("latin1") ist im Browser windows-1252 – unbrauchbar dafür.
  const binStr = u8 => { let out = ""; for (let i = 0; i < u8.length; i += 8192) out += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return out; };
  const latin = s => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; };
  const b64 = s => { try { return latin(atob(s.replace(/[^A-Za-z0-9+/=]/g, ""))); } catch { return new Uint8Array(); } };
  const qp = (s, header) => latin((header ? s.replace(/_/g, " ") : s).replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))));
  // =?utf-8?B?...?= in Kopfzeilen
  const words = s => String(s || "").replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, txt) => dec(enc.toUpperCase() === "B" ? b64(txt) : qp(txt, true), cs));

  function headers(raw) {
    const out = {};
    for (const line of raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!(k in out)) out[k] = line.slice(i + 1).trim(); }
    }
    return out;
  }
  function param(h, name) {
    if (!h) return "";
    const star = h.match(new RegExp(`${name}\\*0?\\*?=([^;]+)`, "i"));
    if (star) {   // RFC 2231: filename*=UTF-8''Rechnung%20M%C3%A4rz.pdf (ggf. in Teilen)
      const parts = [...h.matchAll(new RegExp(`${name}\\*(\\d+)?\\*?=("?)([^";]*)\\2`, "gi"))].map(m => m[3]).join("");
      const m = parts.match(/^([^']*)'[^']*'(.*)$/);
      try { return m ? dec(latin(unescape(m[2])), m[1] || "utf-8") : decodeURIComponent(parts); } catch { return parts; }
    }
    const m = h.match(new RegExp(`(?:^|;)\\s*${name}="?([^";]*)"?`, "i"));
    return m ? words(m[1]) : "";
  }

  // bin: Mail als „binärer“ String (1 Zeichen = 1 Byte)
  function parsePart(bin, acc) {
    const sep = bin.search(/\r?\n\r?\n/);
    const hRaw = sep < 0 ? bin : bin.slice(0, sep);
    const body = sep < 0 ? "" : bin.slice(sep).replace(/^\r?\n\r?\n/, "");
    const h = headers(hRaw);
    const ct = (h["content-type"] || "text/plain").toLowerCase();
    const type = ct.split(";")[0].trim();
    if (type.startsWith("multipart/")) {
      const boundary = param(h["content-type"], "boundary");
      if (boundary) {
        const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*\\r?\\n?`));
        for (const p of parts.slice(1)) if (p.trim()) parsePart(p, acc);
      }
      return acc;
    }
    const enc = (h["content-transfer-encoding"] || "").toLowerCase();
    const bytes = enc === "base64" ? b64(body) : enc === "quoted-printable" ? qp(body) : latin(body);
    const disp = (h["content-disposition"] || "").toLowerCase();
    const name = param(h["content-disposition"], "filename") || param(h["content-type"], "name");
    const cid = (h["content-id"] || "").replace(/[<>]/g, "");
    if (type === "message/rfc822" && !name) { parsePart(binStr(bytes), acc); return acc; }
    if (!name && !disp.startsWith("attachment") && (type === "text/plain" || type === "text/html")) {
      const text = dec(bytes, param(h["content-type"], "charset"));
      if (type === "text/plain" && !acc.text) acc.text = text;
      if (type === "text/html" && !acc.html) acc.html = text;
    } else {
      acc.files.push({ name: name || `${type.replace("/", ".")}`, type, bytes, cid, inline: !!cid && !disp.startsWith("attachment") && type.startsWith("image/") });
    }
    return acc;
  }

  function parseEml(buf) {
    const bin = binStr(buf);
    const top = headers(bin.slice(0, Math.max(0, bin.search(/\r?\n\r?\n/))));
    const res = parsePart(bin, { text: "", html: "", files: [] });
    return { subject: words(top.subject), from: words(top.from), to: words(top.to), cc: words(top.cc), date: top.date, ...res };
  }

  // HTML sicher anzeigen: kein Skript, keine Bilder aus dem Netz (Tracking), cid:-Bilder eingebettet
  function htmlDoc(html, files) {
    let h = html;
    for (const f of files.filter(x => x.cid)) {
      h = h.split(`cid:${f.cid}`).join(`data:${f.type};base64,${btoa(binStr(f.bytes))}`);
    }
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
      <base target="_blank"><style>body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:8px;word-wrap:break-word;${dark ? "background:#fff;" : ""}}img{max-width:100%;height:auto}table{max-width:100%}</style>${h}`;
  }

  // ---------- Mail öffnen ----------
  async function fetchEml(id) {
    const { data } = await sb.auth.getSession();
    const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/hidrive`, {
      method: "POST",
      headers: { Authorization: `Bearer ${data.session.access_token}`, apikey: cfg.SUPABASE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "mail_fetch", id })
    });
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `Mail konnte nicht geladen werden (${res.status}).`); }
    return new Uint8Array(await res.arrayBuffer());
  }

  async function openMail(id) {
    const row = ml.list.find(m => m.id === id) || { id };
    ml.open = { row, mail: null, raw: null, view: "text" };
    $("#ml-sheet-title").textContent = row.subject || "Mail";
    $("#ml-detail").innerHTML = `<p class="muted small">Mail wird aus HiDrive geladen …</p>`;
    openSheet("sheet-mail");
    const { data: full } = await sb.from("mail_archive").select("id, subject, from_addr, to_addr, cc_addr, sent_at, folder, body_text, attachment_names, tags, hidrive_path").eq("id", id).maybeSingle();
    if (full) ml.open.row = full;
    try {
      const raw = await fetchEml(id);
      ml.open.raw = raw;
      ml.open.mail = parseEml(raw);
    } catch (err) {
      ml.open.error = err.message;
    }
    renderMail();
  }

  function renderMail() {
    const o = ml.open;
    if (!o) return;
    const r = o.row, m = o.mail;
    const files = m ? m.files.filter(f => !f.inline) : [];
    const text = m ? (m.text || (m.html ? m.html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim() : "")) : (r.body_text || "");
    $("#ml-sheet-title").textContent = (m && m.subject) || r.subject || "(kein Betreff)";
    $("#ml-detail").innerHTML = `
      <div class="ml-meta">
        <div><span class="muted">Von</span> ${escapeHtml((m && m.from) || r.from_addr || "")}</div>
        <div><span class="muted">An</span> ${escapeHtml((m && m.to) || r.to_addr || "")}</div>
        ${(m && m.cc) || r.cc_addr ? `<div><span class="muted">Cc</span> ${escapeHtml((m && m.cc) || r.cc_addr)}</div>` : ""}
        <div><span class="muted">Datum</span> ${r.sent_at ? new Date(r.sent_at).toLocaleString("de-DE", { weekday: "short", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }) : ""} · 📁 ${escapeHtml(r.folder === "INBOX" ? "Posteingang" : r.folder || "")}</div>
      </div>
      ${o.error ? `<p class="small warn-text">${escapeHtml(o.error)} – unten der gespeicherte Text.</p>` : ""}
      ${files.length ? `<div class="ml-files">${files.map((f, i) => `<div class="ml-file">
          <button type="button" class="ml-file-open" data-ml-file="${i}">📎 ${escapeHtml(f.name)} <span class="muted small">${(f.bytes.length / 1024).toFixed(0)} KB</span></button>
          <button type="button" class="btn btn-small" data-ml-toarchive="${i}" title="Als Dokument ins Archiv">→ Archiv</button></div>`).join("")}</div>`
        : (!m && (r.attachment_names || []).length ? `<p class="muted small">📎 ${r.attachment_names.map(escapeHtml).join(", ")}</p>` : "")}
      ${m && m.html ? `<div class="chips ml-view"><button class="chip${o.view === "text" ? " active" : ""}" data-ml-view="text">Text</button><button class="chip${o.view === "html" ? " active" : ""}" data-ml-view="html">Original</button></div>` : ""}
      ${o.view === "html" && m && m.html ? `<iframe class="ml-frame" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="Mail"></iframe><p class="muted small">Bilder aus dem Internet werden zum Schutz vor Tracking nicht geladen.</p>`
        : `<div class="ml-body">${escapeHtml(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>')}</div>`}
      <label class="ml-tags-edit">Tags <input type="text" id="ml-tags" value="${escapeHtml((r.tags || []).join(", "))}" placeholder="z. B. Rechnung, Auto"></label>
      <div class="btn-row ml-actions">
        ${o.raw ? `<button type="button" class="btn btn-small" id="btn-ml-eml">⬇️ .eml herunterladen</button>` : ""}
        ${PP.subs ? `<button type="button" class="btn btn-small" id="btn-ml-sub">🔁 Als Abo / Vertrag</button>` : ""}
        ${m && m.html ? `<button type="button" class="btn btn-small" id="btn-ml-pdf">🗄️ Mail als Dokument ins Archiv</button>` : (m ? `<button type="button" class="btn btn-small" id="btn-ml-pdf">🗄️ Mail als Dokument ins Archiv</button>` : "")}
      </div>`;
    const fr = $("#ml-detail .ml-frame");
    if (fr) {
      fr.srcdoc = htmlDoc(m.html, m.files);
      fr.addEventListener("load", () => { try { fr.style.height = Math.min(4000, fr.contentDocument.body.scrollHeight + 30) + "px"; } catch { fr.style.height = "600px"; } }, { once: true });
    }
  }

  function blobOf(f) { return new Blob([f.bytes], { type: f.type || "application/octet-stream" }); }
  function openBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.target = "_blank"; a.rel = "noopener";
    if (!/^(application\/pdf|image\/|text\/plain)/.test(blob.type)) a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Ins Dokumentenarchiv: Anhang oder Mail selbst (als Textdatei mit Kopfzeilen)
  function toArchive(file) {
    closeSheets();
    PP.openLater("archive", { files: [file] }, "#/archiv");
  }
  function mailAsFile() {
    const o = ml.open, m = o.mail, r = o.row;
    const d = r.sent_at ? new Date(r.sent_at) : new Date();
    const pad = n => String(n).padStart(2, "0");
    const body = m.text || (m.html || "").replace(/<[^>]+>/g, " ");
    const txt = `Von: ${m.from || r.from_addr}\nAn: ${m.to || r.to_addr}\nDatum: ${d.toLocaleString("de-DE")}\nBetreff: ${m.subject || r.subject}\n\n${body}`;
    const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${(m.subject || r.subject || "Mail").replace(/[\\/:*?"<>|]+/g, " ").slice(0, 80).trim()}.txt`;
    return new File([txt], name, { type: "text/plain" });
  }

  // ---------- Bedienung ----------
  $("#ml-search").addEventListener("input", e => {
    clearTimeout(ml.timer);
    ml.query = e.target.value;
    ml.timer = setTimeout(() => load(false), 350);
  });
  $("#view-mails").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.mlFolder !== undefined) { ml.folder = b.dataset.mlFolder; storageSet("pp_mail_folder", ml.folder); renderHead(); load(false); return; }
    if (b.hasAttribute("data-ml-att")) { ml.attOnly = !ml.attOnly; renderHead(); load(false); return; }
    if (b.id === "btn-ml-more") { load(true); return; }
    if (b.dataset.ml) { openMail(b.dataset.ml); return; }
  });
  $("#ml-detail").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b || !ml.open) return;
    const m = ml.open.mail;
    const files = m ? m.files.filter(f => !f.inline) : [];
    if (b.dataset.mlView) { ml.open.view = b.dataset.mlView; renderMail(); return; }
    if (b.dataset.mlFile) { const f = files[+b.dataset.mlFile]; openBlob(blobOf(f), f.name); return; }
    if (b.dataset.mlToarchive) { const f = files[+b.dataset.mlToarchive]; toArchive(new File([f.bytes], f.name, { type: f.type })); return; }
    if (b.id === "btn-ml-eml") { openBlob(new Blob([ml.open.raw], { type: "message/rfc822" }), (ml.open.row.hidrive_path || "mail.eml").split("/").pop()); return; }
    if (b.id === "btn-ml-pdf") { toArchive(mailAsFile()); return; }
    if (b.id === "btn-ml-sub") {
      const r = ml.open.row;
      const text = m ? (m.text || (m.html || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")) : (r.body_text || "");
      closeSheets();
      PP.subs.fromMail({ subject: (m && m.subject) || r.subject || "", from: (m && m.from) || r.from_addr || "", date: r.sent_at, text: text.slice(0, 20000) });
      return;
    }
  });
  $("#ml-detail").addEventListener("change", async e => {
    if (e.target.id !== "ml-tags" || !ml.open) return;
    const tags = [...new Set(e.target.value.split(",").map(t => t.trim()).filter(Boolean).map(t => t.slice(0, 40)))].slice(0, 20);
    const { error } = await sb.from("mail_archive").update({ tags }).eq("id", ml.open.row.id);
    if (error) { toast(sqlHint(error), true); return; }
    ml.open.row.tags = tags;
    const li = ml.list.find(x => x.id === ml.open.row.id);
    if (li) li.tags = tags;
    renderList();
    toast("Tags gespeichert.");
  });

  // Für das Archiv (Dokumente aus Mails ablegen)
  PP.mailTools = { fetchEml, parseEml };

  PP.modules.mails = {
    async enter() {
      ml.active = true;
      if (!(await hasAccess())) {
        $("#ml-items").innerHTML = `<div class="empty"><div class="empty-icon">🔒</div><p><strong>Kein Zugriff auf das Mail-Archiv.</strong></p><p class="muted small">Das Mail-Archiv ist privat. Freischalten kann es, wer den Haushalt verwaltet (Tabelle „mail_access“).</p></div>`;
        return;
      }
      $("#ml-search").value = ml.query;
      try { await loadMeta(); } catch { /* egal */ }
      renderHead();
      await load(false);
    },
    leave() { ml.active = false; closeSheets(); },
    async resume() { if (ml.active) { await loadMeta().catch(() => {}); renderHead(); load(false); } },
    reset() { ml.list = []; ml.open = null; }
  };
})();
