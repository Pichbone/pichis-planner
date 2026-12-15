// =====================================================================
// Pichis Planner – Server-Funktion "news"
// Holt aktuelle Schlagzeilen aus öffentlichen RSS-Feeds (Tagesschau,
// SPIEGEL, BBC) und gibt sie gesammelt zurück. Kein Schlüssel nötig.
//
// POST { cat: "welt" | "deutschland" | "wirtschaft" | "international" }
//      { action: "feeds", feeds: [{ url, title }] }  → Artikel eigener Feeds (RSS und Atom)
//      { action: "discover", url }                    → Feed einer Webseite finden
//        (auch öffentliche Telegram-Kanäle: „@kanal“ oder „t.me/kanal“)
//      { action: "football", what, league, group?, teams? } → Bundesliga (OpenLigaDB)
//      { action: "fuel", spots: [{ lat, lng, rad }], type } → Tankpreise (Tankerkönig,
//        Secret TANKERKOENIG_API_KEY)
// "Verify JWT" bleibt EINGESCHALTET (nur angemeldete Familienmitglieder).
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// deno-lint-ignore no-explicit-any
type Any = any;

class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function currentUser(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

// ---------------------------------------------------------------------
// Quellen
// ---------------------------------------------------------------------
const FEEDS: Record<string, { name: string; url: string }[]> = {
  welt: [
    { name: "tagesschau", url: "https://www.tagesschau.de/ausland/index~rss2.xml" },
    { name: "SPIEGEL", url: "https://www.spiegel.de/ausland/index.rss" },
  ],
  deutschland: [
    { name: "tagesschau", url: "https://www.tagesschau.de/inland/index~rss2.xml" },
    { name: "SPIEGEL", url: "https://www.spiegel.de/politik/deutschland/index.rss" },
  ],
  wirtschaft: [
    { name: "tagesschau", url: "https://www.tagesschau.de/wirtschaft/index~rss2.xml" },
    { name: "SPIEGEL", url: "https://www.spiegel.de/wirtschaft/index.rss" },
  ],
  international: [
    { name: "BBC", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  ],
};

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; items: Any[]; errors: string[] }>();

// ---------------------------------------------------------------------
// RSS lesen (ohne Bibliothek)
// ---------------------------------------------------------------------
function decode(s: string) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
function stripTags(s: string) {
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
function tag(block: string, name: string) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decode(m[1]).trim() : "";
}
function attr(block: string, name: string, at: string) {
  const m = block.match(new RegExp(`<${name}\\s[^>]*${at}="([^"]+)"`, "i"));
  return m ? decode(m[1]) : "";
}
const safeUrl = (u: string) => /^https:\/\//i.test(u) ? u.slice(0, 1000) : "";
// Artikel-Links dürfen auch http sein (öffnen im Browser)
const linkUrl = (u: string) => /^https?:\/\//i.test(u.trim()) ? u.trim().slice(0, 1000) : "";

// Atom-Feeds (z. B. viele Blogs, YouTube)
function parseAtom(xml: string, source: string) {
  const items: Any[] = [];
  for (const m of xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)) {
    const b = m[0];
    const title = stripTags(tag(b, "title"));
    let href = "";
    for (const l of b.matchAll(/<link\b[^>]*>/gi)) {
      const h = (l[0].match(/href="([^"]+)"/i) || [])[1];
      const rel = (l[0].match(/rel="([^"]+)"/i) || [])[1] || "alternate";
      if (h && rel === "alternate") { href = decode(h); break; }
    }
    const link = linkUrl(href);
    if (!title || !link) continue;
    let teaser = stripTags(decode(tag(b, "summary") || tag(b, "content") || tag(b, "media:description")));
    if (teaser.length > 260) teaser = teaser.slice(0, 257).replace(/\s+\S*$/, "") + " …";
    const img = attr(b, "media:thumbnail", "url") || attr(b, "media:content", "url");
    const date = new Date(tag(b, "published") || tag(b, "updated") || "");
    items.push({ title: title.slice(0, 300), teaser, link, image: safeUrl(img), source, published: isNaN(+date) ? null : date.toISOString() });
  }
  return items;
}

