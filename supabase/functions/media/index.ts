// =====================================================================
// Pichis Planner – Server-Funktion "media"
// Sucht Infos zu Songs, Alben, Filmen, Serien und Büchern und liest
// Vorschau-Daten von Links. Ohne Registrierung nutzbar:
//   - Apple (iTunes Search API): Songs, Alben, Filme, Serien
//   - Google Books: Bücher
//   - optional TMDB für Filme/Serien, wenn das Secret TMDB_API_KEY gesetzt ist
//
// Aktionen (POST, JSON { action, ... }):
//   search   – { type, q }  → Trefferliste (Kino: mit deutschem Kinostart)
//   upcoming – {}  → Demnächst im Kino in Deutschland (braucht TMDB_API_KEY)
//   nowplaying – { url }    → gerade laufender Titel eines Radiosenders
//   preview  – { url }      → Titel, Bild, Datum usw. einer Webseite
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// deno-lint-ignore no-explicit-any
type Any = any;

type Result = {
  source: string;
  source_id: string;
  type: string;
  title: string;
  creator: string;
  release_date: string | null;
  genre: string;
  image_url: string;
  url: string;
  description: string;
};

async function currentUser(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

async function getJson(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers: { "User-Agent": "PichisPlanner/1.0", Accept: "application/json", ...headers } });
  if (!res.ok) {
    await res.body?.cancel();
    throw new UserError(`Die Datenquelle antwortet mit Fehler ${res.status}.`, 502);
  }
  return res.json();
}

