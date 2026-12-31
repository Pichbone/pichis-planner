// =========================================================
// Pichis Planner – Musikvideos
// Spielt zufällig Videos aus dem freigegebenen HiDrive-Ordner. Die Funktion „videos“
// liefert Liste und Lesezugang, die Videos kommen direkt von HiDrive.
// Kein Video wiederholt sich, bevor alle einmal liefen.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, storageGet, storageSet, translateError } = PP;

  const FILE = "https://api.hidrive.strato.com/2.1/file";
  const vi = { active: false, list: [], token: "", until: 0, history: [], pos: -1, errors: 0, retried: false, direct: true, worked: false, run: 0, skip: null };
  const video = $("#vi-player");
  const playedKey = () => `pp_videos_played_${state.session ? state.session.user.id : ""}`;
  const title = v => v.name.replace(/\.[^.]+$/, "").replace(/_+/g, " ").trim();
  const current = () => vi.list.find(v => v.id === vi.history[vi.pos]);

  function played() { try { const p = JSON.parse(storageGet(playedKey()) || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } }

  // Liste und Zugang holen (Zugang gilt 4 Stunden, 30 Minuten vorher erneuern)
  async function load(force) {
    if (!force && vi.list.length && Date.now() < vi.until) return;
    const { data, error } = await sb.functions.invoke("videos", { body: { action: "list" } });
    if (error) {
      let msg = "";
      try { msg = (await error.context.json()).error || ""; } catch { /* egal */ }
      if (!msg && error.context && error.context.status === 404) msg = "Bitte zuerst die Funktion „videos“ in Supabase anlegen.";
      throw new Error(msg || translateError(error));
    }
    vi.list = data.videos || [];
    vi.token = data.token;
    vi.until = Date.now() + Math.max(60, data.expires_in - 1800) * 1000;
    if (!vi.list.length) throw new Error("Im Ordner „Musikvideos“ liegen keine MP4-Videos.");
  }

  // Weg 1: Datei mit Lesezugang in der Adresse. Weg 2: von HiDrive erzeugte Direktadresse.
  const fileAddress = v => `${FILE}?${new URLSearchParams({ pid: v.id, access_token: vi.token })}`;
  const ask = (action, v) => sb.functions.invoke("videos", { body: { action, id: v.id, token: vi.token } });
  async function address(v) {
    if (vi.direct) return fileAddress(v);
    const { data, error } = await ask("url", v);
    return !error && data && data.url ? data.url : fileAddress(v);
  }

  // Zeigt, was HiDrive wirklich antwortet (ohne Zugangsdaten)
  async function diagnose(v, run) {
    const e = video.error, lines = [`Player: Code ${e ? e.code : "-"} ${e && e.message ? e.message.slice(0, 120) : ""}`];
    const ctl = new AbortController();
    try { const r = await fetch(fileAddress(v), { signal: ctl.signal }); lines.push(`Browser: ${r.status} · ${r.headers.get("content-type") || "-"}`); }
    catch (err) { lines.push(`Browser: ${err.name}`); }
    ctl.abort();
    const { data, error } = await ask("check", v).catch(error => ({ error }));
    lines.push(...(!error && data && data.lines ? data.lines : ["HiDrive-Prüfung fehlt: bitte den neuen Code der Funktion „videos“ einsetzen."]));
    if (run !== vi.run || !vi.active) return;
    $("#vi-detail").textContent = lines.join("\n");
    $("#vi-detail").hidden = false;
  }

  function pickRandom() {
    const done = new Set(played()), last = vi.history[vi.history.length - 1];
    let rest = vi.list.filter(v => !done.has(v.id));
    if (!rest.length) {
      storageSet(playedKey(), "[]");
      rest = vi.list.filter(v => v.id !== last);        // nicht zweimal direkt hintereinander
      if (!rest.length) rest = vi.list;
    }
    return rest[Math.floor(Math.random() * rest.length)];
  }

  function message(text, retry) {
    $("#vi-msg").hidden = !text;
    $("#vi-msg-text").textContent = text || "";
    $("#vi-retry").hidden = !retry;
    $("#vi-detail").hidden = true;
  }

  function paint() {
    const v = current();
    $("#vi-title").textContent = v ? title(v) : "";
    const count = vi.list.length, done = new Set(played());
    $("#vi-count").textContent = count ? `${vi.list.filter(x => done.has(x.id)).length} von ${count} gespielt` : "";
    $("#vi-prev").disabled = vi.pos < 1;
    $("#vi-next").disabled = !count;
    paintTile();
  }
  function paintTile() { $("#tile-vi-status").textContent = vi.list.length ? `${vi.list.length} Videos` : "Zufällig abspielen"; }

  // dir: 1 = weiter, -1 = zurück, 0 = dasselbe noch einmal
  async function go(dir) {
    const run = ++vi.run;
    clearTimeout(vi.skip);
    if (dir) vi.retried = false;
    const at = dir ? 0 : Math.floor(video.currentTime || 0);   // nach einem Abriss dort weiter
    video.pause();
    PP.radio.pause();
    try {
      if (!vi.list.length || Date.now() >= vi.until) message("Videos werden geladen …");
      await load();
    } catch (err) {
      if (run === vi.run && vi.active) message(err.message, true);
      return;
    }
    if (run !== vi.run || !vi.active) return;
    message("");
    if (dir < 0 && vi.pos > 0) vi.pos--;
    else if (dir > 0) {
      if (vi.pos === vi.history.length - 1) vi.history.push(pickRandom().id);
      vi.pos++;
    }
    const v = current();
    if (!v) {                                             // inzwischen aus dem Ordner gelöscht
      vi.history.splice(vi.pos, 1);
      vi.pos = vi.history.length - 1;
      go(1);
      return;
    }
    storageSet(playedKey(), JSON.stringify([...new Set([...played(), v.id])]));
    paint();
    const src = await address(v);
    if (run !== vi.run || !vi.active) return;
    video.src = src + (at > 1 ? `#t=${at}` : "");
    mediaInfo(v);
    const p = video.play();
    if (p) p.catch(err => { if (run === vi.run && err.name === "NotAllowedError") message("Tippe im Video auf ▶, um zu starten."); });
  }

  // Erst mit frischem Zugang auf dem anderen Weg versuchen, dann zum nächsten Video
  async function failed() {
    if (!vi.active || !video.getAttribute("src")) return;
    if (!navigator.onLine) { message("Keine Verbindung. Bitte Internet prüfen.", true); return; }
    if (!vi.retried) { vi.retried = true; vi.until = 0; vi.direct = !vi.direct; go(0); return; }
    const v = current();
    if (++vi.errors >= 3 || !vi.worked) {                  // lief noch gar keins, liegt es nicht am Video
      vi.errors = 0;
      message("Die Videos lassen sich nicht abspielen. Bitte schick Claude die Angaben hier drunter.", true);
      if (v) diagnose(v, vi.run);
      return;
    }
    message(`„${v ? title(v) : "Video"}“ lässt sich nicht abspielen. Weiter mit dem nächsten …`);
    vi.skip = setTimeout(() => go(1), 2000);
  }

  function stop() {
    vi.run++;
    clearTimeout(vi.skip);
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  // ---------- Sperrbildschirm und Kopfhörer ----------
  function mediaInfo(v) {
    if (!("mediaSession" in navigator) || !window.MediaMetadata) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: title(v), artist: "Musikvideos", album: "Pichis Planner", artwork: [{ src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }] });
    const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* kennt der Browser nicht */ } };
    on("play", () => video.play());
    on("pause", () => video.pause());
    on("stop", () => video.pause());
    on("nexttrack", () => go(1));
    on("previoustrack", () => go(-1));
  }

  video.addEventListener("playing", () => { vi.errors = 0; vi.worked = true; message(""); PP.radio.pause(); });
  video.addEventListener("ended", () => { if (vi.active) go(1); });
  video.addEventListener("error", failed);
  $("#vi-next").addEventListener("click", () => go(1));
  $("#vi-prev").addEventListener("click", () => go(-1));
  $("#vi-retry").addEventListener("click", () => { vi.retried = false; vi.until = 0; go(vi.pos < 0 ? 1 : 0); });
  // Das iPhone erlaubt Ton nur nach einem Tipp: den Player schon beim Antippen der Kachel freischalten
  document.querySelector(".tile-videos").addEventListener("click", () => { if (!document.body.classList.contains("tiles-editing")) video.load(); });

  PP.videos = { pause: () => { if (!video.paused) video.pause(); } };
  PP.modules.videos = {
    enter() {
      if (vi.active) return;                              // nur neu angemeldet, Video läuft weiter
      vi.active = true; vi.errors = 0; paint(); go(1);
    },
    leave() { vi.active = false; stop(); PP.radio.bindMedia(); },
    refreshTile() { paintTile(); },
    reset() { vi.active = false; stop(); Object.assign(vi, { list: [], token: "", until: 0, history: [], pos: -1 }); }
  };
})();
