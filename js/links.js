// =========================================================
// Pichis Planner – Links („später lesen“)
// Kommen aus der App, per Mail (Betreff „Link“) oder über das Teilen-Menü.
// Titel und Bild lädt die App beim Öffnen nach (Funktion „media“, Vorschau).
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, storageGet, storageSet, memberName } = PP;

  const TABS = [["open", "🔖 Ungelesen"], ["star", "⭐ Favoriten"], ["done", "🗂 Archiv"], ["family", "👪 Familie"]];
  const li = { active: false, ready: false, error: "", rows: [], tab: storageGet("pp_links_tab") || "open", query: "", loadingMeta: false, address: "" };
  const me = () => state.session && state.session.user.id;
  const mine = x => x.user_id === me();
  const http = u => (/^https?:\/\//i.test(u || "") ? u : "");
  const host = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
  const endpoint = () => PP.cfg.SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/mailin";
  const hint = err => (/\blinks\b/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Links“ in Supabase ausführen." : translateError(err));

  // Adresse prüfen und Werbe-Anhängsel entfernen (gleiche Regeln in der Funktion „mailin“)
  function cleanUrl(raw) {
    let t = String(raw || "").trim();
    const m = t.match(/https?:\/\/[^\s<>"]+/i);
    if (m) t = m[0]; else if (/^[\w-]+(\.[\w-]+)+([/?#]\S*)?$/.test(t)) t = "https://" + t; else return "";
    try {
      const u = new URL(t.replace(/[).,;!?'”“]+$/, ""));
      for (const k of [...u.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|igshid|mc_cid|mc_eid)$/i.test(k)) u.searchParams.delete(k);
      return u.href.length <= 2000 ? u.href : "";
    } catch { return ""; }
  }

  function ago(iso) {
    const min = Math.round((Date.now() - new Date(iso)) / 60000);
    if (min < 60) return min < 2 ? "gerade eben" : `vor ${min} Min.`;
    if (min < 1440) return `vor ${Math.round(min / 60)} Std.`;
    return new Date(iso).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" });
  }

  // ---------- Daten ----------
  async function load() {
    const { data, error } = await sb.from("links").select("*").eq("household_id", state.household.id).order("created_at", { ascending: false }).limit(1000);
    if (error) throw error;
    li.rows = data;
    li.ready = true;
    li.error = "";
  }

  // Titel, Bild und Beschreibung nachladen
  async function fetchMeta() {
    if (li.loadingMeta) return;
    li.loadingMeta = true;
    try {
      for (const x of li.rows.filter(r => mine(r) && !r.meta_at).slice(0, 15)) {
        const { data } = await sb.functions.invoke("media", { body: { action: "preview", url: x.url } }).catch(() => ({}));
        if (!me() || !li.rows.includes(x)) return;
        const upd = { meta_at: new Date().toISOString(), site: host(x.url) };
        if (data && data.title) Object.assign(upd, {
          title: x.title || String(data.title).slice(0, 300), description: String(data.description || "").slice(0, 600), image: http(data.image_url).slice(0, 1000)
        });
        Object.assign(x, upd);
        const { error } = await sb.from("links").update(upd).eq("id", x.id);
        if (error) console.warn("Link-Vorschau:", error);
        render();
      }
    } finally { li.loadingMeta = false; }
  }

  async function add(raw) {
    const url = cleanUrl(raw);
    if (!url) throw new Error("Das ist keine gültige Adresse.");
    const old = li.rows.find(x => mine(x) && x.url === url);
    if (old) {
      await patch(old, { is_read: false });
      toast("Den Link hattest du schon. Er steht wieder unter „Ungelesen“.");
    } else {
      const { data, error } = await sb.from("links").insert({ household_id: state.household.id, url, site: host(url) }).select().single();
      if (error) throw new Error(hint(error));
      li.rows.unshift(data);
      toast("Link gespeichert.");
    }
    li.tab = "open"; li.query = ""; $("#lk-search").value = "";
    render(); refreshTile(); fetchMeta();
  }

  async function patch(x, upd) {
    const before = Object.fromEntries(Object.keys(upd).map(k => [k, x[k]]));
    Object.assign(x, upd);
    render();
    const { error } = await sb.from("links").update(upd).eq("id", x.id);
    if (error) { Object.assign(x, before); render(); throw new Error(hint(error)); }
  }

  // ---------- Darstellung ----------
  const inTab = (x, t) => t === "family" ? !mine(x) || x.is_shared : mine(x) && (t === "star" ? x.is_star : t === "done" ? x.is_read : !x.is_read);

  function card(x) {
    const own = mine(x), url = http(x.url);
    return `<li class="lk-li${x.is_read && own ? " is-read" : ""}" data-lk="${x.id}">
      <a class="news-item" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
        ${http(x.image).startsWith("https:") ? `<img class="news-img" src="${escapeHtml(x.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
        <span class="news-text"><span class="news-meta">${escapeHtml(x.site || host(url))} · ${escapeHtml(ago(x.created_at))}${own ? "" : ` · von ${escapeHtml(memberName(x.user_id) || "Familie")}`}</span>
          <span class="news-title">${escapeHtml(x.title || (x.meta_at ? url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 90) : "Titel wird geladen …"))}</span>
          ${x.description ? `<span class="news-teaser">${escapeHtml(x.description)}</span>` : ""}</span></a>
      ${own ? `<div class="lk-acts">
        <button type="button" class="link small" data-lk-do="read">${x.is_read ? "↩︎ Ungelesen" : "✓ Gelesen"}</button>
        <button type="button" class="link small${x.is_star ? " on" : ""}" data-lk-do="star" aria-pressed="${x.is_star}">${x.is_star ? "★" : "☆"} Favorit</button>
        <button type="button" class="link small${x.is_shared ? " on" : ""}" data-lk-do="share" aria-pressed="${x.is_shared}">👪 ${x.is_shared ? "Geteilt" : "Teilen"}</button>
        <button type="button" class="link small danger-link" data-lk-do="del">Löschen</button></div>` : ""}
    </li>`;
  }

  function render() {
    if (!li.active) return;
    $("#lk-tabs").innerHTML = TABS.map(([k, l]) => { const n = k === "open" ? li.rows.filter(x => inTab(x, k)).length : 0;
      return `<button type="button" class="chip${!li.query && li.tab === k ? " active" : ""}" data-lk-tab="${k}">${l}${n ? ` <span class="chip-count">${n}</span>` : ""}</button>`; }).join("");
    const box = $("#lk-items");
    if (!li.ready) { box.innerHTML = `<p class="muted cal-empty">${escapeHtml(li.error || "Links werden geladen …")}</p>`; return; }
    const w = li.query.toLowerCase().split(/\s+/).filter(Boolean);
    const list = li.rows.filter(x => w.length ? w.every(y => [x.title, x.url, x.description].join(" ").toLowerCase().includes(y)) : inTab(x, li.tab));
    const empty = { open: "Alles gelesen. Neue Links sammelst du oben, per Mail oder über „Teilen“.", star: "Noch keine Favoriten.", done: "Noch nichts gelesen.", family: "Noch keine geteilten Links." };
    box.innerHTML = list.length ? `<ul class="news-list">${list.slice(0, 300).map(card).join("")}</ul>` : `<p class="muted cal-empty">${w.length ? "Nichts gefunden." : empty[li.tab]}</p>`;
  }

  function renderHelp() {
    const copy = t => `<code>${escapeHtml(t)}</code> <button type="button" class="btn btn-small" data-lk-copy="${escapeHtml(t)}">Kopieren</button>`;
    $("#lk-address").innerHTML = li.address ? copy(li.address) : `<a href="#/mail">Adresse unter „Eingang“ ansehen</a>`;
    $("#lk-endpoint").innerHTML = copy(endpoint());
  }

  // ---------- Bedienung ----------
  $("#form-lk").addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    PP.withBusy(f, async () => { await add(f.url.value); f.reset(); });
  });
  $("#lk-search").addEventListener("input", e => { li.query = e.target.value.trim(); render(); });

  $("#view-links").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.lkTab) { li.tab = b.dataset.lkTab; storageSet("pp_links_tab", li.tab); li.query = ""; $("#lk-search").value = ""; render(); return; }
    if (b.dataset.lkCopy) {
      try { await navigator.clipboard.writeText(b.dataset.lkCopy); toast("Kopiert."); } catch { toast("Kopieren ging nicht – bitte markieren und kopieren.", true); }
      return;
    }
    const row = b.closest("[data-lk]"), x = row && li.rows.find(y => y.id === row.dataset.lk);
    if (!x) return;
    try {
      const act = b.dataset.lkDo;
      if (act === "read") { await patch(x, { is_read: !x.is_read }); toast(x.is_read ? "Ins Archiv verschoben." : "Wieder ungelesen."); }
      if (act === "star") await patch(x, { is_star: !x.is_star });
      if (act === "share") { await patch(x, { is_shared: !x.is_shared }); toast(x.is_shared ? "Die Familie sieht den Link jetzt." : "Nur noch für dich sichtbar."); }
      if (act === "del") {
        if (!confirm(`„${(x.title || x.url).slice(0, 80)}“ löschen?`)) return;
        const { error } = await sb.from("links").delete().eq("id", x.id);
        if (error) throw new Error(hint(error));
        li.rows = li.rows.filter(y => y !== x);
        render();
      }
      refreshTile();
    } catch (err) { toast(translateError(err), true); }
  });

  // ---------- Modul ----------
  async function refreshTile() {
    if (!state.session) return;
    const { count, error } = await sb.from("links").select("id", { count: "exact", head: true }).eq("user_id", me()).eq("is_read", false);
    $("#tile-lk-status").textContent = error || !count ? "Später lesen" : `${count} ungelesen`;
  }

  async function reload() {
    try { await load(); } catch (err) { console.error(err); if (!li.ready) li.error = hint(err); else toast(hint(err), true); }
    render();
    if (li.ready) fetchMeta();
  }

  PP.modules.links = {
    async enter() {
      li.active = true;
      const go = PP.takePending && PP.takePending("links");
      li.query = go ? go.title || "" : "";
      $("#lk-search").value = li.query;
      render(); renderHelp(); reload();
      if (!li.address) {
        const { data } = await sb.functions.invoke("mailin", { body: { action: "info" } }).catch(() => ({}));
        if (data && data.address) { li.address = data.address; renderHelp(); }
      }
    },
    leave() { li.active = false; },
    resume() { if (li.active) reload(); else refreshTile(); },
    refreshTile,
    reset() { li.active = li.ready = false; li.rows = []; li.query = ""; li.error = ""; }
  };
})();