function isoDay(s: unknown): string | null {
  if (!s) return null;
  const str = String(s);
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = str.match(/^(\d{4})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-01`;
  m = str.match(/^(\d{4})$/);
  if (m) return `${m[1]}-01-01`;
  const d = new Date(str);
  return isNaN(+d) ? null : d.toISOString().slice(0, 10);
}

function clip(s: unknown, n: number) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

// ---------------------------------------------------------------------
// Apple (iTunes Search API)
// ---------------------------------------------------------------------

async function searchApple(type: string, q: string): Promise<Result[]> {
  const params: Record<string, string> = {
    song: "media=music&entity=song",
    album: "media=music&entity=album",
    film: "media=movie&entity=movie",
    kino: "media=movie&entity=movie",
    serie: "media=tvShow&entity=tvSeason",
  };
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&country=DE&lang=de_de&limit=20&${params[type]}`;
  const data = await getJson(url);
  const art = (u: string) => (u || "").replace(/\/\d+x\d+bb\./, "/400x400bb.");

  return (data.results || []).map((r: Any): Result => {
    const isCollection = type === "album" || type === "serie";
    return {
      source: "apple",
      source_id: String(isCollection ? r.collectionId : r.trackId),
      type,
      title: clip(isCollection ? r.collectionName : r.trackName, 300),
      creator: clip(r.artistName, 300),
      release_date: isoDay(r.releaseDate),
      genre: clip(r.primaryGenreName, 80),
      image_url: art(r.artworkUrl100 || r.artworkUrl60 || ""),
      url: (isCollection ? r.collectionViewUrl : r.trackViewUrl) || "",
      description: clip(r.longDescription || r.shortDescription || (type === "song" ? r.collectionName : ""), 2000),
    };
  }).filter((r: Result) => r.title && r.source_id !== "undefined");
}

// ---------------------------------------------------------------------
// TMDB (optional)
// ---------------------------------------------------------------------

const tmdbGenreCache: Record<string, Map<number, string>> = {};

function tmdbAuth() {
  const key = (Deno.env.get("TMDB_API_KEY") || "").trim();
  if (!key) return null;
  return key.startsWith("eyJ")
    ? { headers: { Authorization: `Bearer ${key}` }, query: "" }
    : { headers: {}, query: `&api_key=${encodeURIComponent(key)}` };
}

async function tmdbGenres(kind: "movie" | "tv") {
  if (tmdbGenreCache[kind]) return tmdbGenreCache[kind];
  const auth = tmdbAuth()!;
  const data = await getJson(`https://api.themoviedb.org/3/genre/${kind}/list?language=de-DE${auth.query}`, auth.headers);
  tmdbGenreCache[kind] = new Map((data.genres || []).map((g: Any) => [g.id, g.name]));
  return tmdbGenreCache[kind];
}

// Deutscher Kinostart (Kino = Typ 3, begrenzt = Typ 2)
async function tmdbKinostart(id: number) {
  try {
    const auth = tmdbAuth()!;
    const data = await getJson(`https://api.themoviedb.org/3/movie/${id}/release_dates?x=1${auth.query}`, auth.headers);
    const de = (data.results || []).find((r: Any) => r.iso_3166_1 === "DE");
    const dates = (de?.release_dates || []).filter((d: Any) => d.type === 3 || d.type === 2)
      .map((d: Any) => isoDay(d.release_date)).filter(Boolean).sort();
    return dates[0] || null;
  } catch { return null; }
}

// Demnächst im Kino (Deutschland)
async function tmdbUpcoming(): Promise<Result[]> {
  const auth = tmdbAuth()!;
  const today = new Date().toISOString().slice(0, 10);
  const [p1, p2, genres] = await Promise.all([
    getJson(`https://api.themoviedb.org/3/movie/upcoming?language=de-DE&region=DE&page=1${auth.query}`, auth.headers),
    getJson(`https://api.themoviedb.org/3/movie/upcoming?language=de-DE&region=DE&page=2${auth.query}`, auth.headers),
    tmdbGenres("movie"),
  ]);
  const seen = new Set();
  return [...(p1.results || []), ...(p2.results || [])]
    .filter((r: Any) => !seen.has(r.id) && seen.add(r.id) && (r.release_date || "") >= today)
    .sort((a: Any, b: Any) => String(a.release_date).localeCompare(String(b.release_date)) || (b.popularity || 0) - (a.popularity || 0))
    .slice(0, 40)
    .map((r: Any): Result => ({
      source: "tmdb",
      source_id: `movie:${r.id}`,
      type: "kino",
      title: clip(r.title, 300),
      creator: clip(r.original_title !== r.title ? r.original_title : "", 300),
      release_date: isoDay(r.release_date),
      genre: clip((r.genre_ids || []).map((id: number) => genres.get(id)).filter(Boolean).slice(0, 2).join(", "), 80),
      image_url: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : "",
      url: `https://www.themoviedb.org/movie/${r.id}`,
      description: clip(r.overview, 2000),
    }));
}

async function searchTmdb(type: string, q: string): Promise<Result[]> {
  const auth = tmdbAuth()!;
  const kind = type === "film" || type === "kino" ? "movie" : "tv";
  const [data, genres] = await Promise.all([
    getJson(`https://api.themoviedb.org/3/search/${kind}?query=${encodeURIComponent(q)}&language=de-DE&region=DE&include_adult=false${auth.query}`, auth.headers),
    tmdbGenres(kind),
  ]);
  return (data.results || []).slice(0, 20).map((r: Any): Result => ({
    source: "tmdb",
    source_id: `${kind}:${r.id}`,
    type,
    title: clip(kind === "movie" ? r.title : r.name, 300),
    creator: clip(kind === "movie" ? (r.original_title !== r.title ? r.original_title : "") : (r.original_name !== r.name ? r.original_name : ""), 300),
    release_date: isoDay(kind === "movie" ? r.release_date : r.first_air_date),
    genre: clip((r.genre_ids || []).map((id: number) => genres.get(id)).filter(Boolean).slice(0, 2).join(", "), 80),
    image_url: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : "",
    url: `https://www.themoviedb.org/${kind}/${r.id}`,
    description: clip(r.overview, 2000),
  }));
}

// Kino: bei den ersten Treffern den deutschen Kinostart nachschlagen
async function searchKino(q: string): Promise<Result[]> {
  const results = await searchTmdb("kino", q);
  const top = results.slice(0, 8);
  const starts = await Promise.all(top.map((r) => tmdbKinostart(Number(r.source_id.split(":")[1]))));
  top.forEach((r, i) => { if (starts[i]) r.release_date = starts[i]; });
  return results;
}

// ---------------------------------------------------------------------
// Google Books
// ---------------------------------------------------------------------

async function searchBooks(q: string): Promise<Result[]> {
  const key = Deno.env.get("GOOGLE_BOOKS_KEY");
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=20&printType=books&country=DE${key ? "&key=" + encodeURIComponent(key) : ""}`;
  const data = await getJson(url);
  return (data.items || []).map((it: Any): Result => {
    const v = it.volumeInfo || {};
    const img = (v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail || "").replace(/^http:/, "https:");
    return {
      source: "google_books",
      source_id: String(it.id),
      type: "buch",
      title: clip(v.subtitle ? `${v.title}: ${v.subtitle}` : v.title, 300),
      creator: clip((v.authors || []).join(", "), 300),
      release_date: isoDay(v.publishedDate),
      genre: clip((v.categories || [])[0] || "", 80),
      image_url: img,
      url: v.infoLink || v.canonicalVolumeLink || "",
      description: clip(v.description, 2000),
    };
  }).filter((r: Result) => r.title);
}

// ---------------------------------------------------------------------
// Link-Vorschau
// ---------------------------------------------------------------------

function blockedHost(host: string) {
  const h = host.toLowerCase();
  return h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.includes(":");
}

function decodeEntities(s: string) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function metaContent(html: string, names: string[]) {
  for (const name of names) {
    const re1 = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${name}["'][^>]*content=["']([^"']*)["']`, "i");
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${name}["']`, "i");
    const m = html.match(re1) || html.match(re2);
    if (m && m[1].trim()) return decodeEntities(m[1].trim());
  }
  return "";
}

