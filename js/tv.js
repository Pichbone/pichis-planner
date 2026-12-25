// =========================================================
// Pichis Planner – TV-Merkliste
// „Tatort Sonntag 20:15 ARD“ → Eintrag mit Erinnerung 15 Minuten vorher
// (Funktion „digest“) und Hinweis in der täglichen Mail.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, memberName } = PP;

  const KINDS = { film: ["🎬", "Film"], serie: ["📺", "Serie"], sonst: ["📡", "Sendung"] };
  // Anzeigename → Schreibweisen (längere zuerst prüfen)
  const CHANNELS = {
    "Das Erste": ["das erste", "ersten", "ard", "erstes programm"], "ZDFneo": ["zdf neo", "zdfneo"], "ZDFinfo": ["zdf info", "zdfinfo"], "ZDF": ["zdf", "zweites programm"],
    "RTLZWEI": ["rtl zwei", "rtl 2", "rtl2", "rtlzwei"], "RTLup": ["rtl up", "rtlup"], "SUPER RTL": ["super rtl"], "NITRO": ["rtl nitro", "nitro"], "RTL": ["rtl"], "VOXup": ["voxup", "vox up"], "VOX": ["vox"], "ntv": ["n-tv", "ntv"],
    "ProSieben MAXX": ["prosieben maxx", "pro sieben maxx", "pro7 maxx"], "ProSieben": ["prosieben", "pro sieben", "pro 7", "pro7"], "SAT.1 Gold": ["sat.1 gold", "sat 1 gold", "sat1 gold"], "SAT.1": ["sat.1", "sat 1", "sat1"],
    "Kabel Eins Doku": ["kabel eins doku", "kabel 1 doku", "kabel1 doku"], "Kabel Eins": ["kabel eins", "kabel 1", "kabel1"], "sixx": ["sixx"], "DMAX": ["dmax", "d-max"], "TLC": ["tlc"], "Tele 5": ["tele 5", "tele5"], "WELT": ["welt tv", "n24"],
    "3sat": ["3sat", "3 sat", "drei sat"], "arte": ["arte"], "KiKA": ["kika"], "phoenix": ["phoenix"], "ONE": ["ard one", "one hd"], "tagesschau24": ["tagesschau24", "tagesschau 24"], "ARD alpha": ["ard alpha", "ard-alpha"],
    "SWR": ["swr"], "hr-fernsehen": ["hr-fernsehen", "hr fernsehen", "hr"], "WDR": ["wdr"], "NDR": ["ndr"], "BR": ["br fernsehen", "br"], "MDR": ["mdr"], "rbb": ["rbb"], "SR": ["sr fernsehen"],
    "SPORT1": ["sport1", "sport 1"], "Eurosport": ["eurosport"], "Sky": ["sky cinema", "sky sport", "sky"], "DAZN": ["dazn"], "ORF 1": ["orf 1", "orf1", "orf eins"], "ORF 2": ["orf 2", "orf2"], "ServusTV": ["servus tv", "servustv"], "Netflix": ["netflix"], "Prime Video": ["prime video", "amazon prime"], "Disney+": ["disney+", "disney plus"]
  };
  const ALIASES = Object.entries(CHANNELS).flatMap(([n, l]) => l.map(a => [a, n])).sort((a, b) => b[0].length - a[0].length);
  const WD = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"];
  const MON = ["januar", "februar", "märz", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "dezember"];

  const tv = { active: false, ready: false, error: "", rows: [], form: null };
  const me = () => state.session && state.session.user.id;
  const pad = n => String(n).padStart(2, "0");
  const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const clock = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hint = err => (/tv_items/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „TV-Merkliste“ in Supabase ausführen." : translateError(err));

  // ---------- Schnelleingabe ----------
  function parse(raw, now = new Date()) {
    let t = " " + String(raw || "").replace(/\s+/g, " ").trim() + " ";
    const out = { title: "", kind: "film", channel: "", day: "", time: "" };
    // nur ganze Wörter; Treffer aus dem Text nehmen
    const take = re => { const m = t.match(re); if (m) t = t.replace(m[0], " "); return m; };
    let m;

    // Datum zuerst (27.12. / 27.12.2026 / 27. Dezember), damit „20.12.“ nicht als Uhrzeit gilt
    const setDate = (d, mo, y) => {
      let year = y ? (+y < 100 ? 2000 + +y : +y) : now.getFullYear();
      let x = new Date(year, mo - 1, d);
      if (x.getMonth() !== mo - 1) return false;
      if (!y && isoDay(x) < isoDay(now)) x = new Date(++year, mo - 1, d);
      out.day = isoDay(x);
      return true;
    };
    if ((m = t.match(/\s(?:am\s+|den\s+)*(\d{1,2})\.\s?(\d{1,2})\.(\d{4}|\d{2}(?![:.\d]))?(?=[\s,])/i)) && +m[2] >= 1 && +m[2] <= 12 && setDate(+m[1], +m[2], m[3])) t = t.replace(m[0], " ");
    else if ((m = t.match(new RegExp(`\\s(?:am\\s+|den\\s+)*(\\d{1,2})\\.?\\s(${MON.join("|")})(?:\\s(\\d{4}))?(?=[\\s,])`, "i"))) && setDate(+m[1], MON.indexOf(m[2].toLowerCase()) + 1, m[3])) t = t.replace(m[0], " ");

    // Uhrzeit: 20:15, 20.15, 20 Uhr, 20 Uhr 15
    if ((m = take(/\s(?:um\s+|ab\s+)?([01]?\d|2[0-4])[:.]([0-5]\d)(?:\s?uhr)?(?=[\s,])/i)) || (m = take(/\s(?:um\s+|ab\s+)?([01]?\d|2[0-4])\s?uhr(?:\s([0-5]?\d))?(?=[\s,])/i))) {
      out.time = `${pad(+m[1] % 24)}:${pad(+(m[2] || 0))}`;
    }

    // Tag in Worten
    const shift = n => { const d = new Date(now); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return isoDay(d); };
    let word = "";
    if ((m = take(/\s(übermorgen|morgen|heute)(?:\s(?:abend|nacht|nachmittag|mittag|früh))?(?=[\s,])/i))) {
      word = m[1].toLowerCase();
      if (!out.day) out.day = shift({ heute: 0, morgen: 1, "übermorgen": 2 }[word]);
    } else if ((m = (() => {
      // „Freitag der 13. am Freitag“: der Tag mit „am“ zählt, sonst der letzte im Text
      const W = `(${WD.join("|")}|sonnabend)(?:abend|nacht|nachmittag|\\s(?:abend|nacht|nachmittag))?(?=[\\s,])`;
      const all = [...t.matchAll(new RegExp(`\\s(?:am\\s+|nächsten\\s+|kommenden\\s+)+${W}`, "gi"))], any = all.length ? all : [...t.matchAll(new RegExp(`\\s${W}`, "gi"))];
      const hit = any[any.length - 1];
      if (hit) t = t.slice(0, hit.index) + " " + t.slice(hit.index + hit[0].length);
      return hit;
    })())) {
      const i = WD.indexOf(m[1].toLowerCase().replace("sonnabend", "samstag"));
      let n = (i - now.getDay() + 7) % 7;
      if (n === 0 && out.time && out.time <= clock(now)) n = 7;
      if (!out.day) out.day = shift(n);
    }
    // „heute 0:30“ meint die kommende Nacht; ohne Tag: der nächste passende Zeitpunkt
    if (out.time && (!out.day || word === "heute") && (!out.day || out.day === isoDay(now)) && out.time <= clock(now)) out.day = !out.day || out.time < "05:00" ? shift(1) : out.day;
    else if (out.time && !out.day) out.day = shift(0);

    // Sender: mit „auf/im/bei“ überall, sonst nur am Anfang oder Ende („Der Welt-Arte-Abend“ bleibt Titel)
    t = " " + t.replace(/\s+/g, " ").replace(/\s,/g, ",").trim().replace(/^[,\s–-]+|[,\s–-]+$/g, "") + " ";
    for (const [a, name] of ALIASES) {
      const A = esc(a) + "(?:\\s?hd)?";
      const re = [new RegExp(`\\s(?:auf|im|bei|in)\\s(?:der\\s|dem\\s)?${A}(?=[\\s,])`, "i"), new RegExp(`[\\s,]\\(?${A}\\)?\\s$`, "i"), new RegExp(`^\\s${A}[\\s,:]`, "i")].find(r => r.test(t));
      if (re && t.replace(re, " ").trim()) { t = t.replace(re, " "); out.channel = name; break; }
    }

    if ((m = take(/^\s(film|serie|sendung)\s?:?\s(?=\S)/i))) out.kind = { film: "film", serie: "serie", sendung: "sonst" }[m[1].toLowerCase()];
    out.title = t.replace(/\s+/g, " ").replace(/^[\s,–-]+|[\s,–-]+$/g, "").replace(/\s(?:um|am|auf|im)$/i, "").slice(0, 200);
    if (out.title) out.title = out.title[0].toUpperCase() + out.title.slice(1);
    return out;
  }

  // ---------- Daten ----------
  async function load() {
    const from = new Date(Date.now() - 60 * 864e5).toISOString();
    const { data, error } = await sb.from("tv_items").select("*").eq("household_id", state.household.id).gte("starts_at", from).order("starts_at").limit(1000);
    if (error) throw error;
    tv.rows = data; sortRows(); tv.ready = true; tv.error = "";
  }
  const sortRows = () => tv.rows.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));

  async function save(f) {
    const when = new Date(`${f.day}T${f.time}:00`);
    if (!f.title.trim()) throw new Error("Bitte den Titel eintragen.");
    if (isNaN(when)) throw new Error("Bitte Tag und Uhrzeit eintragen.");
    const row = { title: f.title.trim().slice(0, 200), kind: f.kind, channel: f.channel.trim().slice(0, 60), starts_at: when.toISOString(), is_shared: !!f.is_shared };
    const old = f.id && tv.rows.find(x => x.id === f.id);
    // neue Uhrzeit → neue Erinnerung
    if (old && new Date(old.starts_at).getTime() !== when.getTime()) row.reminded_at = null;
    const { data, error } = await (f.id ? sb.from("tv_items").update(row).eq("id", f.id) : sb.from("tv_items").insert({ ...row, household_id: state.household.id })).select().single();
    if (error) throw new Error(hint(error));
    tv.rows = [...tv.rows.filter(x => x.id !== data.id), data];
    sortRows();
    tv.form = null;
    render(); refreshTile();
    const mins = (when - Date.now()) / 60000;
    toast(`${data.title}: ${dayText(when)}, ${clock(when)} Uhr.${mins > 20 ? " Du bekommst 15 Minuten vorher eine Mitteilung." : ""}`);
  }

  // ---------- Darstellung ----------
  function dayText(d) {
    const a = new Date(d); a.setHours(12, 0, 0, 0);
    const b = new Date(); b.setHours(12, 0, 0, 0);
    const n = Math.round((a - b) / 864e5);
    return n === 0 ? "Heute" : n === 1 ? "Morgen" : d.toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "short" });
  }

  function card(x, past) {
    const d = new Date(x.starts_at), own = x.user_id === me(), k = KINDS[x.kind] || KINDS.sonst;
    const copied = !own && tv.rows.some(y => y.user_id === me() && y.title === x.title && Math.abs(new Date(y.starts_at) - d) < 60000);
    const btn = (act, label, cls = "") => `<button type="button" class="link small ${cls}" data-tv-do="${act}">${label}</button>`;
    return `<li class="tv-li" data-tv="${x.id}"><div class="tv-row"><span class="tv-time"><strong>${clock(d)}</strong><span>${escapeHtml(past ? dayText(d) : x.channel || "")}</span></span>
        <span class="tv-main"><span class="tv-title">${k[0]} ${escapeHtml(x.title)}</span><span class="muted small">${escapeHtml([past ? x.channel : "", own ? (x.is_shared ? "👪 geteilt" : "") : "von " + (memberName(x.user_id) || "Familie")].filter(Boolean).join(" · "))}</span></span></div>
      <div class="lk-acts">${own ? (past ? btn("journal", "✓ Gesehen → Tagebuch") + btn("seen", "Nur abhaken") : btn("edit", "Ändern") + btn("share", x.is_shared ? "Nicht mehr teilen" : "👪 Teilen")) + btn("del", "Löschen", "danger-link")
        : copied ? `<span class="muted small">✓ Steht auf deiner Liste</span>` : btn("copy", "＋ Schaue ich auch")}</div></li>`;
  }

  function formHtml() {
    const f = tv.form;
    if (!f) return "";
    return `<form id="form-tv-edit" class="card form tv-form" autocomplete="off"><strong>${f.id ? "Sendung ändern" : "Bitte prüfen und ergänzen"}</strong>
      <label>Titel <input type="text" name="title" maxlength="200" required value="${escapeHtml(f.title)}"></label>
      <div class="chip-wrap">${Object.entries(KINDS).map(([k, [i, l]]) => `<button type="button" class="chip${f.kind === k ? " active" : ""}" data-tv-kind="${k}">${i} ${l}</button>`).join("")}</div>
      <div class="form-row form-row-even"><label>Tag <input type="date" name="day" required value="${f.day}"></label><label>Beginn <input type="time" name="time" required value="${f.time}"></label></div>
      <label>Sender <span class="hint">(optional)</span><input type="text" name="channel" maxlength="60" list="tv-channels" value="${escapeHtml(f.channel)}"></label>
      <datalist id="tv-channels">${Object.keys(CHANNELS).map(c => `<option value="${escapeHtml(c)}">`).join("")}</datalist>
      <div class="btn-row"><button type="submit" class="btn btn-primary btn-small">Speichern</button><button type="button" class="btn btn-small" data-tv-cancel>Abbrechen</button></div></form>`;
  }

  function render() {
    if (!tv.active) return;
    $("#tv-form").innerHTML = formHtml();
    const box = $("#tv-items");
    if (!tv.ready) { box.innerHTML = `<p class="muted cal-empty">${escapeHtml(tv.error || "Wird geladen …")}</p>`; return; }
    const limit = Date.now() - 60 * 60000;   // eine Stunde nach Beginn gilt als vorbei
    const next = tv.rows.filter(x => new Date(x.starts_at) >= limit && !x.is_seen);
    const past = tv.rows.filter(x => new Date(x.starts_at) < limit && x.user_id === me() && !x.is_seen).reverse();
    let html = "", day = "";
    for (const x of next) {
      const t = dayText(new Date(x.starts_at));
      if (t !== day) { html += `${day ? "</ul>" : ""}<h3 class="cat-title">${t}</h3><ul class="tv-list">`; day = t; }
      html += card(x, false);
    }
    if (day) html += "</ul>";
    if (!next.length) html = `<div class="empty"><div class="empty-icon">📺</div><p><strong>Nichts vorgemerkt.</strong></p><p class="muted small">Schreib oben zum Beispiel: Tatort Sonntag 20:15 ARD</p></div>`;
    if (past.length) html += `<h3 class="cat-title">Schon gelaufen</h3><ul class="tv-list">${past.slice(0, 30).map(x => card(x, true)).join("")}</ul>`;
    box.innerHTML = html;
  }

  // ---------- Bedienung ----------
  $("#form-tv").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => {
      const p = parse(f.text.value);
      // Unvollständig, schon vorbei oder weit weg: lieber noch einmal zeigen
      const when = new Date(`${p.day}T${p.time}:00`), ok = p.title && p.day && p.time && when > Date.now() - 3 * 36e5 && when < Date.now() + 120 * 864e5;
      if (ok) await save(p);
      else { tv.form = p; render(); }
      f.reset();
    });
  });

  $("#tv-form").addEventListener("input", e => { if (tv.form && e.target.name) tv.form[e.target.name] = e.target.value; });
  $("#tv-form").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b || !tv.form) return;
    if (b.dataset.tvKind) { tv.form.kind = b.dataset.tvKind; render(); }
    if ("tvCancel" in b.dataset) { tv.form = null; render(); }
  });
  $("#tv-form").addEventListener("submit", e => { e.preventDefault(); PP.withBusy(e.target, () => save(tv.form)); });

  async function patch(x, upd) {
    const { error } = await sb.from("tv_items").update(upd).eq("id", x.id);
    if (error) throw new Error(hint(error));
    Object.assign(x, upd);
    render(); refreshTile();
  }

  $("#tv-items").addEventListener("click", async e => {
    const b = e.target.closest("[data-tv-do]");
    if (!b) return;
    const x = tv.rows.find(y => y.id === b.closest("[data-tv]").dataset.tv), act = b.dataset.tvDo;
    if (!x) return;
    b.disabled = true;
    try {
      const d = new Date(x.starts_at);
      if (act === "edit") { tv.form = { id: x.id, title: x.title, kind: x.kind, channel: x.channel, day: isoDay(d), time: clock(d), is_shared: x.is_shared }; render(); $("#tv-form").scrollIntoView({ behavior: "smooth", block: "center" }); }
      if (act === "share") { await patch(x, { is_shared: !x.is_shared }); toast(x.is_shared ? "Die Familie sieht die Sendung jetzt." : "Nur noch für dich sichtbar."); }
      if (act === "copy") await save({ title: x.title, kind: x.kind, channel: x.channel, day: isoDay(d), time: clock(d), is_shared: false });
      if (act === "seen") { await patch(x, { is_seen: true }); toast("Abgehakt."); }
      if (act === "journal") {
        // Nach Mitternacht zählt noch der Abend davor
        const day = new Date(d); if (day.getHours() < 5) day.setDate(day.getDate() - 1);
        PP.openLater("journal", { media: { type: x.kind === "film" ? "film" : "serie", title: x.title }, date: isoDay(day), tvId: x.id }, "#/tagebuch");
      }
      if (act === "del") {
        if (!confirm(`„${x.title}“ löschen?`)) return;
        const { error } = await sb.from("tv_items").delete().eq("id", x.id);
        if (error) throw new Error(hint(error));
        tv.rows = tv.rows.filter(y => y !== x);
        render(); refreshTile();
      }
    } catch (err) { toast(translateError(err), true); }
    finally { b.disabled = false; }
  });

  // ---------- Schnittstellen ----------
  async function refreshTile() {
    if (!state.session) return;
    const { data, error } = await sb.from("tv_items").select("title, starts_at").eq("user_id", me()).eq("is_seen", false)
      .gte("starts_at", new Date(Date.now() - 30 * 60000).toISOString()).order("starts_at").limit(1);
    const x = !error && data && data[0];
    $("#tile-tv-status").textContent = x ? `${dayText(new Date(x.starts_at))} ${clock(new Date(x.starts_at))} · ${x.title}` : "Nichts verpassen";
  }
  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!tv.ready) tv.error = hint(err); }
    if (!tv.form) render();
  }

  PP.tv = {
    parse,
    // Heute bis morgen früh um 5 (für die Startseite)
    async tonight() {
      const end = new Date(); if (end.getHours() >= 5) end.setDate(end.getDate() + 1); end.setHours(5, 0, 0, 0);
      const { data, error } = await sb.from("tv_items").select("title, channel, starts_at").eq("user_id", me()).eq("is_seen", false)
        .gte("starts_at", new Date(Date.now() - 30 * 60000).toISOString()).lt("starts_at", end.toISOString()).order("starts_at");
      return error ? [] : data;
    },
    // Vom Tagebuch, sobald der Eintrag gespeichert ist
    async seen(id) { const { error } = await sb.from("tv_items").update({ is_seen: true }).eq("id", id); if (error) console.warn("TV:", error); }
  };
  PP.modules.tv = {
    enter() { tv.active = true; tv.form = null; render(); reload(); },
    leave() { tv.active = false; },
    resume() { if (tv.active) reload(); else refreshTile(); },
    refreshTile,
    reset() { tv.active = tv.ready = false; tv.rows = []; tv.form = null; tv.error = ""; $("#form-tv").reset(); }
  };
})();
