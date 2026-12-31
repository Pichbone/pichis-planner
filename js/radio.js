// =========================================================
// Pichis Planner – Internetradio
// Sender aus dem freien Verzeichnis radio-browser.info, Favoriten je Person.
// Der Player hängt nicht an einer Ansicht: Er spielt weiter, wenn man in der App
// den Bereich wechselt, und meldet sich beim Sperrbildschirm an (Media Session).
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, storageGet, storageSet } = PP;

  const SERVERS = ["https://de1.api.radio-browser.info", "https://all.api.radio-browser.info", "https://fi1.api.radio-browser.info"];
  const MAX_FAVS = 40;
  const RETRY = [1, 2, 4, 8, 15, 30];     // Sekunden bis zum nächsten Verbindungsversuch
  const TABS = [
    ["favs", "⭐ Favoriten"],
    ["top", "Beliebt", { countrycode: "DE" }],
    ["rlp", "Rheinland-Pfalz", { countrycode: "DE", state: "Rheinland-Pfalz" }],
    ["he", "Hessen", { countrycode: "DE", state: "Hessen" }],
    ["charts", "Charts", { countrycode: "DE", tag: "charts" }],
    ["edm", "EDM", { tag: "edm" }],
    ["dance", "Dance", { tag: "dance" }],
    ["house", "House", { tag: "house" }],
    ["news", "Nachrichten", { countrycode: "DE", tag: "news" }],
    ["songs", "🎵 Gemerkte Titel"]
  ];

  const ra = { active: false, tab: null, query: "", list: [], cache: new Map(), loading: false, error: "", req: 0 };
  // want = der Nutzer möchte hören; status = was gerade wirklich passiert
  const pl = { station: null, want: false, status: "stopped", tries: 0, timer: null, stall: null, run: 0, sleepAt: 0, sleepTimer: null };
  const SLEEP = [15, 30, 45, 60, 90];     // Minuten

  const audio = new Audio();
  audio.preload = "none";
  // HLS-Sender (.m3u8) können nicht alle Browser abspielen – sonst gar nicht erst anbieten
  const canHls = !!audio.canPlayType("application/vnd.apple.mpegurl");

  // ---------- Favoriten und letzter Sender ----------
  const favKey = () => `pp_radio_favs_${state.session ? state.session.user.id : ""}`;
  const lastKey = () => `pp_radio_last_${state.session ? state.session.user.id : ""}`;
  function readJson(key, fallback) { try { return JSON.parse(storageGet(key) || "null") || fallback; } catch { return fallback; } }

  function favs() {
    const p = state.profile;
    if (p && Array.isArray(p.radio_favs)) return p.radio_favs;
    const local = readJson(favKey(), []);
    return Array.isArray(local) ? local : [];
  }
  const isFav = id => favs().some(s => s.id === id);

  async function saveFavs(list) {
    const p = state.profile;
    storageSet(favKey(), JSON.stringify(list));
    // Ohne die Spalte radio_favs gelten Favoriten nur auf diesem Gerät
    if (!p || !("radio_favs" in p)) return;
    const before = p.radio_favs;
    p.radio_favs = list;
    const { error } = await sb.from("profiles").update({ radio_favs: list }).eq("id", state.session.user.id);
    if (error) {
      if (p.radio_favs === list) { p.radio_favs = before; storageSet(favKey(), JSON.stringify(before || [])); render(); paintBar(); }
      toast(PP.translateError(error), true);
    }
  }

  function toggleFav(s) {
    const list = favs();
    if (isFav(s.id)) saveFavs(list.filter(x => x.id !== s.id));
    else {
      if (list.length >= MAX_FAVS) { toast(`Mehr als ${MAX_FAVS} Favoriten gehen nicht.`, true); return; }
      saveFavs([...list, s]);
    }
    render();
    paintBar();
  }

  // ---------- Senderverzeichnis ----------
  const https = u => (/^https:\/\//i.test(String(u || "").trim()) ? String(u).trim() : "");

  function toStation(x) {
    const url = https(x.url_resolved) || https(x.url);
    if (!url || !x.stationuuid || (x.hls && !canHls)) return null;
    const name = String(x.name || "").replace(/^[\s\-_#*.|>]+/, "").replace(/\s+/g, " ").trim();
    if (!name) return null;
    return {
      id: x.stationuuid, name: name.slice(0, 80), url, icon: https(x.favicon),
      info: [x.state || x.country, String(x.tags || "").split(",").map(t => t.trim()).filter(Boolean).slice(0, 2).join(", "),
        x.bitrate ? `${x.bitrate} kbit/s` : ""].filter(Boolean).join(" · ").slice(0, 90),
      spam: name.length > 60
    };
  }

  async function api(path) {
    let last;
    for (const server of SERVERS) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 8000);
      try {
        const res = await fetch(server + path, { signal: ctl.signal });
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.json();
      } catch (err) { last = err; }
      finally { clearTimeout(t); }
    }
    throw last;
  }

  async function fetchStations(filter) {
    const q = new URLSearchParams({ ...filter, is_https: "true", hidebroken: "true", order: "votes", reverse: "true", limit: "120" });
    const seen = new Set(), out = [];
    for (const x of await api("/json/stations/search?" + q)) {
      const s = toStation(x);
      if (!s) continue;
      // Manche Sender stehen dutzendfach mit Werbetexten im Verzeichnis
      const key = s.url.split("?")[0];
      if (seen.has(key) || (s.spam && !filter.name)) continue;
      seen.add(key);
      delete s.spam;
      out.push(s);
      if (out.length >= 50) break;
    }
    return out;
  }

  async function loadTab() {
    const my = ++ra.req;
    ra.error = "";
    ra.loading = false;
    const tab = TABS.find(t => t[0] === ra.tab);
    if (!ra.query && ra.tab === "songs") {
      ra.list = []; render();
      try { await loadSongs(); } catch (err) { if (my === ra.req) ra.error = songHint(err); }
      if (my === ra.req) render();
      return;
    }
    if (!ra.query && ra.tab === "favs") { ra.list = favs(); render(); return; }
    const filter = ra.query ? { name: ra.query } : tab[2];
    const key = JSON.stringify(filter);
    if (ra.cache.has(key)) { ra.list = ra.cache.get(key); render(); return; }
    ra.loading = true; ra.list = [];
    render();
    try {
      const list = await fetchStations(filter);
      ra.cache.set(key, list);
      if (my !== ra.req) return;
      ra.list = list;
    } catch (err) {
      console.warn("Radio:", err);
      if (my !== ra.req) return;
      ra.error = navigator.onLine ? "Das Senderverzeichnis antwortet gerade nicht." : "Keine Verbindung. Bitte Internet prüfen.";
    }
    ra.loading = false;
    render();
  }

  // ---------- Laufender Titel (liest die Funktion „media“ aus dem Datenstrom) ----------
  const now = { id: "", state: "", artist: "", song: "", title: "", at: 0, busy: null, timer: null };
  const songs = { list: null, saving: false };
  const songHint = err => (/radio_songs/.test((err && err.message) || "") && /exist|schema cache/.test(err.message) ? "Bitte zuerst das SQL „Ausflüge und Radiotitel“ in Supabase ausführen." : PP.translateError(err));

  async function loadSongs() {
    const { data, error } = await sb.from("radio_songs").select("*").eq("user_id", state.session.user.id).order("created_at", { ascending: false }).limit(500);
    if (error) throw error;
    songs.list = data;
  }

  function fetchNow() {
    const s = pl.station;
    if (!s) return Promise.resolve();
    if (now.busy && now.id === s.id) return now.busy;
    if (now.id !== s.id) Object.assign(now, { id: s.id, state: "", artist: "", song: "", title: "", at: 0 });
    const job = (async () => {
      const { data, error } = await sb.functions.invoke("media", { body: { action: "nowplaying", url: s.url } });
      let msg = "";
      if (error) { try { msg = (await error.context.json()).error || ""; } catch { /* egal */ } }
      if (!pl.station || pl.station.id !== s.id) return;
      now.at = Date.now();
      if (error) { now.state = /Unbekannte Aktion/.test(msg) ? "setup" : "error"; now.title = ""; }
      else Object.assign(now, { state: !data.supported ? "none" : data.title ? "ok" : "empty", title: data.title, artist: data.artist, song: data.song });
    })().catch(err => { console.warn("Radiotitel:", err); if (now.id === s.id) { now.state = "error"; now.title = ""; } })
      .finally(() => { if (now.busy === job) now.busy = null; paintNow(); });
    now.busy = job;
    paintNow();
    return job;
  }

  // Alle 30 Sekunden, aber nur solange der Radio-Bereich zu sehen ist und der Sender Titel mitsendet
  function watchNow() {
    clearTimeout(now.timer);
    paintNow();
    if (!ra.active || document.hidden || !pl.station || pl.status !== "playing") return;
    const same = now.id === pl.station.id;
    if (same && (now.state === "none" || now.state === "setup")) return;
    const wait = same && now.at ? Math.max(0, 30000 - (Date.now() - now.at)) : 0;
    now.timer = setTimeout(() => fetchNow().then(watchNow), wait);
  }
  document.addEventListener("visibilitychange", watchNow);

  const isSaved = () => !!songs.list && songs.list.some(x => x.title === (now.song || now.title) && x.artist === now.artist);
  const NOW_TEXT = { none: "Dieser Sender sendet keinen Titel mit.", empty: "Gerade kein Titel, vielleicht läuft Werbung oder Moderation.", error: "Der Titel lässt sich gerade nicht abrufen.", setup: "Bitte zuerst den neuen Code der Funktion „media“ in Supabase einsetzen." };

  function paintNow() {
    if (!ra.active) return;
    const box = $("#ra-now"), s = pl.station;
    box.hidden = !s || pl.status !== "playing";
    if (box.hidden) return;
    const mine = now.id === s.id, good = mine && now.state === "ok";
    box.innerHTML = `<span class="ra-now-t">${good ? `<strong>${escapeHtml(now.song || now.title)}</strong>${now.artist ? `<span class="muted small">${escapeHtml(now.artist)}</span>` : ""}` : `<span class="muted small">${mine && now.state ? NOW_TEXT[now.state] : "Titel wird gelesen …"}</span>`}</span>
      ${good ? `<button type="button" class="btn btn-small" data-ra-song${isSaved() || songs.saving ? " disabled" : ""}>${isSaved() ? "✓ Gemerkt" : "🎵 Merken"}</button>` : ""}`;
  }

  // Passt der Treffer von Apple wirklich zum Titel?
  const plain = t => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\(.*?\)|\[.*?\]|\b(feat|ft)\b.*$/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  function sameSong(r, artist, song) {
    const a = plain(r.creator), t = plain(r.title), a2 = plain(artist), t2 = plain(song);
    if (!t || !t2 || !(t.startsWith(t2) || t2.startsWith(t))) return false;
    return a2.split(" ").filter(w => w.length > 2).some(w => a.split(" ").includes(w)) || (a2 !== "" && a === a2);
  }

  async function saveSong() {
    if (songs.saving || !pl.station) return;
    songs.saving = true; paintNow(); paintBar();
    try {
      // Der angezeigte Titel gilt; ist er zu alt (Leiste in anderen Bereichen), erst frisch lesen
      if (now.id !== pl.station.id || now.state !== "ok" || Date.now() - now.at > 40000) await fetchNow();
      if (!pl.station || now.id !== pl.station.id || now.state !== "ok") { toast(NOW_TEXT[now.state] || NOW_TEXT.error, true); return; }
      const artist = now.artist, title = now.song || now.title, station = pl.station.name;
      if (!songs.list) await loadSongs();
      if (songs.list.some(x => x.title === title && x.artist === artist)) { toast(`„${title}“ hast du schon gemerkt.`); return; }
      let url = "", image = "";
      if (artist) {
        const { data } = await sb.functions.invoke("media", { body: { action: "search", type: "song", q: `${artist} ${title}` } }).catch(() => ({}));
        const r = ((data && data.results) || []).find(x => sameSong(x, artist, title));
        if (r) { url = https(r.url); image = https(r.image_url); }
      }
      const { data, error } = await sb.from("radio_songs").insert({ title, artist, station, url, image }).select().single();
      if (error) throw error;
      songs.list.unshift(data);
      toast(`🎵 Gemerkt: ${title}${artist ? " – " + artist : ""}`);
      if (ra.tab === "songs") render();
    } catch (err) { console.error(err); toast(songHint(err), true); }
    finally { songs.saving = false; paintNow(); paintBar(); }
  }

  function songRows() {
    if (!songs.list) return `<p class="muted cal-empty">Titel werden geladen …</p>`;
    if (!songs.list.length) return `<p class="muted cal-empty">Noch nichts gemerkt. Läuft ein Lied, das dir gefällt, tippe auf 🎵 in der Radio-Leiste.</p>`;
    return `<ul class="ra-list">${songs.list.map(x => `<li class="ra-row" data-ra-songid="${x.id}"><a class="ra-play ra-songlink" href="${escapeHtml(https(x.url) || `https://music.apple.com/de/search?term=${encodeURIComponent(`${x.artist} ${x.title}`.trim())}`)}" target="_blank" rel="noopener">
        <span class="ra-logo" aria-hidden="true">🎵${https(x.image) ? `<img src="${escapeHtml(x.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}</span>
        <span class="ra-text"><span class="ra-name">${escapeHtml(x.title)}</span><span class="muted small ra-info">${escapeHtml([x.artist, x.station, new Date(x.created_at).toLocaleDateString("de-DE", { day: "numeric", month: "short" })].filter(Boolean).join(" · "))}</span></span></a>
      <button type="button" class="ra-star" data-ra-songdel aria-label="${escapeHtml(x.title)} entfernen">✕</button></li>`).join("")}</ul>
      <p class="muted small ra-foot">Antippen öffnet Apple Music.</p>`;
  }
  async function deleteSong(id) {
    const x = songs.list.find(y => y.id === id);
    if (!x || !confirm(`„${x.title}“ von der Liste entfernen?`)) return;
    const { error } = await sb.from("radio_songs").delete().eq("id", id);
    if (error) { toast(songHint(error), true); return; }
    songs.list = songs.list.filter(y => y.id !== id);
    render(); paintNow();
  }

  // ---------- Player ----------
  function setStatus(s) {
    pl.status = s;
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = s === "stopped" ? "none" : pl.want ? "playing" : "paused";
    paintBar();
    paintSleep();
    paintRows();
    paintTile();
    vuRun();
    watchNow();
  }

  // ---------- LED-Anzeige ----------
  // Bewusst nur eine Animation im Takt von ca. 120 Schlägen, keine Messung: Für echte Pegel müsste der
  // Ton durch Web Audio laufen. Das sperren viele Sender, und am iPhone kann die Hintergrundwiedergabe abreißen.
  const VU_LEDS = 20;
  const vu = { frame: 0, last: 0, level: [0, 0], peak: [0, 0], hold: [0, 0], shown: [-1, -1], shownPeak: [-1, -1], leds: null };
  const vuCalm = window.matchMedia("(prefers-reduced-motion: reduce)");

  function vuBuild() {
    const box = $("#ra-vu");
    box.innerHTML = ["L", "R"].map(c => `<div class="vu-row"><span class="vu-ch">${c}</span>${Array.from({ length: VU_LEDS }, (_, i) =>
      `<i class="vu-led ${i >= VU_LEDS - 3 ? "red" : i >= VU_LEDS - 7 ? "yellow" : "green"}"></i>`).join("")}</div>`).join("");
    vu.leds = [...box.querySelectorAll(".vu-row")].map(x => [...x.querySelectorAll(".vu-led")]);
  }

  function vuPaint(c) {
    const n = Math.round(vu.level[c] * VU_LEDS), p = Math.round(vu.peak[c] * VU_LEDS) - 1;
    if (n === vu.shown[c] && p === vu.shownPeak[c]) return;
    vu.shown[c] = n; vu.shownPeak[c] = p;
    vu.leds[c].forEach((el, i) => el.classList.toggle("on", i < n || i === p));
  }

  function vuStep(now) {
    vu.frame = 0;
    if (!ra.active || document.hidden) return;
    const playing = pl.status === "playing" && pl.want;
    if (now - vu.last >= 45) {
      const dt = Math.min(0.2, (now - vu.last) / 1000);
      vu.last = now;
      const beat = (now / 500) % 1, bar = Math.floor(now / 500) % 4;
      const base = 0.44 + 0.07 * Math.sin(now / 2700) + (bar === 0 ? 0.5 : 0.36) * Math.exp(-beat * 4) + 0.12 * Math.exp(-((beat + 0.5) % 1) * 7);
      for (const c of [0, 1]) {
        const target = !playing ? 0 : vuCalm.matches ? 0.5 : Math.max(0, Math.min(1, base + (Math.random() - 0.5) * 0.2));
        // schnell hoch, langsam runter – wie bei einem echten Pegelmesser
        vu.level[c] = target > vu.level[c] ? vu.level[c] + (target - vu.level[c]) * 0.7 : Math.max(target, vu.level[c] - 1.6 * dt);
        if (vu.level[c] >= vu.peak[c]) { vu.peak[c] = vu.level[c]; vu.hold[c] = now + 600; }
        else if (now > vu.hold[c]) vu.peak[c] = Math.max(vu.level[c], vu.peak[c] - 0.7 * dt);
        vuPaint(c);
      }
    }
    if (playing ? !vuCalm.matches || vu.level[0] < 0.49 : vu.peak[0] > 0 || vu.peak[1] > 0) vu.frame = requestAnimationFrame(vuStep);
  }

  // Läuft nur, solange der Radio-Bereich zu sehen ist (spart Akku)
  function vuRun() {
    if (!ra.active) return;
    $("#ra-vu").hidden = !pl.station;
    if (!pl.station) { vu.level = [0, 0]; vu.peak = [0, 0]; if (vu.leds) { vuPaint(0); vuPaint(1); } return; }
    if (!vu.leds) vuBuild();
    if (!vu.frame) vu.frame = requestAnimationFrame(vuStep);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) vuRun(); });

  function clearTimers() { clearTimeout(pl.timer); clearTimeout(pl.stall); pl.timer = pl.stall = null; }

  // Verbindung (neu) aufbauen – bei Live-Radio immer frisch, damit nichts Altes nachläuft
  function connect() {
    clearTimers();
    const run = ++pl.run;
    setStatus("loading");
    audio.src = pl.station.url;
    watchStall();
    const p = audio.play();
    if (p) p.catch(err => {
      if (run !== pl.run || !pl.want) return;
      if (err.name === "NotAllowedError") { pl.want = false; clearTimers(); setStatus("paused"); toast("Bitte einmal auf ▶ tippen."); return; }
      if (err.name !== "AbortError") reconnect();
    });
  }

  function watchStall() {
    clearTimeout(pl.stall);
    pl.stall = setTimeout(() => { if (pl.want && pl.status !== "playing") reconnect(); }, 15000);
  }

  function reconnect() {
    if (!pl.want || pl.timer) return;
    clearTimeout(pl.stall);
    if (pl.tries >= RETRY.length) {
      pl.want = false;
      clearTimers();
      pl.run++;
      audio.removeAttribute("src"); audio.load();
      setStatus("paused");
      toast(`„${pl.station.name}“ ist gerade nicht erreichbar.`, true);
      return;
    }
    setStatus("loading");
    pl.timer = setTimeout(() => { pl.timer = null; if (pl.want) connect(); }, RETRY[pl.tries++] * 1000);
  }

  function play(station) {
    if (station) pl.station = station;
    if (!pl.station) return;
    if (PP.videos) PP.videos.pause();
    pl.want = true;
    pl.tries = 0;
    storageSet(lastKey(), JSON.stringify(pl.station));
    bindMedia();
    connect();
    // Das Verzeichnis zählt Aufrufe für seine Beliebtheitsliste
    if (station) fetch(`${SERVERS[0]}/json/url/${encodeURIComponent(station.id)}`).catch(() => { /* egal */ });
  }

  // ---------- Sleeptimer ----------
  function setSleep(min) {
    clearTimeout(pl.sleepTimer);
    pl.sleepAt = min ? Date.now() + min * 60000 : 0;
    checkSleep();
    paintBar();
    paintSleep();
  }
  // Im Hintergrund bremst das iPhone Zeitgeber: deshalb zusätzlich bei jedem Lebenszeichen des Players prüfen
  function checkSleep() {
    if (!pl.sleepAt) return;
    const left = pl.sleepAt - Date.now();
    if (left <= 0) {
      pl.sleepAt = 0;
      clearTimeout(pl.sleepTimer);
      if (pl.want) pause(); else { paintBar(); paintSleep(); }
      return;
    }
    clearTimeout(pl.sleepTimer);
    pl.sleepTimer = setTimeout(() => { checkSleep(); if (pl.sleepAt) { paintBar(); paintSleep(); } }, Math.min(left, 20000));
  }
  let lastTick = 0;
  audio.addEventListener("timeupdate", () => { if (pl.sleepAt && (Date.now() >= pl.sleepAt || Date.now() - lastTick > 20000)) { lastTick = Date.now(); checkSleep(); } });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkSleep(); });
  const sleepLeft = () => (pl.sleepAt ? Math.max(1, Math.ceil((pl.sleepAt - Date.now()) / 60000)) : 0);

  function paintSleep() {
    if (!ra.active) return;
    const box = $("#ra-sleep");
    if (!pl.station) { box.innerHTML = ""; return; }
    box.innerHTML = `<div class="ra-sleep"><span class="small">🌙 Ausschalten ${pl.sleepAt ? `in <strong>${sleepLeft()} Min.</strong>` : "nach"}</span>
      ${pl.sleepAt ? `<button type="button" class="chip" data-ra-sleep="0">Timer aus</button>` : SLEEP.map(m => `<button type="button" class="chip" data-ra-sleep="${m}">${m} Min.</button>`).join("")}</div>`;
  }

  function pause() {
    pl.want = false;
    clearTimers();
    clearTimeout(pl.sleepTimer); pl.sleepAt = 0;
    audio.pause();
    setStatus("paused");
  }

  function stop() {
    pl.want = false;
    pl.run++;
    clearTimers();
    clearTimeout(pl.sleepTimer); pl.sleepAt = 0;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    pl.station = null;
    if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
    setStatus("stopped");
  }

  const toggle = () => (pl.want ? pause() : play());

  // Nächster/voriger Favorit (Sperrbildschirm, Kopfhörer, Lenkrad)
  function skip(dir) {
    const list = favs();
    if (!list.length) return;
    const i = list.findIndex(s => pl.station && s.id === pl.station.id);
    play(list[i < 0 ? 0 : (i + dir + list.length) % list.length]);
  }

  audio.addEventListener("playing", () => { if (!pl.want) return; clearTimers(); pl.tries = 0; setStatus("playing"); });
  audio.addEventListener("waiting", () => { if (pl.want && !pl.timer) { setStatus("loading"); watchStall(); } });
  audio.addEventListener("error", () => { if (pl.want && audio.getAttribute("src")) reconnect(); });
  audio.addEventListener("ended", () => reconnect());
  // Von außen angehalten (Anruf, Kopfhörer abgezogen, andere App spielt)
  audio.addEventListener("pause", () => {
    if (pl.want && pl.status === "playing" && !audio.ended && !audio.error) { pl.want = false; clearTimers(); setStatus("paused"); }
  });
  window.addEventListener("online", () => { if (pl.want && pl.status !== "playing") { pl.tries = 0; connect(); } });

  function mediaInfo() {
    if (!("mediaSession" in navigator) || !window.MediaMetadata) return;
    const s = pl.station;
    if (!s) { navigator.mediaSession.metadata = null; return; }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.name, artist: "Internetradio", album: "Pichis Planner",
      artwork: [...(s.icon ? [{ src: s.icon }] : []), { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }]
    });
  }
  // Die Musikvideos nutzen dieselben Tasten und geben sie danach zurück
  function bindMedia() {
    if (!("mediaSession" in navigator)) return;
    mediaInfo();
    const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* kennt der Browser nicht */ } };
    on("play", () => play());
    on("pause", pause);
    on("stop", stop);
    on("nexttrack", () => skip(1));
    on("previoustrack", () => skip(-1));
  }
  bindMedia();
  PP.radio = { bindMedia, pause: () => { if (pl.want) pause(); } };

  // ---------- Darstellung ----------
  const icon = s => `<span class="ra-logo" aria-hidden="true">📻${s.icon ? `<img src="${escapeHtml(s.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}</span>`;
  const statusText = () => ({ loading: "Verbinde …", playing: "Läuft live", paused: "Angehalten" }[pl.status] || "");
  const byId = id => [...ra.list, ...favs(), ...(pl.station ? [pl.station] : [])].find(s => s.id === id);

  function render() {
    if (!ra.active) return;
    paintSleep();
    if (ra.tab === "favs" && !ra.query) ra.list = favs();
    $("#ra-tabs").innerHTML = TABS.map(([k, l]) => `<button type="button" class="chip${!ra.query && ra.tab === k ? " active" : ""}" data-ra-tab="${k}">${l}</button>`).join("");
    const box = $("#ra-body");
    if (ra.tab === "songs" && !ra.query && !ra.error) { box.innerHTML = songRows(); return; }
    if (ra.loading) { box.innerHTML = `<p class="muted cal-empty">Sender werden geladen …</p>`; return; }
    if (ra.error) { box.innerHTML = `<div class="cal-empty"><p class="muted">${escapeHtml(ra.error)}</p><button type="button" class="btn btn-small" data-ra-retry>Nochmal versuchen</button></div>`; return; }
    if (!ra.list.length) {
      box.innerHTML = `<p class="muted cal-empty">${ra.query ? `Kein Sender zu „${escapeHtml(ra.query)}“ gefunden.` : ra.tab === "favs" ? "Noch keine Favoriten. Suche einen Sender und tippe auf ☆." : "Keine Sender gefunden."}</p>`;
      return;
    }
    box.innerHTML = `<ul class="ra-list">${ra.list.map(s => `<li class="ra-row" data-ra-id="${escapeHtml(s.id)}">
        <button type="button" class="ra-play" data-ra-play>${icon(s)}
          <span class="ra-text"><span class="ra-name">${escapeHtml(s.name)}</span><span class="muted small ra-info" data-info="${escapeHtml(s.info || "")}"></span></span></button>
        <button type="button" class="ra-star" data-ra-fav aria-pressed="${isFav(s.id)}" aria-label="${escapeHtml(s.name)} als Favorit">${isFav(s.id) ? "★" : "☆"}</button>
      </li>`).join("")}</ul>
      <p class="muted small ra-foot">Sender: <a href="https://www.radio-browser.info" target="_blank" rel="noopener">radio-browser.info</a>${state.profile && !("radio_favs" in state.profile) ? " · Favoriten gelten nur auf diesem Gerät" : ""}</p>`;
    paintRows();
  }

  function paintRows() {
    if (!ra.active) return;
    document.querySelectorAll("#ra-body .ra-row").forEach(el => {
      const on = !!pl.station && el.dataset.raId === pl.station.id;
      el.classList.toggle("on", on);
      const info = el.querySelector(".ra-info");
      info.textContent = on ? statusText() : info.dataset.info;
    });
  }

  function paintBar() {
    const bar = $("#radio-bar"), s = pl.station;
    bar.hidden = !s;
    document.body.classList.toggle("has-radio", !!s);
    if (!s) return;
    if (bar.dataset.id !== s.id) { bar.dataset.id = s.id; $("#rb-logo").innerHTML = icon(s); $("#rb-name").textContent = s.name; }
    $("#rb-status").textContent = statusText() + (pl.sleepAt ? ` · 🌙 noch ${sleepLeft()} Min.` : "");
    const b = $("#rb-toggle");
    b.textContent = pl.want ? "⏸\uFE0E" : "▶\uFE0E";
    b.setAttribute("aria-label", pl.want ? "Radio anhalten" : "Radio abspielen");
    b.classList.toggle("loading", pl.status === "loading");
    $("#rb-song").hidden = pl.status !== "playing";
    $("#rb-song").disabled = songs.saving;
  }

  function paintTile() {
    const el = $("#tile-ra-status");
    if (!el) return;
    const last = pl.station || readJson(lastKey(), null);
    el.textContent = pl.want && pl.station ? `▶\uFE0E ${pl.station.name}` : last ? last.name : "Sender hören";
  }

  // Kaputte Logos ausblenden (error steigt nicht auf, daher in der Capture-Phase)
  document.addEventListener("error", e => {
    if (e.target.tagName === "IMG" && e.target.closest(".ra-logo")) e.target.remove();
  }, true);

  $("#view-radio").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.raTab) { ra.tab = b.dataset.raTab; ra.query = ""; $("#ra-search").q.value = ""; loadTab(); return; }
    if (b.dataset.raSleep) { const m = +b.dataset.raSleep; setSleep(m); toast(m ? `Das Radio geht in ${m} Minuten aus.` : "Timer ausgeschaltet."); return; }
    if ("raSong" in b.dataset) { saveSong(); return; }
    if ("raSongdel" in b.dataset) { deleteSong(b.closest("[data-ra-songid]").dataset.raSongid); return; }
    if ("raRetry" in b.dataset) { loadTab(); return; }
    const row = b.closest(".ra-row"), s = row && byId(row.dataset.raId);
    if (!s) return;
    if ("raFav" in b.dataset) toggleFav(s);
    else if (pl.station && pl.station.id === s.id) toggle();
    else play(s);
  });

  let typing;
  function search() {
    clearTimeout(typing);
    const q = $("#ra-search").q.value.trim();
    if (q === ra.query) return;
    ra.query = q.length >= 2 ? q : "";
    loadTab();
  }
  $("#ra-search").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(search, 450); });
  $("#ra-search").addEventListener("submit", e => { e.preventDefault(); search(); $("#ra-search").q.blur(); });

  $("#rb-toggle").addEventListener("click", toggle);
  $("#rb-stop").addEventListener("click", stop);
  $("#rb-song").addEventListener("click", saveSong);

  PP.modules.radio = {
    enter() {
      ra.active = true;
      if (!ra.tab) ra.tab = favs().length ? "favs" : "top";
      loadTab();
      vuRun();
      watchNow();
      if (!songs.list) loadSongs().then(paintNow).catch(() => { /* Meldung kommt beim Merken */ });
    },
    leave() { ra.active = false; clearTimeout(now.timer); },   // Wiedergabe läuft bewusst weiter
    refreshTile() { paintTile(); },
    reset() { stop(); songs.list = null; ra.tab = null; ra.query = ""; ra.list = []; $("#ra-search").reset(); }
  };
})();