// ---------------------------------------------------------------------
// Radio: gerade laufender Titel (ICY-Metadaten im Datenstrom des Senders)
// ---------------------------------------------------------------------
async function nowPlaying(rawUrl: string) {
  const none = { supported: false, title: "", artist: "", song: "" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 9000);
  try {
    let res: Response | null = null, next = rawUrl.trim();
    // Weiterleitungen selbst verfolgen, damit jede Adresse geprüft wird
    for (let hop = 0; hop < 6; hop++) {
      let url: URL;
      try { url = new URL(next); } catch { throw new UserError("Das ist keine gültige Senderadresse."); }
      if (!/^https?:$/.test(url.protocol) || blockedHost(url.hostname)) throw new UserError("Diese Adresse kann nicht geladen werden.");
      res = await fetch(url, { redirect: "manual", signal: ctl.signal, headers: { "Icy-MetaData": "1", "User-Agent": "PichisPlanner/1.0", Accept: "*/*" } });
      const loc = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !loc) break;
      await res.body?.cancel();
      next = new URL(loc, url).toString();
      res = null;
    }
    if (!res) return none;
    const every = Number(res.headers.get("icy-metaint"));
    if (!res.ok || !res.body || !(every > 0 && every <= 262144)) { await res.body?.cancel(); return none; }

    // Nach je „every“ Bytes Ton folgt ein Längenbyte (× 16) und dann der Text
    const reader = res.body.getReader();
    let audio = every, need = -1, got = 0, blocks = 0;
    let meta = new Uint8Array(0);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        let i = 0;
        while (i < value.length) {
          if (audio > 0) { const n = Math.min(audio, value.length - i); audio -= n; i += n; continue; }
          if (need < 0) {
            need = value[i++] * 16; got = 0; meta = new Uint8Array(need);
            if (!need) { if (++blocks >= 6) return { ...none, supported: true }; need = -1; audio = every; }
            continue;
          }
          const n = Math.min(need - got, value.length - i);
          meta.set(value.subarray(i, i + n), got); got += n; i += n;
          if (got === need) return parseIcy(meta);
        }
      }
    } finally { reader.cancel().catch(() => {}); }
    return none;
  } catch (err) {
    if (err instanceof UserError) throw err;
    console.warn("Radiotitel:", (err as Error).message);
    throw new UserError("Der Sender antwortet gerade nicht.", 502);
  } finally { clearTimeout(timer); }
}

function parseIcy(bytes: Uint8Array) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { text = new TextDecoder("latin1").decode(bytes); }
  const title = clip(decodeEntities((text.match(/StreamTitle='([\s\S]*?)';/) || [])[1] || "").replace(/\0/g, ""), 300);
  const m = title.match(/^(.+?)\s+[-–]\s+(.+)$/);
  return { supported: true, title, artist: m ? m[1].trim() : "", song: m ? m[2].trim() : "" };
}

