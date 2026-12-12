// =========================================================
// Pichis Planner – Startseite selbst einrichten
// Kacheln sortieren (Ziehen), in „Mehr“ schieben und breit anzeigen (je Person)
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError, storageGet, storageSet } = PP;

  const CACHE_KEY = "pp_tiles";
  let layout = null;          // [{ id, hidden, wide }]  hidden = liegt unter „Mehr“
  let saveTimer = null;
  let loaded = false;         // Profil-Einstellung schon übernommen?
  let editing = false;
  let moreOpen = storageGet("pp_tiles_more") === "1";

  const mainBox = () => $("#tiles-main");
  const moreBox = () => $("#tiles-more");
  const moreBtn = () => $("#tile-more");

  // Kachel-Kennung aus dem Link (#/aufgaben → aufgaben); ohne Link: nach Name
  function tileId(el) {
    if (el.dataset.tile) return el.dataset.tile;
    const href = el.getAttribute("href") || "";
    const id = href.replace(/^#\/?/, "") || (el.querySelector(".tile-name") || {}).textContent.trim().toLowerCase().replace(/\W+/g, "-");
    el.dataset.tile = id;
    return id;
  }

  function tiles() {
    const isTile = el => el.classList.contains("tile") && el.id !== "tile-more";
    return [...(mainBox() ? mainBox().children : []), ...(moreBox() ? moreBox().children : [])].filter(isTile);
  }

  // Gespeicherte Einstellung mit den vorhandenen Kacheln abgleichen
  // (neue Kacheln aus späteren Versionen erscheinen automatisch am Ende)
  function normalize(saved) {
    const all = tiles().map(tileId);
    const out = [];
    for (const s of Array.isArray(saved) ? saved : []) {
      if (s && all.includes(s.id) && !out.some(o => o.id === s.id)) out.push({ id: s.id, hidden: !!s.hidden, wide: !!s.wide });
    }
    for (const id of all) if (!out.some(o => o.id === id)) out.push({ id, hidden: false, wide: false });
    return out;
  }

  function badges(el, t) {
    let b = el.querySelector(".tile-edit");
    if (!editing) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement("span");
      b.className = "tile-edit";
      el.appendChild(b);
    }
    const name = (el.querySelector(".tile-name") || {}).textContent || "";
    b.innerHTML = `<button type="button" class="tile-eb tile-eb-move" data-te-move="${escapeHtml(t.id)}" aria-label="${escapeHtml(name)} ${t.hidden ? "auf die Startseite" : "nach „Mehr“"}">${t.hidden ? "+" : "−"}</button>`
      + `<button type="button" class="tile-eb tile-eb-wide${t.wide ? " on" : ""}" data-te-wide="${escapeHtml(t.id)}" aria-label="${escapeHtml(name)} breit/schmal">↔︎</button>`;
  }

  function apply() {
    const box = mainBox(), more = moreBox();
    if (!box || !more || !layout) return;
    const byId = new Map(tiles().map(el => [tileId(el), el]));
    for (const t of layout) {
      const el = byId.get(t.id);
      if (!el) continue;
      (t.hidden ? more : box).appendChild(el);
      el.hidden = false;
      el.classList.toggle("tile-wide", t.wide);
      badges(el, t);
    }
    const nMore = layout.filter(t => t.hidden).length;
    const btn = moreBtn();
    box.appendChild(btn);                               // „Mehr“ immer als letzte Kachel
    btn.hidden = editing || !nMore;
    btn.setAttribute("aria-expanded", String(moreOpen));
    btn.querySelector(".tile-name").textContent = moreOpen ? "Weniger" : "Mehr";
    btn.querySelector(".tile-icon").textContent = moreOpen ? "➖" : "➕";
    $("#tile-more-status").textContent = `${nMore} ${nMore === 1 ? "Bereich" : "Bereiche"}`;
    $("#tiles-more-wrap").hidden = !(editing || (moreOpen && nMore));
    $("#tiles-more-wrap").classList.toggle("is-empty", !nMore);
    const empty = $("#tiles-empty");
    if (empty) empty.hidden = editing || layout.some(t => !t.hidden);
  }

  function load() {
    let saved = state.profile && state.profile.home_tiles;
    if (!saved) { try { saved = JSON.parse(storageGet(CACHE_KEY) || "null"); } catch { saved = null; } }
    layout = normalize(saved);
    apply();
    renderSettings();
  }

  function scheduleSave() {
    storageSet(CACHE_KEY, JSON.stringify(layout));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const { error } = await sb.from("profiles").update({ home_tiles: layout }).eq("id", state.session.user.id);
      if (error) {
        toast(/home_tiles/.test(error.message || "") ? "Gilt erst nur auf diesem Gerät – für alle Geräte bitte das SQL aus Schritt 26 ausführen." : translateError(error), true);
        return;
      }
      if (state.profile) state.profile.home_tiles = layout;
    }, 700);
  }

  function changed() {
    apply();
    renderSettings();
    scheduleSave();
  }

  // Reihenfolge nach dem Ziehen aus der Seite übernehmen
  function layoutFromDom() {
    const old = new Map(layout.map(t => [t.id, t]));
    const read = (box, hidden) => [...box.children].filter(el => el.classList.contains("tile") && el.id !== "tile-more")
      .map(el => ({ id: tileId(el), hidden, wide: !!(old.get(tileId(el)) || {}).wide }));
    layout = [...read(mainBox(), false), ...read(moreBox(), true)];
  }

  // ---------- „Mehr“ auf- und zuklappen ----------
  $("#tile-more").addEventListener("click", () => {
    moreOpen = !moreOpen;
    storageSet("pp_tiles_more", moreOpen ? "1" : "0");
    apply();
    if (moreOpen) setTimeout(() => $("#tiles-more-wrap").scrollIntoView({ behavior: "smooth", block: "nearest" }), 50);
  });

  // ---------- Bearbeiten direkt auf der Startseite ----------
  function setEditing(on) {
    editing = on;
    document.body.classList.toggle("tiles-editing", on);
    $("#btn-tiles-edit").hidden = on;
    $("#btn-tiles-done").hidden = !on;
    $("#tiles-edit-hint").hidden = !on;
    if (!layout) layout = normalize(null);
    apply();
  }
  $("#btn-tiles-edit").addEventListener("click", () => setEditing(true));
  $("#btn-tiles-done").addEventListener("click", () => { setEditing(false); toast("Startseite gespeichert."); });

  // Klicks: im Bearbeiten-Modus keine Navigation, sondern Knöpfe
  const home = document.getElementById("tiles-main").parentElement;
  home.addEventListener("click", e => {
    if (!editing) return;
    const tile = e.target.closest(".tile");
    if (!tile || !home.contains(tile)) return;
    e.preventDefault();
    if (drag.moved) { drag.moved = false; return; }
    const mv = e.target.closest("[data-te-move]"), wd = e.target.closest("[data-te-wide]");
    if (mv) {
      const t = layout.find(x => x.id === mv.dataset.teMove);
      if (!t) return;
      t.hidden = !t.hidden;
      // nach „Mehr“: ans Ende; zurück: hinter die letzte sichtbare Kachel
      layout = layout.filter(x => x !== t);
      const lastShown = layout.map(x => x.hidden).lastIndexOf(false);
      layout.splice(t.hidden ? layout.length : lastShown + 1, 0, t);
      changed();
    } else if (wd) {
      const t = layout.find(x => x.id === wd.dataset.teWide);
      if (t) { t.wide = !t.wide; changed(); }
    }
  }, true);

  // Ziehen mit Finger oder Maus (Pointer Events)
  const drag = { el: null, ghost: null, startX: 0, startY: 0, dx: 0, dy: 0, moved: false, scroll: null, lastY: 0, pid: null };

  function tileAt(x, y) {
    const hit = document.elementFromPoint(x, y);
    const t = hit && hit.closest(".tile");
    if (!t || t === drag.el || t.id === "tile-more") return null;
    return (t.parentElement === mainBox() || t.parentElement === moreBox()) ? t : null;
  }

  home.addEventListener("pointerdown", e => {
    if (!editing || e.button > 0) return;
    drag.moved = false;
    if (e.target.closest(".tile-eb")) return;
    const tile = e.target.closest(".tile");
    if (!tile || tile.id === "tile-more" || !(tile.parentElement === mainBox() || tile.parentElement === moreBox())) return;
    drag.el = tile; drag.pid = e.pointerId;
    drag.startX = e.clientX; drag.startY = e.clientY; drag.moved = false;
    const r = tile.getBoundingClientRect();
    drag.dx = e.clientX - r.left; drag.dy = e.clientY - r.top;
  });

  function startGhost(e) {
    const r = drag.el.getBoundingClientRect();
    const g = drag.el.cloneNode(true);
    g.removeAttribute("id");
    g.querySelectorAll("[id]").forEach(x => x.removeAttribute("id"));
    g.classList.add("tile-ghost");
    g.style.width = r.width + "px";
    g.style.height = r.height + "px";
    document.body.appendChild(g);
    drag.ghost = g;
    drag.el.classList.add("tile-dragging");
    try { home.setPointerCapture(e.pointerId); } catch { /* egal */ }
  }

  function autoScroll() {
    clearInterval(drag.scroll);
    drag.scroll = setInterval(() => {
      if (!drag.ghost) { clearInterval(drag.scroll); return; }
      const edge = 70, y = drag.lastY;
      if (y < edge) window.scrollBy(0, -10);
      else if (y > window.innerHeight - edge) window.scrollBy(0, 10);
    }, 16);
  }

  home.addEventListener("pointermove", e => {
    if (!drag.el || e.pointerId !== drag.pid) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 8) return;
      startGhost(e);
      autoScroll();
    }
    e.preventDefault();
    drag.moved = true;
    drag.lastY = e.clientY;
    drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px)`;
    const target = tileAt(e.clientX, e.clientY);
    if (target) {
      const r = target.getBoundingClientRect();
      const after = target.classList.contains("tile-wide") ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2 || e.clientY > r.bottom - 8;
      target.parentElement.insertBefore(drag.el, after ? target.nextSibling : target);
    } else {
      // über leerem „Mehr“-Bereich loslassen
      const wrap = $("#tiles-more-wrap").getBoundingClientRect();
      if (e.clientY > wrap.top && e.clientY < wrap.bottom && drag.el.parentElement !== moreBox()) moreBox().appendChild(drag.el);
    }
    // „Mehr“-Knopf bleibt hinten
    mainBox().appendChild(moreBtn());
  });

  function endDrag() {
    if (!drag.el) return;
    clearInterval(drag.scroll);
    if (drag.ghost) {
      drag.ghost.remove();
      drag.el.classList.remove("tile-dragging");
      layoutFromDom();
      changed();
    }
    drag.el = null; drag.ghost = null; drag.pid = null;
    setTimeout(() => { drag.moved = false; }, 60);   // Klick direkt nach dem Loslassen ignorieren
  }
  home.addEventListener("pointerup", endDrag);
  home.addEventListener("pointercancel", endDrag);

  // ---------- Einstellungen (Liste) ----------
  function info(id) {
    const el = tiles().find(t => tileId(t) === id);
    return {
      icon: el ? (el.querySelector(".tile-icon") || {}).textContent || "" : "",
      name: el ? (el.querySelector(".tile-name") || {}).textContent || id : id
    };
  }

  function renderSettings() {
    const list = $("#tiles-settings");
    if (!list || !layout) return;
    list.innerHTML = layout.map((t, i) => {
      const { icon, name } = info(t.id);
      return `<li class="ts-row${t.hidden ? " is-hidden" : ""}">
        <label class="ts-show" title="Auf der Startseite (sonst unter „Mehr“)">
          <input type="checkbox" data-ts-show="${i}" ${t.hidden ? "" : "checked"} aria-label="${escapeHtml(name)} auf der Startseite">
          <span class="ts-icon">${escapeHtml(icon)}</span>
          <span class="ts-name">${escapeHtml(name)}${t.hidden ? ` <span class="muted small">· Mehr</span>` : ""}</span>
        </label>
        <button type="button" class="ts-btn${t.wide ? " on" : ""}" data-ts-wide="${i}" aria-pressed="${t.wide}" title="Breit anzeigen" aria-label="${escapeHtml(name)} breit anzeigen">↔︎</button>
        <button type="button" class="ts-btn" data-ts-up="${i}" ${i === 0 ? "disabled" : ""} aria-label="${escapeHtml(name)} nach oben">↑</button>
        <button type="button" class="ts-btn" data-ts-down="${i}" ${i === layout.length - 1 ? "disabled" : ""} aria-label="${escapeHtml(name)} nach unten">↓</button>
      </li>`;
    }).join("");
  }

  function changedFocus(sel) {
    changed();
    if (sel) { const b = $(sel); if (b && !b.disabled) b.focus(); }
  }

  $("#tiles-settings").addEventListener("change", e => {
    const i = e.target.dataset.tsShow;
    if (i === undefined) return;
    layout[+i].hidden = !e.target.checked;
    changed();
  });
  $("#tiles-settings").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tsWide !== undefined) { const t = layout[+b.dataset.tsWide]; t.wide = !t.wide; changedFocus(`[data-ts-wide="${b.dataset.tsWide}"]`); }
    if (b.dataset.tsUp !== undefined) {
      const i = +b.dataset.tsUp; if (i < 1) return;
      [layout[i - 1], layout[i]] = [layout[i], layout[i - 1]];
      changedFocus(`[data-ts-up="${i - 1}"]`);
    }
    if (b.dataset.tsDown !== undefined) {
      const i = +b.dataset.tsDown; if (i >= layout.length - 1) return;
      [layout[i + 1], layout[i]] = [layout[i], layout[i + 1]];
      changedFocus(`[data-ts-down="${i + 1}"]`);
    }
  });
  $("#btn-tiles-reset").addEventListener("click", () => {
    if (!confirm("Startseite auf die ursprüngliche Anordnung zurücksetzen?")) return;
    // ursprüngliche Reihenfolge = Reihenfolge in der Seite beim Laden
    layout = ORIGINAL.map(id => ({ id, hidden: false, wide: false }));
    changed();
  });

  const ORIGINAL = tiles().map(tileId);

  // Sofort aus dem Zwischenspeicher anwenden (vor dem Laden des Profils)
  try { const c = JSON.parse(storageGet(CACHE_KEY) || "null"); if (c) { layout = normalize(c); apply(); } } catch { /* egal */ }

  PP.tiles = { load };
  PP.modules.tiles = {
    enter() {}, leave() { if (editing) setEditing(false); },
    resume() {},
    refreshTile() { if (!loaded && state.profile) { loaded = true; load(); } },
    reset() { layout = null; loaded = false; storageSet(CACHE_KEY, "null"); }
  };
})();
