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
  const vi = { active: false, list: [], token: "", until: 0, history: [], pos: -1, errors: 0, retried: false, direct: true, log: [], run: 0, skip: null };
  const video = $("#vi-player");
  const playedKey = () => `pp_videos_played_${state.session ? state.session.user.id : ""}`;
  const title = v => v.name.replace(/\.[^.]+$/, "").replace(/_+/g, " ").trim();
  const current = () => vi.list.find(v => v.id === vi.history[vi.pos]);

  function played() { try { const p = JSON.parse(storageGet(playedKey()) || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } }

  // Auf diesem Gerät nicht abspielbar (falsches Format)
  const badKey = () => `pp_videos_bad_${state.session ? state.session.user.id : ""}`;
  function bad() { try { const p = JSON.parse(storageGet(badKey()) || "[]"); return Array.isArray(p) ? p : []; } catch { return []; } }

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

  function pickRandom() {
    const skip = new Set(bad()), done = new Set(played()), last = vi.history[vi.history.length - 1];
    const all = vi.list.filter(v => !skip.has(v.id));
    let rest = all.filter(v => !done.has(v.id));
    if (!rest.length) {
      storageSet(playedKey(), "[]");
      rest = all.filter(v => v.id !== last);        // nicht zweimal direkt hintereinander
      if (!rest.length) rest = all;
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
      if (vi.pos === vi.history.length - 1) {
        const next = pickRandom();
        if (!next) {
          message("Keines der Videos hat ein Format, das dieses Gerät abspielen kann.", true);
          $("#vi-detail").textContent = vi.log.slice(-10).join("\n");
          $("#vi-detail").hidden = !vi.log.length;
          return;
        }
        vi.history.push(next.id);
      }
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

  // ---------- Welches Format steckt wirklich in der MP4-Datei? ----------
  const FORMATS = { avc1: "H.264", avc3: "H.264", hvc1: "HEVC (H.265)", hev1: "HEVC (H.265)", av01: "AV1", vp09: "VP9", vp08: "VP8", mp4v: "MPEG-4", mp4a: "AAC", "ac-3": "Dolby AC-3", "ec-3": "Dolby E-AC-3", Opus: "Opus", "fLaC": "FLAC" };
  const TESTS = { hvc1: "hvc1.1.6.L120.90", hev1: "hev1.1.6.L120.90", av01: "av01.0.08M.08", vp09: "vp09.00.40.08", vp08: "vp08.00.40.08" };

  async function bytes(v, from, len) {
    const ctl = new AbortController();
    const res = await fetch(fileAddress(v), { headers: { Range: `bytes=${from}-${from + len - 1}` }, signal: ctl.signal });
    if (res.status !== 206) { ctl.abort(); throw new Error(`Range ${res.status}`); }
    return new Uint8Array(await res.arrayBuffer());
  }
  const u16 = (b, i) => b[i] * 256 + b[i + 1];
  const u32 = (b, i) => u16(b, i) * 65536 + u16(b, i + 2);
  const four = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

  // Liest nur das Inhaltsverzeichnis (moov) der Datei: { text, playable: true | false | null }
  async function inspect(v) {
    let pos = 0, b = null;
    for (let n = 0; n < 12 && !b; n++) {
      const h = await bytes(v, pos, 16);
      let size = u32(h, 0);
      if (size === 1) size = u32(h, 8) * 4294967296 + u32(h, 12);
      if (four(h, 4) === "moov") b = await bytes(v, pos, Math.min(size, 6e6));
      else if (size < 8) break;
      pos += size;
    }
    if (!b) return { text: "Inhaltsverzeichnis nicht gefunden", playable: null };
    const parts = [];
    let playable = null;
    for (let i = 0; i < b.length - 48; i++) {
      if (b[i] !== 115 || four(b, i) !== "stsd") continue;              // 115 = „s“
      const at = i + 16, type = four(b, at);
      if (!FORMATS[type]) continue;                                    // z. B. Untertitel oder Kapitel
      let text = FORMATS[type];
      if (/^(avc|hvc|hev|av0|vp0|mp4v)/.test(type)) {
        text += ` ${u16(b, at + 28)}×${u16(b, at + 30)}`;
        playable = TESTS[type] ? !!video.canPlayType(`video/mp4; codecs="${TESTS[type]}"`) : null;
        if (/^avc/.test(type)) for (let k = at; k < at + 300 && k < b.length - 8; k++) {
          if (four(b, k) !== "avcC") continue;
          const profile = b[k + 5];
          text += ` Profil ${profile}`;
          playable = profile <= 100 ? null : false;                    // 110 = 10 Bit, 122 = 4:2:2, 244 = 4:4:4
          break;
        }
      }
      parts.push(text);
    }
    return { text: parts.join(" + ") || "Format unbekannt", playable };
  }

  // Unpassendes Format: Datei auf diesem Gerät überspringen.
  // Sonst einmal mit frischem Zugang auf dem anderen Weg versuchen, dann zum nächsten Video.
  async function failed() {
    if (!vi.active || !video.getAttribute("src")) return;
    if (!navigator.onLine) { message("Keine Verbindung. Bitte Internet prüfen.", true); return; }
    const run = vi.run, v = current(), code = video.error ? video.error.code : "-";
    if (!v) return;
    const info = await inspect(v).catch(err => ({ text: `nicht lesbar (${err.message})`, playable: null }));
    if (run !== vi.run || !vi.active) return;
    if (info.playable !== false && !vi.retried) { vi.retried = true; vi.until = 0; vi.direct = !vi.direct; go(0); return; }
    vi.log.push(`${title(v).slice(0, 60)}: ${info.text} · Code ${code}`);
    if (info.playable === false) storageSet(badKey(), JSON.stringify([...new Set([...bad(), v.id])]));
    else vi.errors++;
    if (vi.errors >= 3 || vi.log.length >= 25) {
      vi.errors = 0;
      message("Diese Videos kann das Gerät nicht abspielen:", true);
      $("#vi-detail").textContent = vi.log.slice(-10).join("\n");
      $("#vi-detail").hidden = false;
      vi.log = [];
      return;
    }
    message(`„${title(v)}“ (${info.text}) kann dieses Gerät nicht abspielen. Weiter mit dem nächsten …`);
    vi.skip = setTimeout(() => go(1), 1200);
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

  video.addEventListener("playing", () => {
    if (!video.videoWidth) { video.pause(); failed(); return; }        // nur Ton, das Bildformat kennt der Browser nicht
    vi.errors = 0; vi.log = []; message(""); PP.radio.pause();
  });
  video.addEventListener("ended", () => { if (vi.active) go(1); });
  video.addEventListener("error", failed);
  $("#vi-next").addEventListener("click", () => go(1));
  $("#vi-prev").addEventListener("click", () => go(-1));
  $("#vi-retry").addEventListener("click", () => { storageSet(badKey(), "[]"); vi.log = []; vi.retried = false; vi.until = 0; go(vi.pos < 0 ? 1 : 0); });
  // Das iPhone erlaubt Ton nur nach einem Tipp: den Player schon beim Antippen der Kachel freischalten
  document.querySelector(".tile-videos").addEventListener("click", () => { if (!document.body.classList.contains("tiles-editing")) video.load(); });

  PP.videos = { pause: () => { if (!video.paused) video.pause(); } };
  PP.modules.videos = {
    enter() {
      if (vi.active) return;                              // nur neu angemeldet, Video läuft weiter
      vi.active = true; vi.errors = 0; vi.log = []; paint(); go(1);
    },
    leave() { vi.active = false; stop(); PP.radio.bindMedia(); },
    refreshTile() { paintTile(); },
    reset() { vi.active = false; stop(); Object.assign(vi, { list: [], token: "", until: 0, history: [], pos: -1 }); }
  };
})();