function parseFeed(xml: string, source: string) {
  return /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml) ? parseAtom(xml, source) : parseRss(xml, source);
}

function parseRss(xml: string, source: string) {
  const items: Any[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const b = m[0];
    const title = stripTags(tag(b, "title"));
    const link = linkUrl(tag(b, "link") || attr(b, "link", "href") || (/isPermaLink="true"|<guid>https?:/i.test(b) ? tag(b, "guid") : ""));
    if (!title || !link) continue;
    // Teaser: Beschreibung ohne HTML, gekürzt
    let teaser = stripTags(decode(tag(b, "description")));
    if (teaser.length > 260) teaser = teaser.slice(0, 257).replace(/\s+\S*$/, "") + " …";
    const enc = attr(b, "enclosure", "url");
    const media = attr(b, "media:content", "url") || attr(b, "media:thumbnail", "url");
    const inHtml = (tag(b, "content:encoded") + tag(b, "description")).match(/<img[^>]+src="([^"]+)"/i);
    const image = safeUrl(enc && /\.(jpe?g|png|webp)(\?|$)/i.test(enc) ? enc : media || (inHtml ? decode(inHtml[1]) : "") || enc);
    const date = new Date(tag(b, "pubDate") || tag(b, "dc:date") || "");
    items.push({
      title: title.slice(0, 300),
      teaser,
      link,
      image,
      source,
      published: isNaN(+date) ? null : date.toISOString(),
    });
  }
  return items;
}