async function preview(rawUrl: string) {
  let url: URL;
  try { url = new URL(rawUrl.trim()); } catch { throw new UserError("Das ist keine gültige Adresse."); }
  if (!/^https?:$/.test(url.protocol) || blockedHost(url.hostname)) throw new UserError("Diese Adresse kann nicht geladen werden.");

  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PichisPlanner/1.0; +link-preview)",
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "de-DE,de;q=0.9,en;q=0.5",
    },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new UserError(`Die Seite antwortet mit Fehler ${res.status}.`, 502);
  }

  // Höchstens 600 KB lesen
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < 600_000) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  try { await reader.cancel(); } catch { /* fertig */ }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { bytes.set(c.subarray(0, Math.min(c.length, size - off)), off); off += c.length; if (off >= size) break; }
  const html = new TextDecoder().decode(bytes);
  const finalUrl = new URL(res.url || url.toString());

  const title = metaContent(html, ["og:title", "twitter:title"]) ||
    decodeEntities((html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || "").trim()) || finalUrl.hostname;
  const description = metaContent(html, ["og:description", "twitter:description", "description"]);
  let image = metaContent(html, ["og:image", "og:image:url", "twitter:image", "twitter:image:src"]);
  if (image) { try { image = new URL(image, finalUrl).toString(); } catch { image = ""; } }
  const site = metaContent(html, ["og:site_name", "application-name"]) || finalUrl.hostname.replace(/^www\./, "");
  const ogType = metaContent(html, ["og:type"]).toLowerCase();

  let date = metaContent(html, ["music:release_date", "og:release_date", "video:release_date", "book:release_date",
    "article:published_time", "datePublished", "date", "pubdate"]);
  if (!date) date = html.match(/"datePublished"\s*:\s*"([^"]+)"/)?.[1] || html.match(/"releaseDate"\s*:\s*"([^"]+)"/)?.[1] || "";

  let creator = metaContent(html, ["music:musician_description", "author", "article:author", "twitter:creator"]);
  if (!creator || /^https?:/.test(creator)) creator = site;

  const typeMap: Record<string, string> = {
    "music.song": "song", "music.album": "album", "music.playlist": "link",
    "video.movie": "film", "video.tv_show": "serie", "video.episode": "serie", "book": "buch",
  };

  return {
    source: "link",
    source_id: "",
    type: typeMap[ogType] || "link",
    title: clip(title, 300),
    creator: clip(creator, 300),
    release_date: isoDay(date),
    genre: "",
    image_url: image.slice(0, 1000),
    url: finalUrl.toString().slice(0, 2000),
    description: clip(description, 2000),
  };
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);

  try {
    await currentUser(req);
    const body = await req.json().catch(() => ({}));

    if (body.action === "search") {
      const type = String(body.type || "");
      const q = clip(body.q, 200);
      if (!q) throw new UserError("Bitte einen Suchbegriff eingeben.");
      let results: Result[];
      if (type === "buch") results = await searchBooks(q);
      else if (type === "kino" && tmdbAuth()) results = await searchKino(q);
      else if ((type === "film" || type === "serie") && tmdbAuth()) results = await searchTmdb(type, q);
      else if (["song", "album", "film", "kino", "serie"].includes(type)) results = await searchApple(type, q);
      else throw new UserError("Unbekannte Medienart.");
      return json({ results, source: results[0]?.source || null });
    }

    if (body.action === "upcoming") {
      if (!tmdbAuth()) throw new UserError("Für „Demnächst im Kino“ wird ein kostenloser TMDB-Schlüssel benötigt (Secret TMDB_API_KEY).");
      const results = await tmdbUpcoming();
      return json({ results, source: "tmdb" });
    }

    if (body.action === "nowplaying") return json(await nowPlaying(String(body.url || "")));

    if (body.action === "preview") {
      return json(await preview(String(body.url || "")));
    }

    throw new UserError("Unbekannte Aktion.");
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});