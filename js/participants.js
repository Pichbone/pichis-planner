// =========================================================
// Pichis Planner – Teilnehmer aus den Kontakten
// Gemeinsamer Auswähler für Termine (event_contacts) und Aufgaben
// (task_contacts) sowie Einladungen als .ics per E-Mail.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, escapeHtml } = PP;

  // ---------- Kontakte (zwischengespeichert, beim Öffnen frisch geladen) ----------
  let cache = [];
  let loading = null;
  const fullName = c => [c.first_name, c.last_name].filter(Boolean).join(" ") || c.company || "Ohne Namen";
  const mailsOf = c => (c && c.emails || []).map(e => String(e.value || "").trim()).filter(Boolean);
  const byId = id => cache.find(c => c.id === id);

  function loadContacts() {
    if (!loading) {
      loading = sb.from("contacts").select("id, first_name, last_name, company, emails")
        .eq("household_id", state.household.id)
        .then(({ data, error }) => {
          loading = null;
          if (error) throw error;
          cache = data.sort((a, b) => fullName(a).localeCompare(fullName(b), "de"));
          return cache;
        }, err => { loading = null; throw err; });
    }
    return loading;
  }

  const STATUS = [["offen", "Offen"], ["eingeladen", "📧 Eingeladen"], ["zugesagt", "✅ Zugesagt"], ["vielleicht", "❔ Vielleicht"], ["abgesagt", "❌ Abgesagt"]];
  const ROLES = [["beteiligt", "Beteiligt"], ["verantwortlich", "Verantwortlich"]];

  // ---------- Auswähler ----------
  // mount({ box, kind: "event" | "task" }) → { set(rows), get(), contactsReady }
  function mount({ box, kind }) {
    const field = kind === "event" ? "status" : "role";
    const options = kind === "event" ? STATUS : ROLES;
    let rows = [];        // { contact_id, email, status|role }
    let hits = [];
    let active = -1;

    box.classList.add("pt-box");
    box.innerHTML = `
      <ul class="pt-list"></ul>
      <div class="pt-search">
        <input type="text" class="pt-input" placeholder="Kontakt suchen und hinzufügen …" autocomplete="off" aria-label="Kontakt hinzufügen">
        <ul class="place-list pt-hits" hidden></ul>
      </div>`;
    const list = box.querySelector(".pt-list");
    const input = box.querySelector(".pt-input");
    const hitList = box.querySelector(".pt-hits");

    function render() {
      list.innerHTML = rows.map((r, i) => {
        const c = byId(r.contact_id);
        const mails = mailsOf(c);
        if (r.email && !mails.includes(r.email)) mails.unshift(r.email);
        const mailCtl = kind !== "event" ? "" : mails.length > 1
          ? `<select class="pt-mail" data-i="${i}" aria-label="E-Mail-Adresse">${mails.map(m => `<option${m === r.email ? " selected" : ""}>${escapeHtml(m)}</option>`).join("")}</select>`
          : `<span class="pt-sub">${mails.length ? escapeHtml(mails[0]) : "keine E-Mail hinterlegt"}</span>`;
        return `<li class="pt-row">
          <span class="pt-text"><span class="pt-name">${escapeHtml(c ? fullName(c) : "Gelöschter Kontakt")}</span>${mailCtl}</span>
          <select class="pt-state" data-i="${i}" aria-label="${kind === "event" ? "Status" : "Rolle"}">
            ${options.map(([v, l]) => `<option value="${v}"${r[field] === v ? " selected" : ""}>${l}</option>`).join("")}
          </select>
          <button type="button" class="icon-btn pt-del" data-i="${i}" aria-label="Entfernen">✕</button>
        </li>`;
      }).join("");
      list.hidden = !rows.length;
    }

    function showHits() {
      const q = input.value.trim().toLocaleLowerCase("de");
      const taken = new Set(rows.map(r => r.contact_id));
      hits = cache.filter(c => !taken.has(c.id) &&
        (!q || [fullName(c), c.company, ...mailsOf(c)].join(" ").toLocaleLowerCase("de").includes(q))).slice(0, 8);
      if (!cache.length) {
        hitList.innerHTML = `<li class="muted small pt-empty">Noch keine Kontakte – lege sie unter „Kontakte“ an.</li>`;
      } else if (!hits.length) {
        hitList.innerHTML = `<li class="muted small pt-empty">Kein passender Kontakt.</li>`;
      } else {
        hitList.innerHTML = hits.map((c, i) => `<li role="option" data-hit="${i}" class="${i === active ? "active" : ""}">
          <strong>${escapeHtml(fullName(c))}</strong><span class="muted small">${escapeHtml(mailsOf(c)[0] || "")}</span></li>`).join("");
      }
      hitList.hidden = false;
    }
    function hideHits() { hitList.hidden = true; active = -1; }

    function add(c) {
      rows.push({ contact_id: c.id, email: mailsOf(c)[0] || null, [field]: options[0][0] });
      input.value = "";
      hideHits();
      render();
    }

    input.addEventListener("focus", () => loadContacts().then(showHits).catch(() => showHits()));
    input.addEventListener("input", () => { active = -1; showHits(); });
    input.addEventListener("blur", () => setTimeout(hideHits, 200));
    input.addEventListener("keydown", e => {
      if (hitList.hidden || !hits.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length;
        showHits();
      } else if (e.key === "Enter") {
        e.preventDefault();
        add(hits[Math.max(active, 0)]);
      } else if (e.key === "Escape") {
        hideHits();
      }
    });
    hitList.addEventListener("pointerdown", e => {
      const li = e.target.closest("[data-hit]");
      if (!li) return;
      e.preventDefault();
      add(hits[+li.dataset.hit]);
    });
    list.addEventListener("change", e => {
      const i = +e.target.dataset.i;
      if (e.target.classList.contains("pt-state")) rows[i][field] = e.target.value;
      if (e.target.classList.contains("pt-mail")) rows[i].email = e.target.value;
    });
    list.addEventListener("click", e => {
      const b = e.target.closest(".pt-del");
      if (!b) return;
      rows.splice(+b.dataset.i, 1);
      render();
    });

    return {
      set(next) {
        rows = (next || []).map(r => ({ ...r }));
        input.value = "";
        hideHits();
        render();
        // Kontakte nachladen, damit Namen stimmen
        loadContacts().then(render).catch(() => {});
      },
      get() { return rows.map(r => ({ ...r })); },
      clear() { this.set([]); }
    };
  }

  // ---------- Speichern ----------
  function sqlHint(err) {
    const m = (err && err.message) || "";
    return /event_contacts|task_contacts/.test(m) && /does not exist|schema cache/.test(m)
      ? new Error("Für Teilnehmer bitte zuerst das SQL für event_contacts/task_contacts in Supabase ausführen.")
      : err;
  }

  async function loadFor(kind, key) {
    const table = kind === "event" ? "event_contacts" : "task_contacts";
    const col = kind === "event" ? "event_uid" : "task_id";
    const sel = kind === "event" ? "contact_id, email, status, invited_at" : "contact_id, role";
    const { data, error } = await sb.from(table).select(sel).eq(col, key).order("created_at");
    if (error) throw sqlHint(error);
    return data;
  }

  async function saveFor(kind, key, rows) {
    const table = kind === "event" ? "event_contacts" : "task_contacts";
    const col = kind === "event" ? "event_uid" : "task_id";
    const keep = rows.map(r => r.contact_id);
    let del = sb.from(table).delete().eq(col, key);
    if (keep.length) del = del.not("contact_id", "in", `(${keep.join(",")})`);
    const d = await del;
    if (d.error) throw sqlHint(d.error);
    if (!rows.length) return;
    const payload = rows.map(r => kind === "event"
      ? { event_uid: key, contact_id: r.contact_id, email: r.email || null, status: r.status || "offen", invited_at: r.invited_at || null }
      : { task_id: key, contact_id: r.contact_id, role: r.role || "beteiligt" });
    const u = await sb.from(table).upsert(payload, { onConflict: `${col},contact_id` });
    if (u.error) throw sqlHint(u.error);
  }

  // ---------- Einladung (.ics, METHOD:REQUEST) ----------
  const pad = n => String(n).padStart(2, "0");
  const utc = d => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const dateOnly = iso => iso.replace(/-/g, "");
  const icsText = s => String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const cn = s => `"${String(s || "").replace(/["\r\n]/g, "")}"`;
  // Zeilen über 75 Zeichen falten (RFC 5545)
  function fold(line) {
    const out = [];
    while (line.length > 74) { out.push(line.slice(0, 74)); line = " " + line.slice(74); }
    out.push(line);
    return out.join("\r\n");
  }

  // ev: { uid, title, location, notes, all_day, start, end, recurring }
  function buildIcs(ev, attendees, organizer) {
    const uid = ev.recurring ? `${ev.uid}-${String(ev.start).replace(/\W/g, "")}` : ev.uid;
    const lines = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Pichis Planner//DE", "CALSCALE:GREGORIAN", "METHOD:REQUEST",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${utc(new Date())}`,
      `SEQUENCE:${Math.floor(Date.now() / 1000)}`
    ];
    if (ev.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${dateOnly(ev.start)}`, `DTEND;VALUE=DATE:${dateOnly(ev.end)}`);
    } else {
      lines.push(`DTSTART:${utc(new Date(ev.start))}`, `DTEND:${utc(new Date(ev.end))}`);
    }
    lines.push(`SUMMARY:${icsText(ev.title)}`);
    if (ev.location) lines.push(`LOCATION:${icsText(ev.location)}`);
    if (ev.notes) lines.push(`DESCRIPTION:${icsText(ev.notes)}`);
    lines.push(`ORGANIZER;CN=${cn(organizer.name)}:mailto:${organizer.email}`);
    for (const a of attendees) {
      lines.push(`ATTENDEE;CN=${cn(a.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a.email}`);
    }
    lines.push("STATUS:CONFIRMED", "END:VEVENT", "END:VCALENDAR");
    return lines.map(fold).join("\r\n") + "\r\n";
  }

  function whenText(ev) {
    const opts = { weekday: "long", day: "numeric", month: "long", year: "numeric" };
    if (ev.all_day) {
      const [y, m, d] = ev.start.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString("de-DE", opts) + " (ganztägig)";
    }
    const s = new Date(ev.start), e = new Date(ev.end);
    const t = d => d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    return s.toDateString() === e.toDateString()
      ? `${s.toLocaleDateString("de-DE", opts)}, ${t(s)} – ${t(e)} Uhr`
      : `${s.toLocaleDateString("de-DE", opts)}, ${t(s)} Uhr – ${e.toLocaleDateString("de-DE", opts)}, ${t(e)} Uhr`;
  }

  // Schickt die Einladung über die Supabase-Funktion „invite“ (eigenes SMTP-Postfach).
  // Fehlt die Funktion, öffnet sich ersatzweise das Mailprogramm.
  async function sendInvite(ev, rows) {
    await loadContacts().catch(() => {});
    const attendees = rows.filter(r => r.email).map(r => ({ email: r.email, name: (byId(r.contact_id) && fullName(byId(r.contact_id))) || r.email }));
    if (!attendees.length) throw new Error("Keiner der Teilnehmer hat eine E-Mail-Adresse.");
    const me = state.session.user;
    const organizer = { email: me.email, name: PP.memberName(me.id) || me.email };
    const ics = buildIcs(ev, attendees, organizer);
    const subject = `Einladung: ${ev.title}`;
    const details = [ev.title, `🗓 ${whenText(ev)}`];
    if (ev.location) details.push(`📍 ${ev.location}`);
    if (ev.notes) details.push("", ev.notes);
    const body = `Hallo,\n\n${organizer.name} lädt dich ein:\n\n${details.join("\n")}`;
    const text = body + "\n\nDie Einladung hängt als Kalenderdatei an – damit kannst du direkt zu- oder absagen.";

    try {
      const { data, error } = await sb.functions.invoke("invite", {
        body: { to: attendees, subject, text, ics, reply_to: organizer.email, from_name: organizer.name }
      });
      if (error) {
        const status = error.context && error.context.status;
        if (error.name === "FunctionsFetchError" || status === 404) throw Object.assign(new Error("nicht eingerichtet"), { notDeployed: true });
        let msg = error.message;
        try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch { /* egal */ }
        throw new Error("Einladung konnte nicht gesendet werden: " + msg);
      }
      if (data && data.error) throw new Error("Einladung konnte nicht gesendet werden: " + data.error);
      const failed = (data && data.failed) || [];
      return { via: "server", count: attendees.length - failed.length, failed };
    } catch (err) {
      // Funktion noch nicht eingerichtet → Mailprogramm mit vorausgefüllten Empfängern
      if (!err.notDeployed) throw err;
      const href = `mailto:${attendees.map(a => encodeURIComponent(a.email)).join(",")}` +
        `?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      location.href = href;
      return { via: "mailto", count: attendees.length };
    }
  }

  PP.participants = { mount, loadFor, saveFor, sendInvite, fullName };
})();