async function fetchFeed(f: { name: string; url: string }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(f.url, { signal: ctrl.signal, headers: { "User-Agent": "PichisPlanner/1.0 (Familien-App)", Accept: "application/rss+xml, application/xml, text/xml" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseRss(await res.text(), f.name);
  } finally {
    clearTimeout(t);
  }
}

async function news(cat: string) {
  if (!FEEDS[cat]) throw new UserError("Unbekannte Rubrik.");
  const hit = cache.get(cat);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit, cached: true };

  const errors: string[] = [];
  const lists = await Promise.all(FEEDS[cat].map((f) => fetchFeed(f).catch((err) => {
    console.warn("Feed", f.url, err);
    errors.push(f.name);
    return [];
  })));

  // Mischen, nach Zeit sortieren, Doppelte (gleicher Titel) entfernen
  const seen = new Set<string>();
  const items = lists.flat()
    .sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")))
    .filter((it) => {
      const k = it.title.toLowerCase().replace(/\W+/g, "").slice(0, 60);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 40);

  if (!items.length && errors.length) throw new UserError("Die Nachrichten konnten gerade nicht geladen werden.", 502);
  const result = { at: Date.now(), items, errors };
  cache.set(cat, result);
  return result;
}

// ---------------------------------------------------------------------
// Eigene Feeds
// ---------------------------------------------------------------------

// Keine internen Adressen abrufen (Schutz des Servers)
function checkUrl(raw: string) {
  let u: URL;
  try { u = new URL(String(raw || "").trim()); } catch { throw new UserError("Ungültige Adresse."); }
  if (!/^https?:$/.test(u.protocol)) throw new UserError("Nur http- und https-Adressen.");
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.includes(":") || !h.includes(".")) {
    throw new UserError("Diese Adresse ist nicht erlaubt.");
  }
  return u.toString();
}

async function fetchText(url: string) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(checkUrl(url), { signal: ctrl.signal, redirect: "follow", headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PichisPlanner/1.0; Familien-App)",
      Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // höchstens 3 MB lesen
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 3 * 1024 * 1024) { await reader.cancel(); break; }
      chunks.push(value);
    }
    const all = new Uint8Array(size > 3 * 1024 * 1024 ? 3 * 1024 * 1024 : size);
    let off = 0;
    for (const c of chunks) { if (off + c.length > all.length) break; all.set(c, off); off += c.length; }
    const ct = res.headers.get("content-type") || "";
    const charset = (ct.match(/charset=([\w-]+)/i) || [])[1] || "utf-8";
    let text = "";
    try { text = new TextDecoder(charset).decode(all.subarray(0, off)); } catch { text = new TextDecoder().decode(all.subarray(0, off)); }
    // XML mit anderer Kodierung (z. B. ISO-8859-1) erkennen
    const enc = (text.slice(0, 200).match(/encoding="([\w-]+)"/i) || [])[1];
    if (enc && enc.toLowerCase() !== charset.toLowerCase() && !/utf-?8/i.test(enc)) {
      try { text = new TextDecoder(enc).decode(all.subarray(0, off)); } catch { /* bleibt */ }
    }
    return { text, url: res.url || url };
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------------
// Telegram: öffentliche Kanäle über die Webansicht t.me/s/<kanal>
// ---------------------------------------------------------------------
// „@kanal“, „t.me/kanal“, „https://t.me/s/kanal“, „telegram.me/kanal/123“ → „kanal“
function telegramName(raw: string) {
  const s = String(raw || "").trim();
  let m = s.match(/^@([A-Za-z][A-Za-z0-9_]{3,31})$/);
  if (m) return m[1];
  m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,31})(?:[\/?#].*)?$/i);
  if (m && !/^(joinchat|addstickers|share|proxy|socks|iv|login|c)$/i.test(m[1])) return m[1];
  return "";
}
const telegramUrl = (name: string) => `https://t.me/s/${name}`;

function parseTelegram(html: string, source: string) {
  const items: Any[] = [];
  for (const part of html.split(/<div class="tgme_widget_message_wrap/).slice(1)) {
    const post = (part.match(/data-post="([^"]+)"/) || [])[1];
    if (!post || /service_message/.test(part.slice(0, 600))) continue;
    const link = `https://t.me/${post}`;
    const tm = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    // Zeilenumbrüche erhalten, Rest ohne HTML
    const text = tm ? decode(tm[1].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).replace(/[ \t]+/g, " ").trim() : "";
    const img = (part.match(/tgme_widget_message_(?:photo_wrap|video_thumb|link_preview_image)[^>]*background-image:url\('([^']+)'\)/) || [])[1] || "";
    const hasVideo = /tgme_widget_message_video/.test(part);
    if (!text && !img) continue;
    const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    let title = lines[0] || (hasVideo ? "🎬 Video" : "📷 Foto");
    let teaser = lines.slice(1).join(" ");
    if (title.length > 160) { teaser = (title.slice(160) + " " + teaser).trim(); title = title.slice(0, 157).replace(/\s+\S*$/, "") + " …"; }
    if (teaser.length > 260) teaser = teaser.slice(0, 257).replace(/\s+\S*$/, "") + " …";
    const date = new Date((part.match(/<time[^>]*datetime="([^"]+)"/) || [])[1] || "");
    items.push({ title, teaser, link, image: safeUrl(decode(img)), source, kind: "telegram", published: isNaN(+date) ? null : date.toISOString() });
  }
  return items;
}

async function telegramChannel(name: string) {
  const { text } = await fetchText(telegramUrl(name));
  // Gibt es den Kanal öffentlich? Dann hat die Seite Beiträge oder zumindest den Kanalkopf
  if (!/tgme_channel_info|tgme_widget_message/.test(text)) throw new UserError(`„@${name}“ ist kein öffentlicher Telegram-Kanal (private Kanäle und Gruppen gehen nicht).`);
  const title = stripTags(decode((text.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || "")).slice(0, 120) || "@" + name;
  return { text, title };
}

const feedCache = new Map<string, { at: number; items: Any[] }>();

async function ownFeeds(feeds: Any[]) {
  const list = (Array.isArray(feeds) ? feeds : []).slice(0, 40)
    .map((f) => ({ url: String(f.url || ""), title: String(f.title || "").slice(0, 120) })).filter((f) => f.url);
  const errors: string[] = [];
  const lists = await Promise.all(list.map(async (f) => {
    const hit = feedCache.get(f.url);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;
    try {
      const tg = telegramName(f.url);
      const { text } = await fetchText(tg ? telegramUrl(tg) : f.url);
      const items = (tg ? parseTelegram(text, f.title || "@" + tg) : parseFeed(text, f.title || "Feed")).slice(0, 50);
      feedCache.set(f.url, { at: Date.now(), items });
      return items;
    } catch (err) {
      console.warn("Feed", f.url, err);
      errors.push(f.title || f.url);
      return [];
    }
  }));
  const seen = new Set<string>();
  const items = lists.flat()
    .sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")))
    .filter((it) => { if (seen.has(it.link)) return false; seen.add(it.link); return true; })
    .slice(0, 150);
  return { at: Date.now(), items, errors };
}

// Webseite → Feed-Adresse finden
async function discover(raw: string) {
  const tg = telegramName(raw);
  if (tg) {
    const { text, title } = await telegramChannel(tg);
    return { url: telegramUrl(tg), title, site_url: `https://t.me/${tg}`, count: parseTelegram(text, "x").length, kind: "telegram" };
  }
  let input = String(raw || "").trim();
  if (!/^https?:\/\//i.test(input)) input = "https://" + input;
  const first = await fetchText(input).catch(() => { throw new UserError("Die Seite ist nicht erreichbar."); });
  const titleOf = (xml: string) => stripTags(tag(xml.replace(/<(item|entry)[\s>][\s\S]*$/i, ""), "title")).slice(0, 120);
  const isFeed = (t: string) => /<(rss|feed|rdf:RDF)[\s>]/i.test(t.slice(0, 3000));

  if (isFeed(first.text)) {
    return { url: first.url, title: titleOf(first.text) || new URL(first.url).hostname, site_url: "", count: parseFeed(first.text, "x").length };
  }
  // <link rel="alternate" type="application/rss+xml" href="…">
  const cands: string[] = [];
  for (const m of first.text.matchAll(/<link\b[^>]*>/gi)) {
    const l = m[0];
    if (/rel=["']?alternate/i.test(l) && /type=["']?application\/(rss|atom)\+xml/i.test(l)) {
      const href = (l.match(/href=["']([^"']+)["']/i) || [])[1];
      if (href) cands.push(new URL(decode(href), first.url).toString());
    }
  }
  // übliche Adressen ausprobieren
  const base = new URL(first.url);
  for (const p of ["/feed", "/rss", "/feed.xml", "/rss.xml", "/atom.xml", "/index.xml"]) cands.push(new URL(p, base.origin).toString());

  const siteTitle = stripTags(tag(first.text, "title")).slice(0, 120);
  for (const c of [...new Set(cands)].slice(0, 8)) {
    try {
      const r = await fetchText(c);
      if (isFeed(r.text)) {
        return { url: r.url, title: titleOf(r.text) || siteTitle || base.hostname, site_url: first.url, count: parseFeed(r.text, "x").length };
      }
    } catch { /* nächster */ }
  }
  throw new UserError("Auf dieser Seite wurde kein RSS-Feed gefunden.");
}

// ---------------------------------------------------------------------
// Bundesliga (OpenLigaDB – frei, ohne Schlüssel)
// ---------------------------------------------------------------------
const OLDB = "https://api.openligadb.de";
const fbCache = new Map<string, { at: number; data: Any }>();

// Ältere OpenLigaDB-Antworten schreiben Felder groß („TeamName“) – einheitlich klein beginnen
function camel(x: Any): Any {
  if (Array.isArray(x)) return x.map(camel);
  if (x && typeof x === "object") {
    const o: Any = {};
    for (const [k, v] of Object.entries(x)) o[k.charAt(0).toLowerCase() + k.slice(1)] = camel(v);
    return o;
  }
  return x;
}

async function oldb(path: string, maxAge: number) {
  const hit = fbCache.get(path);
  if (hit && Date.now() - hit.at < maxAge) return hit.data;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(OLDB + path, { signal: ctrl.signal, headers: { Accept: "application/json", "User-Agent": "PichisPlanner/1.0 (Familien-App)" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = camel(await res.json());
    fbCache.set(path, { at: Date.now(), data });
    return data;
  } catch (err) {
    if (hit) return hit.data;   // lieber alte Daten als gar keine
    throw new UserError("Die Bundesliga-Daten sind gerade nicht erreichbar.", 502);
  } finally {
    clearTimeout(t);
  }
}

// Saison beginnt im Juli: Nov. 2026 → Saison 2026 (= 2026/27)
function seasonNow() {
  const d = new Date();
  return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

const icon = (u: string) => (/^https:\/\//i.test(u || "") ? u : (/^http:\/\/upload\.wikimedia\.org/i.test(u || "") ? u.replace(/^http:/i, "https:") : ""));

function slimMatch(m: Any) {
  const res = (m.matchResults || []);
  const fin = res.find((r: Any) => r.resultTypeID === 2) || res.sort((a: Any, b: Any) => (b.resultOrderID || 0) - (a.resultOrderID || 0))[0];
  const goals = m.goals || [];
  const last = goals.length ? goals[goals.length - 1] : null;
  const utc = m.matchDateTimeUTC || m.matchDateTime;
  const kick = Date.parse(utc.endsWith("Z") ? utc : utc + "Z");
  const live = !m.matchIsFinished && Date.now() >= kick && Date.now() < kick + 130 * 60000;
  const g1 = fin ? fin.pointsTeam1 : last ? last.scoreTeam1 : (live ? 0 : null);
  const g2 = fin ? fin.pointsTeam2 : last ? last.scoreTeam2 : (live ? 0 : null);
  return {
    id: m.matchID, utc: new Date(kick).toISOString(), done: !!m.matchIsFinished, live,
    t1: m.team1?.teamName || "", s1: m.team1?.shortName || "", i1: icon(m.team1?.teamIconUrl),
    t2: m.team2?.teamName || "", s2: m.team2?.shortName || "", i2: icon(m.team2?.teamIconUrl),
    g1, g2, group: m.group?.groupOrderID || 0, groupName: m.group?.groupName || "",
  };
}

async function football(body: Any) {
  const league = body.league === "bl2" ? "bl2" : "bl1";
  const season = seasonNow();
  const what = String(body.what || "overview");

  if (what === "overview") {
    const cur = await oldb(`/getcurrentgroup/${league}`, 10 * 60000);
    const group = Math.max(1, Math.min(38, Number(body.group) || cur.groupOrderID || 1));
    const live = Number(body.group) ? 5 * 60000 : 60000;
    const [matches, table] = await Promise.all([
      oldb(`/getmatchdata/${league}/${season}/${group}`, live),
      oldb(`/getbltable/${league}/${season}`, 10 * 60000),
    ]);
    return {
      league, season, group, current: cur.groupOrderID || group,
      matches: (matches || []).map(slimMatch).sort((a: Any, b: Any) => a.utc.localeCompare(b.utc)),
      table: (table || []).map((t: Any, i: number) => ({
        pos: i + 1, team: t.teamName, short: t.shortName, icon: icon(t.teamIconUrl), played: t.matches, won: t.won, draw: t.draw, lost: t.lost,
        goals: t.goals, against: t.opponentGoals, diff: t.goalDiff, points: t.points,
      })),
    };
  }

  if (what === "teams") {
    const [a, b] = await Promise.all([oldb(`/getbltable/bl1/${season}`, 6 * 3600000), oldb(`/getbltable/bl2/${season}`, 6 * 3600000)]);
    return { season, bl1: (a || []).map((t: Any) => t.teamName).sort(), bl2: (b || []).map((t: Any) => t.teamName).sort() };
  }

  if (what === "fav") {
    const teams = (Array.isArray(body.teams) ? body.teams : []).map((t: Any) => String(t).slice(0, 60)).filter(Boolean).slice(0, 6);
    if (!teams.length) return { teams: [] };
    const [a, b] = await Promise.all([
      oldb(`/getmatchdata/bl1/${season}`, 15 * 60000).catch(() => []),
      oldb(`/getmatchdata/bl2/${season}`, 15 * 60000).catch(() => []),
    ]);
    const all = [...(a || []).map((m: Any) => ({ ...slimMatch(m), league: "bl1" })), ...(b || []).map((m: Any) => ({ ...slimMatch(m), league: "bl2" }))]
      .sort((x, y) => x.utc.localeCompare(y.utc));
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöüß]+/g, " ").trim();
    return {
      teams: teams.map((t: string) => {
        const n = norm(t);
        const mine = all.filter((m) => norm(m.t1) === n || norm(m.t2) === n);
        const now = Date.now();
        const past = mine.filter((m) => m.done || m.live);
        return {
          team: t, league: mine[0]?.league || null,
          last: past.slice(-3),
          next: mine.filter((m) => !m.done && !m.live && Date.parse(m.utc) > now - 3 * 3600000).slice(0, 6),
          live: mine.find((m) => m.live) || null,
        };
      }),
    };
  }
  throw new UserError("Unbekannte Abfrage.");
}

// ---------------------------------------------------------------------
// Tankpreise (Tankerkönig – Daten der MTS-K, CC BY 4.0)
// ---------------------------------------------------------------------
const fuelCache = new Map<string, { at: number; data: Any }>();

async function fuel(body: Any) {
  const key = (Deno.env.get("TANKERKOENIG_API_KEY") || "").trim();
  if (!key) throw new UserError("Für die Tankpreise fehlt noch der Schlüssel: In Supabase das Secret TANKERKOENIG_API_KEY eintragen (kostenlos bei onboarding.tankerkoenig.de).", 503);
  const type = ["e5", "e10", "diesel"].includes(body.type) ? body.type : "e5";
  const spots = (Array.isArray(body.spots) ? body.spots : []).slice(0, 3)
    .map((p: Any) => ({ lat: Number(p.lat), lng: Number(p.lng), rad: Math.max(1, Math.min(25, Number(p.rad) || 5)) }))
    .filter((p: Any) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180);
  const out = [];
  for (const p of spots) {
    const ck = `${p.lat.toFixed(3)},${p.lng.toFixed(3)},${p.rad},${type}`;
    const hit = fuelCache.get(ck);
    if (hit && Date.now() - hit.at < 5 * 60000) { out.push(hit.data); continue; }
    const url = `https://creativecommons.tankerkoenig.de/json/list.php?lat=${p.lat}&lng=${p.lng}&rad=${p.rad}&sort=price&type=${type}&apikey=${encodeURIComponent(key)}`;
    const res = await fetch(url, { headers: { "User-Agent": "PichisPlanner/1.0 (Familien-App)" } }).catch(() => null);
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    if (!data || !data.ok) {
      const msg = data?.message || (res ? `HTTP ${res.status}` : "keine Verbindung");
      if (/apikey|key/i.test(msg)) throw new UserError("Tankerkönig lehnt den Schlüssel ab – bitte TANKERKOENIG_API_KEY prüfen (ggf. Bestätigungs-Mail von Tankerkönig beachten).", 502);
      if (hit) { out.push(hit.data); continue; }
      throw new UserError(`Tankerkönig meldet einen Fehler: ${String(msg).slice(0, 120)}`, 502);
    }
    const stations = (data.stations || []).filter((s: Any) => typeof s.price === "number" && s.price > 0).map((s: Any) => ({
      id: s.id, name: s.name, brand: s.brand || "", street: `${s.street || ""} ${s.houseNumber || ""}`.trim(), place: s.place || "",
      dist: s.dist, price: s.price, open: !!s.isOpen, lat: s.lat, lng: s.lng,
    }));
    const item = { at: Date.now(), stations };
    fuelCache.set(ck, { at: Date.now(), data: item });
    out.push(item);
  }
  return { type, spots: out };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);
  try {
    await currentUser(req);
    const body = await req.json().catch(() => ({}));
    if (body.action === "feeds") return json(await ownFeeds(body.feeds));
    if (body.action === "discover") return json(await discover(body.url));
    if (body.action === "football") return json(await football(body));
    if (body.action === "fuel") return json(await fuel(body));
    return json(await news(String(body.cat || "welt")));
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});