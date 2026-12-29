// =========================================================
// Pichis Planner – „Impuls des Tages“ auf der Startseite
// Ein kurzer Text mit Tagesfrage, für alle in der Familie derselbe.
// Die Texte liegen in Supabase (Tabelle impulses, je Monat und Tag).
// Ohne Text für den Tag bleibt die Karte weg.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, escapeHtml, storageGet, storageSet } = PP;

  const CACHE = "pp_impulse";
  let shown = "", open = false, busy = false;

  const keyOf = d => `${d.getMonth() + 1}-${d.getDate()}`;
  const off = () => storageGet("pp_impulse_off") === "1";

  function readCache(key) {
    try { const c = JSON.parse(storageGet(CACHE) || "null"); return c && c.key === key ? c.item : null; } catch { return null; }
  }

  function paint(key, item) {
    const box = $("#impulse-box");
    if (!item || off()) { box.hidden = true; return; }
    if (shown !== key) { shown = key; open = false; }   // neuer Tag: wieder zugeklappt
    box.innerHTML = `<div class="td-head">Impuls des Tages</div>
      <h3 class="im-title">${escapeHtml(item.title)}</h3>
      <p class="im-text${open ? "" : " short"}" id="im-text">${escapeHtml(item.body)}</p>
      <button type="button" class="link small im-more" aria-expanded="${open}" aria-controls="im-text">${open ? "Weniger" : "Weiterlesen"}</button>
      ${item.question ? `<p class="im-question"><span aria-hidden="true">💭</span><span>${escapeHtml(item.question)}</span></p>` : ""}`;
    box.hidden = false;
  }

  async function refresh() {
    if (off()) { $("#impulse-box").hidden = true; return; }
    if (busy || !state.session) return;
    const now = new Date(), key = keyOf(now), cached = readCache(key);
    paint(key, cached);
    busy = true;
    try {
      const { data, error } = await sb.from("impulses").select("title, body, question")
        .eq("month", now.getMonth() + 1).eq("day", now.getDate()).maybeSingle();
      if (error) throw error;
      if (!state.session) return;                        // inzwischen abgemeldet
      storageSet(CACHE, JSON.stringify({ key, item: data }));
      if (JSON.stringify(data) !== JSON.stringify(cached)) paint(key, data);
    } catch (err) {
      console.warn("Impuls:", err);                      // offline oder SQL fehlt: Karte bleibt, wie sie ist
    } finally { busy = false; }
  }

  $("#impulse-box").addEventListener("click", e => {
    const b = e.target.closest(".im-more");
    if (!b) return;
    open = !open;
    $("#im-text").classList.toggle("short", !open);
    b.setAttribute("aria-expanded", String(open));
    b.textContent = open ? "Weniger" : "Weiterlesen";
  });

  const tg = $("#impulse-toggle");
  tg.checked = !off();
  tg.addEventListener("change", () => { storageSet("pp_impulse_off", tg.checked ? "0" : "1"); refresh(); });

  PP.modules.impulse = {
    enter() {}, leave() {}, resume() { refresh(); },
    refreshTile: refresh,
    reset() { shown = ""; open = false; $("#impulse-box").hidden = true; }
  };
})();
