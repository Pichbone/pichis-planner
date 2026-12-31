// =========================================================
// Pichis Planner – Frag deinen Planner (in der Suche)
// 1. Die KI wählt Bereiche und Suchwörter, 2. die App holt die Treffer mit
// den Rechten der angemeldeten Person, 3. die KI antwortet mit Quellen.
// Nie dabei: Tagebuch, Mein Tag, Gesundheit, Training, Nachrichten, Budget, Wünsche.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, escapeHtml, translateError, memberName } = PP;

  const as = { run: 0, busy: "", error: "", question: "", answer: "", sources: [], missing: [] };
  const hid = () => state.household.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const plus = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return isoDay(d); };
  const today = () => isoDay(new Date());
  const looksLikeQuestion = q => q.trim().length >= 8 && (/\?\s*$/.test(q) || /^(wann|was|wer|wem|wen|wie|wo|woher|wohin|welche[rsnm]?|warum|wieso|hab(e|en)?|gibt|ist|sind|steht|muss|kann|zeig|suche?|finde)\s/i.test(q.trim()));

  // Zugangsdaten und Kontonummern gar nicht erst mitschicken
  const redact = s => String(s || "")
    .replace(/((?:passwor[dt]|kennwort|zugangscode|pin|puk|tan)(?:-?nummer|-?code)?\s*(?::|=|\blautet\b|\bist\b)\s*)\S+/gi, "$1•••")
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?\b/g, "[Kontonummer]");

  // Datensatz als lesbare Zeile: technische Felder raus, Personen als Namen
  const SKIP = /(^id$|_id$|_ids$|^household|^created|^updated|path|^mime$|^size$|_last$|^sort|^image|meta|text_content|content_|^ai$|^color$)/;
  function flat(row) {
    return Object.entries(row).filter(([k, v]) => !SKIP.test(k) && v !== null && v !== "" && v !== false && typeof v !== "object").map(([k, v]) => `${k}: ${String(v).slice(0, 400)}`)
      .concat(row.assigned_to && memberName(row.assigned_to) ? [`zuständig: ${memberName(row.assigned_to)}`] : [], row.payer_id && memberName(row.payer_id) ? [`zahlt: ${memberName(row.payer_id)}`] : [])
      .filter(x => !/: [0-9a-f]{8}-[0-9a-f-]{27}$/.test(x)).join(" | ");
  }
  const ok = r => { if (r.error) throw r.error; return r.data || []; };
  const safe = t => t.replace(/[,()*%_\\:."]/g, " ").replace(/\s+/g, " ").trim();
  const like = (cols, terms) => terms.map(safe).filter(t => t.length >= 2).flatMap(t => cols.map(c => `${c}.ilike.*${t}*`)).join(",");

  // Tabelle lesen: Treffer zu den Suchwörtern zuerst, dann der übrige aktuelle Stand
  const hit = (text, terms) => { const h = text.toLowerCase(); return terms.filter(t => h.includes(t.toLowerCase())).length; };
  function rank(lines, terms, max) {
    if (lines.length <= max || !terms.length) return lines.slice(0, max);
    return lines.map((l, i) => ({ l, i, n: hit(l, terms) })).sort((a, b) => (b.n > 0) - (a.n > 0) || a.i - b.i).slice(0, max).sort((a, b) => a.i - b.i).map(x => x.l);
  }
  // Längere Texte: die Stellen rund um die Suchwörter
  function excerpt(text, terms, max = 4000) {
    const t = String(text || "").replace(/[ \t]+/g, " ").trim();
    if (t.length <= max) return t;
    const low = t.toLowerCase(), spots = [];
    for (const w of terms) for (let i = low.indexOf(w.toLowerCase()), n = 0; i >= 0 && n < 6; i = low.indexOf(w.toLowerCase(), i + 600), n++) spots.push(i);
    if (!spots.length) return t.slice(0, max);
    const parts = [[0, 500]];
    let used = 500;
    for (const s of spots) {
      if (used >= max) break;
      const a = Math.max(0, s - 300), b = Math.min(t.length, s + 500);
      if (parts.some(([x, y]) => a < y && b > x && s >= x && s < y)) continue;
      parts.push([a, b]); used += b - a;
    }
    return parts.sort((x, y) => x[0] - y[0]).map(([a, b]) => t.slice(a, b)).join("\n…\n").slice(0, max + 600);
  }

  const table = (icon, title, href, load, max = 80) => async p => {
    const lines = rank(await load(p), p.terms, max);
    return lines.length ? [{ icon, title, href, text: lines.map(l => "- " + l).join("\n") }] : [];
  };
  const when = e => { const d = new Date(e.start); const day = e.all_day ? new Date(String(e.start).slice(0, 10) + "T12:00:00") : d;
    return day.toLocaleDateString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" }) + (e.all_day ? " ganztägig" : ` ${pad(d.getHours())}:${pad(d.getMinutes())}`); };

  // Volltextsuche je Suchwort, beste Dokumente zuerst
  async function fulltext(rpc, idKey, terms, take) {
    const found = new Map();
    const lists = await Promise.all(terms.map(t => sb.rpc(rpc, { p_household: hid(), p_query: t }).then(ok)));
    lists.forEach(list => { const seen = new Set(); list.forEach((x, i) => { const id = x[idKey]; if (seen.has(id)) return; seen.add(id); found.set(id, (found.get(id) || 0) + 1 + 1 / (i + 2)); }); });
    return [...found].sort((a, b) => b[1] - a[1]).slice(0, take).map(([id]) => id);
  }

  const AREAS = {
    async termine(p) {
      const t = today();
      let from = p.from || plus(t, p.terms.length ? -120 : 0), to = p.to || (p.from ? plus(p.from, 60) : plus(t, p.terms.length ? 365 : 30));
      if (from < plus(t, -730)) from = plus(t, -730);
      if (to < from) to = from;
      if (to > plus(from, 760)) to = plus(from, 760);
      const { data, error } = await sb.functions.invoke("icloud", { body: { action: "events", start: new Date(from + "T00:00:00").toISOString(), end: new Date(plus(to, 1) + "T00:00:00").toISOString() } });
      if (error) throw error;
      const seen = new Set();
      const list = ((data && data.events) || []).filter(e => { const k = e.uid + "|" + e.start; return !seen.has(k) && seen.add(k); }).sort((a, b) => String(a.start).localeCompare(String(b.start)))
        .map(e => [when(e), e.title, e.location ? "Ort: " + e.location : "", e.notes ? String(e.notes).replace(/\s+/g, " ").slice(0, 200) : "", e.calendar_name ? `(${e.calendar_name})` : ""].filter(Boolean).join(" | "));
      const lines = rank(list, p.terms, 90);
      return [{ icon: "📅", title: `Kalender ${from} bis ${to}`, label: "Kalender", href: "#/kalender", text: lines.length ? lines.map(l => "- " + l).join("\n") : "Keine Termine in diesem Zeitraum." }];
    },
    aufgaben: table("✅", "Aufgaben", "#/aufgaben", async p => {
      const open = ok(await sb.from("todos").select("*").eq("household_id", hid()).eq("is_done", false).order("due_date", { ascending: true, nullsFirst: false }).limit(200));
      const f = like(["title", "notes"], p.terms);
      const done = f ? ok(await sb.from("todos").select("*").eq("household_id", hid()).eq("is_done", true).or(f).limit(20)) : [];
      return [...open.map(x => "offen | " + flat(x)), ...done.map(x => "erledigt | " + flat(x))];
    }),
    async notizen(p) {
      const f = like(["title", "body"], p.terms);
      let q = sb.from("notes").select("id, title, body, note_date").eq("household_id", hid());
      if (f) q = q.or(f);
      return ok(await q.order("updated_at", { ascending: false }).limit(5)).map(n => ({ icon: "📝", title: `Notiz „${n.title || String(n.body || "").split("\n")[0].slice(0, 50) || "ohne Titel"}“${n.note_date ? " vom " + n.note_date : ""}`,
        open: { mod: "notes", hash: "#/notizen", id: n.id }, text: excerpt(n.body, p.terms, 2500) }));
    },
    async archiv(p) {
      if (!p.terms.length) return [];
      const ids = await fulltext("archive_search", "id", p.terms, 6);
      // zusätzlich nach Titel und Notiz, z. B. für Scans ohne lesbaren Text
      const f = like(["title", "notes", "category", "file_name"], p.terms);
      const byName = f ? ok(await sb.from("archive_docs").select("id").eq("household_id", hid()).or(f).limit(6)).map(x => x.id) : [];
      const all = [...new Set([...ids, ...byName])].slice(0, 8);
      if (!all.length) return [];
      const docs = ok(await sb.from("archive_docs").select("id, title, category, doc_date, notes, file_name, text_content").in("id", all));
      return all.map(id => docs.find(d => d.id === id)).filter(Boolean).map(d => ({ icon: "🗄️", title: `Dokument „${d.title}“ (${[d.category, d.doc_date].filter(Boolean).join(", ")})`, label: d.title, open: { mod: "archive", hash: "#/archiv", id: d.id },
        text: [d.notes ? "Notiz: " + d.notes : "", excerpt(d.text_content, p.terms, 4200) || "(kein lesbarer Text)"].filter(Boolean).join("\n") }));
    },
    fristen: table("⏳", "Fristen aus dem Archiv", "#/archiv", async () => ok(await sb.from("archive_deadlines").select("*, archive_docs(title)").eq("household_id", hid()).limit(200))
      .filter(x => x.archive_docs || !x.doc_id)   // Fristen zu Dokumenten, die man nicht sehen darf, bleiben weg
      .map(x => `${x.archive_docs ? `Dokument „${x.archive_docs.title}“ | ` : ""}${flat(x)}`)),
    abos: table("🔁", "Abos & Verträge", "#/abos", async () => ok(await sb.from("subscriptions").select("*").eq("household_id", hid()).order("name").limit(200)).map(flat)),
    async wiki(p) {
      if (!p.terms.length) return [];
      const ids = await fulltext("wiki_search", "page_id", p.terms, 4);
      if (!ids.length) return [];
      const [pages, files] = await Promise.all([sb.from("wiki_pages").select("id, title, category, content_text").in("id", ids).then(ok), sb.from("wiki_files").select("page_id, name, text_content").in("page_id", ids).limit(8).then(ok)]);
      return ids.map(id => pages.find(x => x.id === id)).filter(Boolean).flatMap(x => {
        const src = { icon: "📖", label: x.title, href: "#/wiki/" + x.id };
        return [{ ...src, title: `Wiki-Seite „${x.title}“`, text: excerpt(x.content_text, p.terms, 3000) },
          ...files.filter(f => f.page_id === x.id && hit(f.text_content || "", p.terms)).slice(0, 2).map(f => ({ ...src, title: `Anleitung „${f.name}“`, label: f.name, text: excerpt(f.text_content, p.terms, 3000) }))];
      }).filter(b => b.text);
    },
    kontakte: table("📇", "Kontakte", "#/kontakte", async p => {
      const f = like(["first_name", "last_name", "company", "city", "note"], p.terms);
      if (!f) return [];
      return ok(await sb.from("contacts").select("*").eq("household_id", hid()).or(f).limit(15)).map(c => [flat(c), ...["phones", "emails"].map(k => (Array.isArray(c[k]) ? c[k].map(x => (x && x.value) || x).filter(x => typeof x === "string").join(", ") : ""))].filter(Boolean).join(" | "));
    }),
    geburtstage: table("🎂", "Geburtstage", "#/geburtstage", async () => ok(await sb.from("birthdays").select("name, birth_day, birth_month, birth_year, relation").eq("household_id", hid()).order("birth_month").order("birth_day").limit(300))
      .map(b => `${b.name} | ${b.birth_day}.${b.birth_month}.${b.birth_year || ""}${b.relation ? " | " + b.relation : ""}`), 150),
    urlaub: table("🧳", "Urlaub & Packlisten", "#/urlaub", async () => {
      const trips = ok(await sb.from("trips").select("*").eq("household_id", hid()).eq("is_template", false).order("start_date", { ascending: false }).limit(12));
      const items = trips.length ? ok(await sb.from("trip_items").select("trip_id, text, is_done").in("trip_id", trips.slice(0, 4).map(t => t.id)).limit(300)) : [];
      return trips.map(t => { const it = items.filter(i => i.trip_id === t.id); return flat(t) + (it.length ? ` | noch nicht gepackt: ${it.filter(i => !i.is_done).map(i => i.text).join(", ") || "nichts"} | gepackt: ${it.filter(i => i.is_done).map(i => i.text).join(", ") || "nichts"}` : ""); });
    }),
    essensplan: table("🍽️", "Essensplan", "#/essen", async p => ok(await sb.from("meal_plan").select("*, recipes(name)").eq("household_id", hid()).gte("day", p.from || plus(today(), -14)).lte("day", p.to || plus(today(), 21)).order("day").limit(120))
      .map(m => `${m.day}: ${(m.recipes && m.recipes.name) || m.title || ""}${m.note ? " | " + m.note : ""}`)),
    rezepte: table("🍳", "Rezepte", "#/essen", async p => {
      const f = like(["name", "ingredients"], p.terms);
      let q = sb.from("recipes").select("name, servings, ingredients").eq("household_id", hid());
      if (f) q = q.or(f);
      return ok(await q.order("name").limit(25)).map(r => `${r.name} (für ${r.servings}): ${String(r.ingredients || "").replace(/\s*\n\s*/g, ", ").slice(0, 400)}`);
    }),
    einkauf: table("🛒", "Einkaufsliste", "#/einkauf", async () => {
      const [l, i] = await Promise.all([sb.from("shopping_lists").select("id, name").eq("household_id", hid()).then(ok), sb.from("shopping_items").select("*").eq("household_id", hid()).limit(300).then(ok)]);
      return i.map(x => `${(l.find(y => y.id === x.list_id) || {}).name || "Liste"}: ${x.name}${x.quantity ? " " + x.quantity : ""}${x.is_done || x.is_checked || x.checked ? " (erledigt)" : ""}`);
    }, 200),
    muell: table("🗑️", "Müllabfuhr", "#/muell", async p => ok(await sb.from("waste_dates").select("day, kind, title").eq("household_id", hid()).gte("day", p.from || today()).lte("day", p.to || plus(today(), 60)).order("day").limit(80))
      .map(w => `${w.day}: ${PP.waste ? PP.waste.label(w) : w.title || w.kind}`)),
    auto: table("🚗", "Auto", "#/auto", async () => {
      const [c, f, k] = await Promise.all(["cars", "car_fuelings", "car_costs"].map((t, i) => { const q = sb.from(t).select("*").eq("household_id", hid()); return (i ? q.order("day", { ascending: false }).limit(40) : q).then(ok); }));
      const known = x => c.some(y => y.id === x.car_id);
      const n = x => (c.find(y => y.id === x.car_id) || {}).name || "Auto";
      return [...c.map(x => "Fahrzeug | " + flat(x)), ...k.filter(known).map(x => `Kosten ${n(x)} | ${flat(x)}`), ...f.filter(known).map(x => `Tanken ${n(x)} | ${flat(x)}`)];
    }, 85),
    tv: table("📺", "TV-Merkliste", "#/tv", async () => ok(await sb.from("tv_items").select("title, channel, starts_at").gte("starts_at", new Date(Date.now() - 864e5).toISOString()).order("starts_at").limit(60))
      .map(x => `${new Date(x.starts_at).toLocaleString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })} | ${x.title} | ${x.channel || ""}`)),
    links: table("🔖", "Links", "#/links", async p => { const f = like(["title", "url", "description"], p.terms); return f ? ok(await sb.from("links").select("title, url, description").eq("household_id", hid()).or(f).limit(15)).map(flat) : []; }),
    buecher: table("📚", "Bücher", "#/buecher", async p => { const f = like(["title", "author", "series"], p.terms); let q = sb.from("books").select("title, author, series").eq("household_id", hid()); if (f) q = q.or(f); return ok(await q.order("title").limit(40)).map(flat); }),
    ausfluege: table("🗺️", "Ausflugsideen", "#/ausfluege", async () => ok(await sb.from("outings").select("title, place, duration, rain_ok, note, done_on").eq("household_id", hid()).limit(100)).map(flat))
  };

  // ---------- Ablauf ----------
  async function assist(body) {
    const { data, error } = await sb.functions.invoke("assist", { body });
    if (!error) return data;
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch { /* egal */ }
    throw new Error(/Unbekannte Aktion/.test(msg) ? "Bitte zuerst den neuen Code der Funktion „assist“ in Supabase einsetzen." : msg);
  }

  async function ask(question) {
    const run = ++as.run;
    Object.assign(as, { question, busy: "✨ Ich überlege, wo das stehen könnte …", error: "", answer: "", sources: [], missing: [] });
    render();
    try {
      const plan = await assist({ action: "planner_find", question });
      if (run !== as.run) return;
      if (!plan.terms.length && !plan.areas.length) plan.terms = question.split(/[^\p{L}\d-]+/u).filter(w => w.length > 3).slice(0, 6);
      const areas = plan.areas.length ? plan.areas : ["termine", "aufgaben", "archiv", "notizen", "wiki"];
      as.busy = "🔎 Ich suche in deinem Planner …"; render();
      const got = await Promise.all(areas.filter(a => AREAS[a]).map(a => AREAS[a](plan).catch(err => { console.warn("Frag deinen Planner:", a, err); as.missing.push(a); return []; })));
      if (run !== as.run) return;
      const blocks = got.flat().map((b, i) => ({ ...b, n: i + 1 })).slice(0, 30);
      as.busy = "✨ Ich lese die Treffer …"; render();
      const r = await assist({ action: "planner", question, name: memberName(state.session.user.id) || "", blocks: blocks.map(b => ({ title: b.title, text: redact(b.text) })) });
      if (run !== as.run) return;
      as.answer = r.answer;
      as.sources = blocks.filter(b => r.answer.includes(`[${b.n}]`));
    } catch (err) {
      if (run !== as.run) return;
      console.error(err);
      as.error = navigator.onLine ? translateError(err) : "Keine Verbindung. Bitte Internet prüfen.";
    }
    as.busy = "";
    render();
  }

  // ---------- Darstellung ----------
  function format(text) {
    let html = "", list = "";
    const inline = s => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\s?\[(\d+)\]/g, (m, n) => (as.sources.some(b => b.n === +n) ? `<button type="button" class="src-ref ask-ref" data-ask-src="${n}" aria-label="Quelle ${n} öffnen">${n}</button>` : ""));
    const close = () => { if (list) html += `</${list}>`; list = ""; };
    for (const raw of text.split("\n")) {
      const l = raw.trim(), m = l.match(/^(?:([-•*])|\d+[.)])\s+(.*)$/);
      if (m) { const t = m[1] ? "ul" : "ol"; if (list !== t) { close(); html += `<${t}>`; list = t; } html += `<li>${inline(m[2])}</li>`; }
      else { close(); if (l) html += `<p>${inline(l.replace(/^#+\s*/, ""))}</p>`; }
    }
    close();
    return html;
  }

  function render() {
    const box = $("#se-ask");
    if (!box) return;
    const q = $("#se-input").value.trim();
    if (as.question && as.question === q && (as.busy || as.answer || as.error)) {
      box.innerHTML = `<div class="card ask-card" aria-live="polite"><h3>✨ Frag deinen Planner</h3>
        ${as.busy ? `<p class="muted">${as.busy}</p>` : ""}
        ${as.error ? `<p>${escapeHtml(as.error)}</p><button type="button" class="btn btn-small" data-ask-go>Nochmal versuchen</button>` : ""}
        ${as.answer ? `<div class="ask-text">${format(as.answer)}</div>
          ${as.sources.length ? `<div class="ask-srcs">${as.sources.map(b => `<button type="button" class="chip" data-ask-src="${b.n}"><span class="ask-n">${b.n}</span> ${b.icon} ${escapeHtml(String(b.label || b.title).slice(0, 48))}</button>`).join("")}</div>` : ""}
          ${as.missing.length ? `<p class="muted small">Nicht erreichbar war: ${as.missing.map(escapeHtml).join(", ")}. Die Antwort kann unvollständig sein.</p>` : ""}
          <p class="muted small">KI-Antwort – bei Fristen und Beträgen bitte im Original nachsehen.</p>` : ""}</div>`;
      return;
    }
    box.innerHTML = q.length >= 3 ? `<button type="button" class="btn ask-go${looksLikeQuestion(q) ? " btn-primary" : " btn-secondary"}" data-ask-go>✨ Planner fragen</button>`
      : `<p class="ask-tip small"><strong>✨ Neu: einfach fragen.</strong> Zum Beispiel „Wann läuft die Kfz-Versicherung aus?“ oder „Was steht am Wochenende an?“ Die passenden Ausschnitte gehen dafür an Claude. Tagebuch, Gesundheit, Nachrichten und Budget bleiben außen vor.</p>`;
  }

  // ---------- Bedienung ----------
  const input = $("#se-input");
  input.addEventListener("input", render);
  input.addEventListener("keydown", e => { if (e.key === "Enter" && looksLikeQuestion(input.value)) ask(input.value.trim()); });
  $("#se-ask").addEventListener("click", e => {
    if (e.target.closest("[data-ask-go]")) { ask(input.value.trim()); return; }
    const s = e.target.closest("[data-ask-src]"), b = s && as.sources.find(x => x.n === +s.dataset.askSrc);
    if (!b) return;
    if (b.href) location.hash = b.href; else PP.openLater(b.open.mod, b.open, b.open.hash);
  });

  PP.askPlanner = {
    // Aus dem Suchfeld der Startseite: Fragen gleich beantworten
    entered(q, fresh) { if (fresh && looksLikeQuestion(q)) ask(q.trim()); else render(); },
    render,
    reset() { as.run++; Object.assign(as, { busy: "", error: "", question: "", answer: "", sources: [], missing: [] }); }
  };
})();
