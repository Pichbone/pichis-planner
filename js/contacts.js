// =========================================================
// Pichis Planner – Kontakte (Familien-Adressbuch)
// Gemeinsame Kontakte des Haushalts: Gruppen, Favoriten, Anrufen/Mail/
// WhatsApp/Karte mit einem Tipp, vCard-Import und „Ins iPhone übernehmen“,
// Geburtstag auf Wunsch in „Geburtstage“.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, storageGet, storageSet, memberName, openSheet, closeSheets } = PP;

  const GROUPS = [
    ["familie", "👨‍👩‍👧 Familie"], ["freunde", "🤝 Freunde"], ["handwerker", "🔧 Handwerker"], ["aerzte", "🩺 Ärzte"],
    ["schule", "🏫 Schule & Kita"], ["behoerden", "🏛️ Behörden"], ["arbeit", "💼 Arbeit"],
    ["restaurant", "🍽️ Restaurants"], ["freizeit", "🎡 Freizeit"], ["sonstiges", "📇 Sonstiges"]
  ];
  const GROUP = Object.fromEntries(GROUPS);
  const PHONE_LABELS = ["mobil", "privat", "Arbeit", "Fax", "Notfall", "sonstige"];
  const MAIL_LABELS = ["privat", "Arbeit", "sonstige"];

  const ct = { active: false, list: [], query: "", grp: storageGet("pp_ct_grp") || "", open: null, edit: null };
  const hid = () => state.household.id;

  function sqlHint(err) {
    const m = (err && err.message) || "";
    if (/grp|check constraint/.test(m)) return "Für die neuen Gruppen bitte zuerst in Supabase ausführen: alter table contacts drop constraint if exists contacts_grp_check;";
    if (/website/.test(m)) return "Für die Homepage bitte zuerst das SQL „alter table contacts add column website text“ in Supabase ausführen.";
    return /contacts|does not exist|schema cache/.test(m) ? "Bitte zuerst das SQL aus Schritt 50 in Supabase ausführen." : translateError(err);
  }

  // ---------- Hilfen ----------
  const fullName = c => [c.first_name, c.last_name].filter(Boolean).join(" ") || c.company || "Ohne Namen";
  const sortKey = c => (c.last_name || c.first_name || c.company || "").toLocaleLowerCase("de");
  const initials = c => (fullName(c).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("") || "?").toUpperCase();
  const telHref = n => "tel:" + String(n).replace(/[^\d+]/g, "");
  // WhatsApp braucht internationale Nummer ohne +: 0170… → 49170…
  const waNumber = n => { let d = String(n).replace(/[^\d+]/g, ""); if (d.startsWith("+")) d = d.slice(1); else if (d.startsWith("00")) d = d.slice(2); else if (d.startsWith("0")) d = "49" + d.slice(1); return d; };
  const address = c => [c.street, [c.zip, c.city].filter(Boolean).join(" "), c.country].filter(Boolean).join(", ");
  const birthText = c => c.birth_day && c.birth_month ? `${c.birth_day}.${c.birth_month}.${c.birth_year || ""}` : "";
  // „www.beispiel.de“ → „https://www.beispiel.de“; Anzeige ohne https:// und ohne / am Ende
  const webHref = u => { u = String(u || "").trim(); return !u ? "" : /^https?:\/\//i.test(u) ? u : "https://" + u.replace(/^\/+/, ""); };
  const webText = u => String(u || "").trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const hue = s => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };

  // ---------- Daten ----------
  async function load() {
    const { data, error } = await sb.from("contacts").select("*").eq("household_id", hid());
    if (error) throw error;
    ct.list = data.sort((a, b) => sortKey(a).localeCompare(sortKey(b), "de"));
  }

  // ---------- Liste ----------
  function matches(c, q) {
    const hay = [fullName(c), c.company, c.city, c.street, c.note, c.website, ...(c.phones || []).map(p => p.value), ...(c.emails || []).map(e => e.value)].join(" ").toLowerCase();
    const digits = q.replace(/\D/g, "");
    return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w)) ||
      (digits.length >= 4 && (c.phones || []).some(p => String(p.value).replace(/\D/g, "").includes(digits)));
  }

  function render() {
    const counts = new Map();
    for (const c of ct.list) counts.set(c.grp, (counts.get(c.grp) || 0) + 1);
    if (ct.grp && !counts.has(ct.grp) && ct.grp !== "fav") ct.grp = "";
    $("#ct-groups").innerHTML = [`<button class="chip${ct.grp ? "" : " active"}" data-ct-grp="">Alle <span class="chip-count">${ct.list.length}</span></button>`,
      ct.list.some(c => c.favorite) ? `<button class="chip${ct.grp === "fav" ? " active" : ""}" data-ct-grp="fav">⭐ Favoriten</button>` : "",
      ...GROUPS.filter(([k]) => counts.has(k)).map(([k, l]) => `<button class="chip${ct.grp === k ? " active" : ""}" data-ct-grp="${k}">${l} <span class="chip-count">${counts.get(k)}</span></button>`)].join("");

    const q = ct.query.trim();
    let list = ct.list.filter(c => !ct.grp || (ct.grp === "fav" ? c.favorite : c.grp === ct.grp));
    if (q) list = list.filter(c => matches(c, q));
    const box = $("#ct-list");
    if (!ct.list.length) {
      box.innerHTML = `<div class="empty"><div class="empty-icon">📇</div><p><strong>Noch keine Kontakte.</strong></p>
        <p class="muted small">Leg Kontakte an, die die ganze Familie braucht – Ärzte, Handwerker, Schule, Freunde. Oder übernimm sie einmalig als vCard vom iPhone oder Mac.</p>
        <div class="btn-row"><button class="btn btn-primary" data-ct-new>＋ Kontakt anlegen</button><button class="btn" data-ct-import>📥 vCard importieren</button></div></div>`;
      return;
    }
    if (!list.length) { box.innerHTML = `<p class="muted cal-empty">Kein Kontakt gefunden.</p>`; return; }
    const favs = !q && !ct.grp ? list.filter(c => c.favorite) : [];
    const row = c => `<li class="ct-li"><button class="ct-row" data-ct="${c.id}">
        <span class="ct-avatar" style="--h:${hue(fullName(c))}">${escapeHtml(initials(c))}</span>
        <span class="ct-main"><span class="ct-name">${c.favorite ? "⭐ " : ""}${escapeHtml(fullName(c))}</span>
          <span class="ct-sub">${escapeHtml([c.first_name || c.last_name ? c.company : "", (c.phones || [])[0] && c.phones[0].value, c.city].filter(Boolean).join(" · "))}</span></span>
      </button>${(c.phones || [])[0] ? `<a class="ct-quick" href="${escapeHtml(telHref(c.phones[0].value))}" aria-label="${escapeHtml(fullName(c))} anrufen">📞</a>` : ""}</li>`;
    let html = favs.length ? `<h4 class="cal-sub">⭐ Favoriten</h4><ul class="ct-ul">${favs.map(row).join("")}</ul>` : "";
    // nach Anfangsbuchstabe gruppieren
    let letter = null, open = false;
    for (const c of list) {
      const l = (sortKey(c)[0] || "#").toUpperCase().replace(/[^A-ZÄÖÜ]/, "#").replace("Ä", "A").replace("Ö", "O").replace("Ü", "U");
      if (l !== letter) { html += (open ? "</ul>" : "") + `<h4 class="cal-sub ct-letter">${l}</h4><ul class="ct-ul">`; letter = l; open = true; }
      html += row(c);
    }
    box.innerHTML = html + (open ? "</ul>" : "");
  }

  // ---------- Detail ----------
  function openContact(id) {
    const c = ct.list.find(x => x.id === id);
    if (!c) return;
    ct.open = c;
    const adr = address(c);
    $("#ct-sheet-title").textContent = fullName(c);
    $("#ct-detail").innerHTML = `
      <div class="ct-head"><span class="ct-avatar big" style="--h:${hue(fullName(c))}">${escapeHtml(initials(c))}</span>
        <div><div class="ct-big">${escapeHtml(fullName(c))}</div>
        <div class="muted small">${escapeHtml([c.first_name || c.last_name ? c.company : "", GROUP[c.grp]].filter(Boolean).join(" · "))}</div></div>
        <button type="button" class="icon-btn ct-fav" data-ct-fav aria-label="Favorit">${c.favorite ? "⭐" : "☆"}</button></div>
      ${(c.phones || []).map(p => `<div class="ct-line"><span class="muted small">${escapeHtml(p.label || "Telefon")}</span>
          <a href="${escapeHtml(telHref(p.value))}" class="ct-val">${escapeHtml(p.value)}</a>
          <span class="ct-acts"><a class="btn btn-small" href="${escapeHtml(telHref(p.value))}" aria-label="Anrufen">📞</a>
          <a class="btn btn-small" href="sms:${escapeHtml(String(p.value).replace(/[^\d+]/g, ""))}" aria-label="SMS">💬</a>
          <a class="btn btn-small" href="https://wa.me/${escapeHtml(waNumber(p.value))}" target="_blank" rel="noopener" aria-label="WhatsApp">🟢</a></span></div>`).join("")}
      ${(c.emails || []).map(e => `<div class="ct-line"><span class="muted small">${escapeHtml(e.label || "E-Mail")}</span>
          <a href="mailto:${escapeHtml(e.value)}" class="ct-val">${escapeHtml(e.value)}</a>
          <span class="ct-acts"><a class="btn btn-small" href="mailto:${escapeHtml(e.value)}" aria-label="Mail schreiben">✉️</a></span></div>`).join("")}
      ${c.website ? `<div class="ct-line"><span class="muted small">Homepage</span>
          <a href="${escapeHtml(webHref(c.website))}" target="_blank" rel="noopener" class="ct-val">${escapeHtml(webText(c.website))}</a>
          <span class="ct-acts"><a class="btn btn-small" href="${escapeHtml(webHref(c.website))}" target="_blank" rel="noopener" aria-label="Homepage öffnen">🌐</a></span></div>` : ""}
      ${adr ? `<div class="ct-line"><span class="muted small">Adresse</span><span class="ct-val">${escapeHtml(c.street)}${c.street ? "<br>" : ""}${escapeHtml([c.zip, c.city].filter(Boolean).join(" "))}${c.country ? "<br>" + escapeHtml(c.country) : ""}</span>
          <span class="ct-acts"><a class="btn btn-small" href="https://maps.apple.com/?q=${encodeURIComponent(adr)}" target="_blank" rel="noopener" aria-label="In Karten öffnen">📍</a></span></div>` : ""}
      ${birthText(c) ? `<div class="ct-line"><span class="muted small">Geburtstag</span><span class="ct-val">🎂 ${birthText(c)}${c.birthday_id ? ` <span class="muted small">· in Geburtstage</span>` : ""}</span></div>` : ""}
      ${c.note ? `<div class="ct-line"><span class="muted small">Notiz</span><span class="ct-val ct-note">${escapeHtml(c.note)}</span></div>` : ""}
      <p class="muted small">Angelegt von ${escapeHtml(memberName(c.created_by) || "–")}</p>
      <div class="btn-row">
        <button type="button" class="btn btn-primary btn-small" data-ct-edit>✏️ Bearbeiten</button>
        <button type="button" class="btn btn-small" data-ct-vcf>📲 Ins iPhone übernehmen</button>
      </div>`;
    $("#ct-form-wrap").hidden = true;
    $("#ct-detail").hidden = false;
    openSheet("sheet-contact");
  }

  // ---------- Bearbeiten ----------
  function rowsHtml(kind, list, labels) {
    const items = list.length ? list : [{ label: labels[0], value: "" }];
    return items.map(p => `<div class="ct-multi" data-kind="${kind}">
      <select aria-label="Art">${labels.map(l => `<option${l === p.label ? " selected" : ""}>${l}</option>`).join("")}${p.label && !labels.includes(p.label) ? `<option selected>${escapeHtml(p.label)}</option>` : ""}</select>
      <input type="${kind === "phone" ? "tel" : "email"}" value="${escapeHtml(p.value || "")}" placeholder="${kind === "phone" ? "+49 170 1234567" : "name@beispiel.de"}" ${kind === "phone" ? 'inputmode="tel"' : 'inputmode="email"'}>
      <button type="button" class="icon-btn small" data-ct-rm aria-label="Entfernen">✕</button></div>`).join("");
  }

  function openEdit(id) {
    const c = id ? ct.list.find(x => x.id === id) : null;
    ct.edit = id || null;
    const f = $("#form-contact");
    f.reset();
    f.first_name.value = c ? c.first_name : "";
    f.last_name.value = c ? c.last_name : "";
    f.company.value = c ? c.company : "";
    f.grp.value = c ? c.grp : (ct.grp && ct.grp !== "fav" ? ct.grp : "sonstiges");
    f.favorite.checked = c ? c.favorite : false;
    f.street.value = c ? c.street : "";
    f.zip.value = c ? c.zip : "";
    f.city.value = c ? c.city : "";
    f.country.value = c ? c.country : "";
    f.birthday.value = c && c.birth_day ? `${c.birth_day}.${c.birth_month}.${c.birth_year || ""}` : "";
    f.to_birthdays.checked = c ? !!c.birthday_id : true;
    f.note.value = c ? c.note : "";
    f.website.value = c ? c.website || "" : "";
    $("#ct-phones").innerHTML = rowsHtml("phone", c ? c.phones || [] : [], PHONE_LABELS);
    $("#ct-emails").innerHTML = rowsHtml("mail", c ? c.emails || [] : [], MAIL_LABELS);
    $("#ct-sheet-title").textContent = c ? "Kontakt bearbeiten" : "Neuer Kontakt";
    $("#btn-ct-delete").hidden = !c;
    $("#ct-detail").hidden = true;
    $("#ct-form-wrap").hidden = false;
    openSheet("sheet-contact");
    if (!c) setTimeout(() => f.first_name.focus(), 60);
  }

  // „12.3.1980“, „12.03.“, „1980-03-12“ → { d, m, y }
  function parseBirthday(s) {
    s = String(s || "").trim();
    if (!s) return null;
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return { d: +m[3], m: +m[2], y: +m[1] };
    m = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.?\s*(\d{4})?$/);
    if (m) return { d: +m[1], m: +m[2], y: m[3] ? +m[3] : null };
    m = s.match(/^--(\d{2})-?(\d{2})$/);   // vCard ohne Jahr
    if (m) return { d: +m[2], m: +m[1], y: null };
    return undefined;   // ungültig
  }
  const validDay = b => b && b.m >= 1 && b.m <= 12 && b.d >= 1 && b.d <= new Date(2000, b.m, 0).getDate() && (!b.y || (b.y >= 1880 && b.y <= 2200));

  function readRows(sel) {
    return [...document.querySelectorAll(`${sel} .ct-multi`)].map(r => ({ label: r.querySelector("select").value, value: r.querySelector("input").value.trim().slice(0, 120) })).filter(x => x.value);
  }

  // Geburtstag in „Geburtstage“ anlegen/aktualisieren
  async function syncBirthday(c, want) {
    if (!want || !c.birth_day || !c.birth_month) return c.birthday_id || null;
    const row = { name: fullName(c).slice(0, 120), birth_day: c.birth_day, birth_month: c.birth_month, birth_year: c.birth_year || null };
    if (c.birthday_id) {
      const { error } = await sb.from("birthdays").update(row).eq("id", c.birthday_id);
      if (!error) return c.birthday_id;
    }
    const { data, error } = await sb.from("birthdays").insert({ ...row, household_id: hid(), relation: (GROUP[c.grp] || "").replace(/^\S+\s/, "").slice(0, 60) }).select("id").single();
    if (error) { console.warn("Geburtstag:", error); return null; }
    return data.id;
  }

  $("#form-contact").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      const b = parseBirthday(f.birthday.value);
      if (b === undefined || (b && !validDay(b))) throw new Error("Bitte den Geburtstag als TT.MM.JJJJ eingeben, z. B. 12.3.1980 – das Jahr darf fehlen.");
      const row = {
        first_name: f.first_name.value.trim().slice(0, 80), last_name: f.last_name.value.trim().slice(0, 80), company: f.company.value.trim().slice(0, 120),
        grp: f.grp.value, favorite: f.favorite.checked,
        phones: readRows("#ct-phones").slice(0, 10), emails: readRows("#ct-emails").slice(0, 10),
        street: f.street.value.trim().slice(0, 160), zip: f.zip.value.trim().slice(0, 12), city: f.city.value.trim().slice(0, 80), country: f.country.value.trim().slice(0, 60),
        birth_day: b ? b.d : null, birth_month: b ? b.m : null, birth_year: b ? b.y : null, note: f.note.value.trim().slice(0, 2000)
      };
      // Homepage nur senden, wenn genutzt – so klappt Speichern auch vor dem SQL für „website“
      const web = f.website.value.trim().slice(0, 300);
      const prevC = ct.edit ? ct.list.find(x => x.id === ct.edit) : null;
      if (web && !/^(https?:\/\/)?[^\s/]+\.[^\s]{2,}/i.test(web)) throw new Error("Bitte die Homepage als Adresse eingeben, z. B. www.beispiel.de");
      if (web || (prevC && prevC.website)) row.website = web ? webHref(web) : null;
      if (!row.first_name && !row.last_name && !row.company) throw new Error("Bitte einen Namen oder eine Firma eingeben.");
      const q = ct.edit ? sb.from("contacts").update(row).eq("id", ct.edit) : sb.from("contacts").insert({ ...row, household_id: hid() });
      let { data, error } = await q.select().single();
      if (error) throw new Error(sqlHint(error));
      const bid = await syncBirthday(data, f.to_birthdays.checked);
      if (bid !== data.birthday_id) {
        const r = await sb.from("contacts").update({ birthday_id: bid }).eq("id", data.id).select().single();
        if (!r.error) data = r.data;
      }
      ct.list = [...ct.list.filter(c => c.id !== data.id), data].sort((a, c) => sortKey(a).localeCompare(sortKey(c), "de"));
      render(); refreshTile();
      openContact(data.id);
      toast(ct.edit ? "Gespeichert." : `„${fullName(data)}“ angelegt.`);
    });
  });

  $("#sheet-contact").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.ctAdd) {
      const kind = b.dataset.ctAdd;
      const box = $(kind === "phone" ? "#ct-phones" : "#ct-emails");
      if (box.children.length >= 10) return;
      box.insertAdjacentHTML("beforeend", rowsHtml(kind, [{ label: (kind === "phone" ? PHONE_LABELS : MAIL_LABELS)[0], value: "" }], kind === "phone" ? PHONE_LABELS : MAIL_LABELS));
      box.lastElementChild.querySelector("input").focus();
      return;
    }
    if (b.hasAttribute("data-ct-rm")) { b.closest(".ct-multi").remove(); return; }
    if (b.hasAttribute("data-ct-edit")) { openEdit(ct.open.id); return; }
    if (b.hasAttribute("data-ct-vcf")) { exportVcf([ct.open]); return; }
    if (b.hasAttribute("data-ct-fav")) {
      const c = ct.open;
      const { data, error } = await sb.from("contacts").update({ favorite: !c.favorite }).eq("id", c.id).select().single();
      if (error) { toast(sqlHint(error), true); return; }
      Object.assign(c, data); render(); openContact(c.id);
      return;
    }
    if (b.id === "btn-ct-cancel") { if (ct.edit) openContact(ct.edit); else closeSheets(); return; }
    if (b.id === "btn-ct-delete") {
      const c = ct.list.find(x => x.id === ct.edit);
      if (!c || !confirm(`„${fullName(c)}“ für die ganze Familie löschen?`)) return;
      const { error } = await sb.from("contacts").delete().eq("id", c.id);
      if (error) { toast(sqlHint(error), true); return; }
      ct.list = ct.list.filter(x => x.id !== c.id);
      closeSheets(); render(); refreshTile();
      toast(c.birthday_id ? "Gelöscht. Der Eintrag in „Geburtstage“ bleibt bestehen." : "Gelöscht.");
    }
  });

  // ---------- vCard ----------
  const vEsc = s => String(s || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
  const VTYPE = { mobil: "CELL", privat: "HOME", Arbeit: "WORK", Fax: "FAX" };
  function toVcf(c) {
    const lines = ["BEGIN:VCARD", "VERSION:3.0",
      `N:${vEsc(c.last_name)};${vEsc(c.first_name)};;;`, `FN:${vEsc(fullName(c))}`];
    if (c.company) lines.push(`ORG:${vEsc(c.company)}`);
    for (const p of c.phones || []) lines.push(`TEL;TYPE=${VTYPE[p.label] || "VOICE"}:${p.value}`);
    for (const m of c.emails || []) lines.push(`EMAIL;TYPE=${m.label === "Arbeit" ? "WORK" : "HOME"}:${m.value}`);
    if (address(c)) lines.push(`ADR;TYPE=HOME:;;${vEsc(c.street)};${vEsc(c.city)};;${vEsc(c.zip)};${vEsc(c.country)}`);
    if (c.birth_day && c.birth_month) {
      const md = `${String(c.birth_month).padStart(2, "0")}-${String(c.birth_day).padStart(2, "0")}`;
      // ohne Jahr: so, wie iPhone/Mac es selbst schreiben
      lines.push(c.birth_year ? `BDAY:${c.birth_year}-${md}` : `BDAY;X-APPLE-OMIT-YEAR=1604:1604-${md}`);
    }
    if (c.website) lines.push(`URL:${webHref(c.website)}`);
    if (c.note) lines.push(`NOTE:${vEsc(c.note)}`);
    lines.push("END:VCARD");
    return lines.join("\r\n");
  }
  function exportVcf(list) {
    const blob = new Blob([list.map(toVcf).join("\r\n") + "\r\n"], { type: "text/vcard" });
    const name = list.length === 1 ? `${fullName(list[0]).replace(/[\\/:*?"<>|]+/g, " ").trim() || "Kontakt"}.vcf` : "Pichis-Planner-Kontakte.vcf";
    const file = new File([blob], name, { type: "text/vcard" });
    // iPhone: Teilen-Menü → „Kontakte“ öffnet die Übernahme
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).catch(() => {});
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // vCard lesen (2.1, 3.0, 4.0)
  function parseVcf(text) {
    const unfolded = text.replace(/\r\n/g, "\n").replace(/=\n/g, "").replace(/\n[ \t]/g, "");
    const cards = [];
    let cur = null;
    const unesc = s => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
    const qp = s => { try { return decodeURIComponent(s.replace(/=([0-9A-F]{2})/gi, "%$1")); } catch { return s; } };
    for (const line of unfolded.split("\n")) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const head = line.slice(0, i), val = line.slice(i + 1);
      const parts = head.split(";");
      const key = parts[0].replace(/^item\d+\./i, "").toUpperCase();
      const params = parts.slice(1).join(";").toUpperCase();
      const v = /ENCODING=QUOTED-PRINTABLE/.test(params) ? qp(val) : val;
      if (key === "BEGIN" && /VCARD/i.test(val)) { cur = { first_name: "", last_name: "", company: "", phones: [], emails: [], street: "", zip: "", city: "", country: "", note: "", fn: "", bday: "", website: "" }; continue; }
      if (!cur) continue;
      if (key === "END") { cards.push(cur); cur = null; continue; }
      const f = v.split(/(?<!\\);/).map(unesc);
      if (key === "N") { cur.last_name = (f[0] || "").trim(); cur.first_name = [f[1], f[2]].filter(Boolean).join(" ").trim(); }
      else if (key === "FN") cur.fn = unesc(v).trim();
      else if (key === "ORG") cur.company = f.filter(Boolean).join(", ").trim();
      else if (key === "TEL") {
        const label = /CELL|IPHONE|MOBILE/.test(params) ? "mobil" : /FAX/.test(params) ? "Fax" : /WORK/.test(params) ? "Arbeit" : /HOME/.test(params) ? "privat" : "sonstige";
        const num = v.replace(/^tel:/i, "").trim();
        if (num) cur.phones.push({ label, value: num.slice(0, 120) });
      } else if (key === "EMAIL") {
        if (v.trim()) cur.emails.push({ label: /WORK/.test(params) ? "Arbeit" : "privat", value: v.trim().slice(0, 120) });
      } else if (key === "ADR" && !cur.street && !cur.city) {
        cur.street = [f[1], f[2]].filter(Boolean).join(" ").trim(); cur.city = (f[3] || "").trim(); cur.zip = (f[5] || "").trim(); cur.country = (f[6] || "").trim();
      } else if (key === "BDAY") cur.bday = v.trim();
      else if (key === "NOTE") cur.note = unesc(v).trim();
      else if (key === "URL" && !cur.website && v.trim()) cur.website = unesc(v).trim().slice(0, 300);
    }
    return cards.map(c => {
      if (!c.first_name && !c.last_name && !c.company && c.fn) { const w = c.fn.split(/\s+/); c.last_name = w.length > 1 ? w.pop() : ""; c.first_name = w.join(" "); }
      let b = null;
      const m = c.bday.match(/^(\d{4}|-{1,2})-?(\d{2})-?(\d{2})/);
      if (m) b = { y: /^\d{4}$/.test(m[1]) && +m[1] !== 1604 ? +m[1] : null, m: +m[2], d: +m[3] };   // 1604 = Apple „ohne Jahr“
      const out = { first_name: c.first_name.slice(0, 80), last_name: c.last_name.slice(0, 80), company: c.company.slice(0, 120), phones: c.phones.slice(0, 10), emails: c.emails.slice(0, 10),
        street: c.street.slice(0, 160), zip: c.zip.slice(0, 12), city: c.city.slice(0, 80), country: c.country.slice(0, 60), note: c.note.slice(0, 2000),
        birth_day: b && validDay(b) ? b.d : null, birth_month: b && validDay(b) ? b.m : null, birth_year: b && validDay(b) ? b.y : null };
      if (c.website) out.website = webHref(c.website);
      return out;
    }).filter(c => c.first_name || c.last_name || c.company);
  }

  async function importVcf(file) {
    const text = await file.text();
    const cards = parseVcf(text);
    if (!cards.length) { toast("In der Datei wurden keine Kontakte gefunden.", true); return; }
    // Doppelte überspringen (gleicher Name)
    const have = new Set(ct.list.map(c => fullName(c).toLowerCase()));
    const fresh = cards.filter(c => !have.has(fullName(c).toLowerCase()));
    const dup = cards.length - fresh.length;
    if (!fresh.length) { toast(`Alle ${cards.length} Kontakte gibt es schon.`); return; }
    const grp = $("#ct-import-grp").value || "sonstiges";
    if (!confirm(`${fresh.length} Kontakt${fresh.length === 1 ? "" : "e"} in die Gruppe „${GROUP[grp].replace(/^\S+\s/, "")}“ übernehmen?${dup ? ` (${dup} schon vorhanden – werden übersprungen)` : ""}\n\nAlle im Haushalt sehen sie danach.`)) return;
    let done = 0;
    for (let i = 0; i < fresh.length; i += 100) {
      const { data, error } = await sb.from("contacts").insert(fresh.slice(i, i + 100).map(c => ({ ...c, grp, household_id: hid() }))).select();
      if (error) { toast(sqlHint(error), true); break; }
      ct.list.push(...data); done += data.length;
    }
    ct.list.sort((a, b) => sortKey(a).localeCompare(sortKey(b), "de"));
    closeSheets(); render(); refreshTile();
    toast(`${done} Kontakt${done === 1 ? "" : "e"} übernommen.${dup ? ` ${dup} übersprungen (schon da).` : ""}`);
  }

  // ---------- Bedienung ----------
  $("#ct-search").addEventListener("input", e => { ct.query = e.target.value; render(); });
  $("#view-contacts").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.ctGrp !== undefined) { ct.grp = b.dataset.ctGrp; storageSet("pp_ct_grp", ct.grp); render(); return; }
    if (b.dataset.ct) { openContact(b.dataset.ct); return; }
    if (b.hasAttribute("data-ct-new") || b.id === "btn-ct-new") { openEdit(null); return; }
    if (b.hasAttribute("data-ct-import") || b.id === "btn-ct-import") { openSheet("sheet-ct-import"); return; }
    if (b.id === "btn-ct-export") {
      const list = ct.list.filter(c => !ct.grp || (ct.grp === "fav" ? c.favorite : c.grp === ct.grp));
      if (list.length) exportVcf(list);
    }
  });
  $("#ct-import-file").addEventListener("change", e => { const f = e.target.files[0]; e.target.value = ""; if (f) importVcf(f).catch(err => toast(err.message, true)); });

  // ---------- Startseite & Suche ----------
  async function refreshTile() {
    const el = $("#tile-ct-status");
    if (!el || !state.household) return;
    const { count, error } = await sb.from("contacts").select("id", { count: "exact", head: true }).eq("household_id", hid());
    el.textContent = error ? "Adressbuch" : count ? `${count} Kontakte` : "Adressbuch";
  }
  PP.contacts = { open: openContact, fullName };

  PP.modules.contacts = {
    async enter() {
      ct.active = true;
      $("#ct-search").value = ct.query;
      try { await load(); } catch (err) { console.error(err); toast(sqlHint(err), true); }
      render();
      const go = PP.takePending && PP.takePending("contacts");
      if (go) openContact(go.id);
    },
    leave() { ct.active = false; closeSheets(); },
    async resume() { if (ct.active) { try { await load(); render(); } catch { /* egal */ } } else refreshTile(); },
    refreshTile,
    reset() { ct.list = []; ct.open = null; }
  };
})();
