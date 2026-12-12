// =====================================================================
// Pichis Planner – Server-Funktion "hidrive" (Dokumentenarchiv)
//
// Ein HiDrive-Konto je Haushalt, angebunden über WebDAV
// (https://webdav.hidrive.strato.com, Benutzername + Passwort).
// Die Dateien liegen im Ordner „Pichis Planner Archiv“ in eurem HiDrive;
// die App speichert nur die Beschreibung (Tabelle archive_docs).
// Das Passwort wird verschlüsselt gespeichert (ICLOUD_ENC_KEY) und
// verlässt diese Funktion nie.
//
// Aktionen (JSON { action, ... } – außer upload):
//   status       → { connected, alias, folder, can_manage }
//   connect      { username, password, folder? } → prüft den Zugang und verbindet (nur Verwaltung)
//   disconnect   → Verbindung trennen (nur Verwaltung)
//   list         { path? } → Ordnerinhalt (für den späteren Rezept-Import)
//   scan         → Dateien im Archiv-Ordner, die noch nicht im Archiv stehen
//   fetch        { path } → Datei aus dem Archiv-Ordner (Vorschau, Auslesen beim Übernehmen)
//   folders      → Unterordner des Archiv-Ordners (= Kategorien)
//   place        { doc_id, category?, title?, doc_date? } → Datei in den Ordner der Kategorie
//                verschieben und nach Schema „JJJJ-MM-TT Titel.ext“ umbenennen
//   move         { doc_id, category } → wie place, ohne Umbenennen
//   books_sync   → Bücher-Ordner (Standard „Buecher“ im HiDrive-Heimatordner) abgleichen,
//                  bei EPUBs Titel/Autor/Reihe/Cover auslesen (in Portionen)
//   book_fetch   { book_id } → Buchdatei (zum Herunterladen)
//   download     { doc_id } → Datei (wird durchgereicht)
//   delete       { doc_id } → Datei in HiDrive + Eintrag löschen
//   mail_fetch   { id } → Original-Mail (.eml) aus dem Mail-Archiv (nur mit Eintrag in mail_access)
//   upload       Datei als Body, Kopfzeilen x-pp-action: upload,
//                x-pp-name (URL-kodiert), x-pp-folder (Kategorie) → { path, size, name }
//
// Secrets: ICLOUD_ENC_KEY (vorhanden). Für das Mail-Archiv (falls es in einem anderen
// HiDrive-Heimatordner liegt): HIDRIVE_MAIL_USER, HIDRIVE_MAIL_PASS. Die HIDRIVE_CLIENT_*-Secrets
// werden nicht mehr gebraucht. "Verify JWT" bleibt EINGESCHALTET.
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const DAV = "https://webdav.hidrive.strato.com";
const FOLDER = "Pichis Planner Archiv";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-pp-action, x-pp-name, x-pp-folder, x-pp-page",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "content-disposition, content-type",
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

function env(name: string) {
  const v = (Deno.env.get(name) || "").trim();
  if (!v) throw new UserError(`Secret ${name} fehlt in Supabase.`, 503);
  return v;
}

function adminClient() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
}

async function currentUser(admin: Any, req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

async function membership(admin: Any, userId: string) {
  const { data } = await admin.from("household_members").select("household_id, role, joined_at")
    .eq("user_id", userId).order("joined_at", { ascending: true }).limit(1);
  if (!data || !data[0]) throw new UserError("Du gehörst zu keinem Haushalt.", 403);
  return { hid: data[0].household_id as string, owner: data[0].role === "owner" };
}

// ---------------------------------------------------------------------
// Verschlüsselung (AES-GCM, wie beim iCloud-Passwort)
// ---------------------------------------------------------------------
const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
function bytesToB64(bytes: Uint8Array) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }

async function getKey() {
  const bytes = b64ToBytes(env("ICLOUD_ENC_KEY"));
  if (bytes.length !== 32) throw new UserError("ICLOUD_ENC_KEY muss 32 Bytes (Base64) lang sein.", 500);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encrypt(text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getKey(), new TextEncoder().encode(text)));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return bytesToB64(all);
}
async function decrypt(b64: string) {
  const all = b64ToBytes(b64);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await getKey(), all.slice(12));
  return new TextDecoder().decode(pt);
}

// ---------------------------------------------------------------------
// WebDAV
// ---------------------------------------------------------------------
type Login = { user: string; pass: string };
const loginCache = new Map<string, { login: Login; until: number }>();

function basic(l: Login) {
  return "Basic " + bytesToB64(new TextEncoder().encode(`${l.user}:${l.pass}`));
}

// „/users/pichi/Pichis Planner Archiv/a b.pdf“ → sicher kodierte Adresse
function davUrl(path: string) {
  return DAV + path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function davError(res: Response, what: string) {
  if (res.status === 401) return new UserError("HiDrive lehnt die Anmeldung ab – Benutzername oder Passwort stimmt nicht (mehr). Bitte im Archiv unter „Zugang ändern“ neu eingeben.", 401);
  if (res.status === 403) return new UserError(`HiDrive verweigert den Zugriff (${what}). Hat dieser Benutzer Rechte auf den Ordner?`, 403);
  if (res.status === 404) return new UserError("Die Datei oder der Ordner ist in HiDrive nicht vorhanden.", 404);
  if (res.status === 507) return new UserError("Der HiDrive-Speicher ist voll.", 507);
  return new UserError(`HiDrive meldet einen Fehler bei ${what} (${res.status}).`, 502);
}

async function dav(l: Login, method: string, path: string, init: RequestInit = {}) {
  return await fetch(davUrl(path), { ...init, method, headers: { Authorization: basic(l), ...(init.headers || {}) } });
}

async function account(admin: Any, hid: string) {
  const { data } = await admin.from("hidrive_accounts").select("*").eq("household_id", hid).maybeSingle();
  if (!data) throw new UserError("Das Archiv ist noch nicht mit HiDrive verbunden.", 409);
  return data;
}

async function login(admin: Any, hid: string): Promise<Login> {
  const hit = loginCache.get(hid);
  if (hit && hit.until > Date.now()) return hit.login;
  const acc = await account(admin, hid);
  const l = JSON.parse(await decrypt(acc.refresh_enc));
  if (!l || !l.user || !l.pass) throw new UserError("Die HiDrive-Zugangsdaten sind unvollständig – bitte neu verbinden.", 409);
  loginCache.set(hid, { login: l, until: Date.now() + 10 * 60 * 1000 });
  return l;
}

// Gibt es den Pfad schon?
// XML-Zeichen in Antworten zurückwandeln („&amp;“ → „&“)
function xmlText(s: string) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
// Früher falsch gespeicherte Pfade („Strom &amp; Gas.pdf“) reparieren
const fixAmp = (s: string) => String(s || "").replace(/&amp;/g, "&");

async function exists(l: Login, path: string) {
  const res = await dav(l, "PROPFIND", path, {
    headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
    body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`,
  });
  if (res.status === 404) { await res.body?.cancel(); return false; }
  if (res.status === 207) {
    // HiDrive antwortet auch bei fehlenden Dateien mit 207 – dann steht drinnen „404“
    const xml = await res.text();
    return /HTTP\/1\.[01]\s+2\d\d/i.test(xml);
  }
  await res.body?.cancel();
  if (res.ok) return true;
  throw davError(res, "der Prüfung");
}

// Ordner (auch mehrere Ebenen) anlegen, falls noch nicht da
const dirsKnown = new Set<string>();
async function ensureDir(l: Login, path: string) {
  if (dirsKnown.has(path)) return;
  let cur = "";
  for (const p of path.split("/").filter(Boolean)) {
    cur += "/" + p;
    if (dirsKnown.has(cur)) continue;
    const res = await dav(l, "MKCOL", cur);
    await res.body?.cancel();
    // 201 angelegt · 405 gibt es schon · 301 manche Server bei Ordnern ohne „/“
    if (!(res.status === 201 || res.status === 405 || res.status === 301)) {
      // z. B. „/users“ darf man nicht anlegen (403) – reicht, wenn es ihn gibt
      if (res.status === 401 || !(await exists(l, cur))) throw davError(res, "dem Anlegen des Ordners");
    }
    dirsKnown.add(cur);
  }
}

// Ordnerinhalt (PROPFIND Depth 1)
async function listDir(l: Login, path: string) {
  const res = await dav(l, "PROPFIND", path.replace(/\/?$/, "/"), {
    headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
    body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/></d:prop></d:propfind>`,
  });
  if (res.status !== 207) { await res.body?.cancel(); throw davError(res, "dem Lesen des Ordners"); }
  const xml = await res.text();
  const out: Any[] = [];
  for (const m of xml.matchAll(/<([a-z0-9]+:)?response[\s>][\s\S]*?<\/([a-z0-9]+:)?response>/gi)) {
    const b = m[0];
    const href = (b.match(/<(?:[a-z0-9]+:)?href>([^<]+)</i) || [])[1];
    if (!href) continue;
    let p = "";
    try { p = decodeURIComponent(xmlText(href).replace(/^https?:\/\/[^/]+/i, "")).replace(/\/$/, ""); } catch { continue; }
    const base = path.replace(/\/+$/, "");
    if (p === base || p.normalize("NFC") === base.normalize("NFC") || (base.endsWith(p) && p.length > 1)) continue;     // der Ordner selbst
    // Kindpfad immer aus Ordner + Name bilden (falls der Server Adressen anders schreibt)
    const nm = p.split("/").filter(Boolean).pop() || "";
    if (!nm) continue;
    p = `${base}/${nm}`;
    const isDir = /<(?:[a-z0-9]+:)?collection\s*\/?>/i.test(b);
    const size = Number((b.match(/getcontentlength>(\d+)</i) || [])[1] || 0);
    const modified = (b.match(/getlastmodified>([^<]+)</i) || [])[1] || "";
    const type = (b.match(/getcontenttype>([^<]+)</i) || [])[1] || "";
    // href so, wie HiDrive ihn selbst schreibt – damit klappen Befehle auch bei „–“, „&“ usw.
    const raw = xmlText(href).trim();
    const url = /^https?:\/\//i.test(raw) ? raw : DAV + (raw.startsWith("/") ? raw : "/" + raw);
    out.push({ name: p.split("/").pop(), path: p, url, dir: isDir, size, type, modified: modified ? new Date(modified).toISOString() : null });
  }
  return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, "de") : a.dir ? -1 : 1));
}

// Dateiname nach Schema „2026-10-02 Elektro Müller – Rechnung Bad.pdf“
// (gleiche Regeln wie in der App, archive.js → fileNameFor)
function fileNameFor(title: string, date: string | null, oldName: string) {
  const dot = oldName.lastIndexOf(".");
  const ext = dot > 0 && oldName.length - dot <= 6 ? oldName.slice(dot).toLowerCase() : "";
  const t = String(title || "").normalize("NFC").replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim().slice(0, 120).trim() || "Dokument";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? `${date} ` : "";
  return `${d}${t}${ext}`;
}

const cleanName = (s: string, max = 120) =>
  String(s || "").normalize("NFC").replace(/[\/\\\u0000-\u001f]+/g, "-").replace(/^\.+/, "").trim().slice(0, max) || "Dokument";

// ---------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------
async function actionStatus(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  const { data } = await admin.from("hidrive_accounts").select("alias, root_path, connected_at").eq("household_id", m.hid).maybeSingle();
  return { connected: !!data, alias: data?.alias || null, folder: data?.root_path || null, connected_at: data?.connected_at || null, can_manage: m.owner };
}

// Verbinden: Zugang prüfen, Archiv-Ordner anlegen, Zugangsdaten verschlüsselt speichern
async function actionConnect(admin: Any, userId: string, body: Any) {
  const m = await membership(admin, userId);
  if (!m.owner) throw new UserError("Verbinden kann nur, wer den Haushalt verwaltet.", 403);
  const user = String(body.username || "").trim().toLowerCase();     // STRATO: Benutzername immer klein
  const pass = String(body.password || "");
  if (!/^[a-z0-9._@-]{1,100}$/.test(user)) throw new UserError("Bitte den HiDrive-Benutzernamen eingeben.");
  if (!pass || pass.length > 300) throw new UserError("Bitte das HiDrive-Passwort eingeben.");
  if (/:\d{6}$/.test(pass)) throw new UserError("Bitte das Passwort ohne angehängten Zwei-Faktor-Code eingeben.");
  const l = { user, pass };

  const home = `/users/${user}`;
  const res = await dav(l, "PROPFIND", home + "/", { headers: { Depth: "0" } });
  await res.body?.cancel();
  if (res.status === 401) throw new UserError("HiDrive lehnt die Anmeldung ab. Bitte Benutzername und Passwort prüfen – und ob WebDAV in deinem HiDrive-Paket freigeschaltet ist.", 401);
  if (res.status !== 207 && !res.ok) throw davError(res, "der Anmeldung");

  let folder = String(body.folder || "").trim().replace(/\/+$/, "") || FOLDER;
  if (/(^|\/)\.\.(\/|$)/.test(folder) || folder.length > 300) throw new UserError("Ungültiger Ordner.");
  const root = folder.startsWith("/") ? folder : `${home}/${cleanName(folder, 120)}`;
  await ensureDir(l, root);

  const row = {
    household_id: m.hid, connected_by: userId, alias: user, root_path: root,
    refresh_enc: await encrypt(JSON.stringify(l)), connected_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  const { error } = await admin.from("hidrive_accounts").upsert(row);
  if (error) {
    if (/hidrive_accounts/.test(error.message || "")) throw new UserError("Bitte zuerst das SQL aus Schritt 30 in Supabase ausführen.", 503);
    throw error;
  }
  loginCache.set(m.hid, { login: l, until: Date.now() + 10 * 60 * 1000 });
  return { connected: true, alias: user, folder: root };
}

async function actionDisconnect(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  if (!m.owner) throw new UserError("Trennen kann nur, wer den Haushalt verwaltet.", 403);
  await admin.from("hidrive_accounts").delete().eq("household_id", m.hid);
  loginCache.delete(m.hid);
  return { connected: false };
}

// Darf diese Person das Dokument sehen? (gleiche Regeln wie in der Datenbank)
async function visibleDoc(admin: Any, userId: string, docId: string) {
  const m = await membership(admin, userId);
  const { data: doc } = await admin.from("archive_docs").select("*").eq("id", docId).maybeSingle();
  if (!doc || doc.household_id !== m.hid || (doc.is_private && doc.created_by !== userId)) {
    throw new UserError("Dokument nicht gefunden.", 404);
  }
  return { doc, hid: m.hid };
}

// Freien Dateinamen finden: „Rechnung.pdf“ → „Rechnung (2).pdf“
async function freeName(l: Login, dir: string, name: string) {
  if (!(await exists(l, `${dir}/${name}`))) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; i < 100; i++) {
    const n = `${base} (${i})${ext}`;
    if (!(await exists(l, `${dir}/${n}`))) return n;
  }
  return `${base} (${Date.now()})${ext}`;
}

async function actionUpload(admin: Any, userId: string, req: Request) {
  const m = await membership(admin, userId);
  const acc = await account(admin, m.hid);
  const l = await login(admin, m.hid);
  const wanted = cleanName(decodeURIComponent(req.headers.get("x-pp-name") || ""), 150);
  const folder = cleanName(decodeURIComponent(req.headers.get("x-pp-folder") || "") || "Sonstiges", 60);
  const dir = `${acc.root_path}/${folder}`;
  await ensureDir(l, dir);
  if (!req.body) throw new UserError("Keine Datei übertragen.");
  const name = await freeName(l, dir, wanted);

  // Kleinere Dateien am Stück (sicher bei jedem Server), große als Datenstrom
  const len = Number(req.headers.get("content-length") || 0);
  let body: Any = req.body, size = len;
  const init: Any = { headers: { "Content-Type": "application/octet-stream" } };
  if (len && len <= 25 * 1024 * 1024) {
    body = new Uint8Array(await req.arrayBuffer());
    size = body.length;
  } else {
    init.duplex = "half";
  }
  const res = await dav(l, "PUT", `${dir}/${name}`, { ...init, body });
  await res.body?.cancel();
  if (!(res.status === 201 || res.status === 204 || res.ok)) throw davError(res, "dem Hochladen");
  return { path: `${dir}/${name}`, name, size };
}

async function actionDownload(admin: Any, userId: string, body: Any) {
  const { doc, hid } = await visibleDoc(admin, userId, String(body.doc_id || ""));
  const l = await login(admin, hid);
  let res = await dav(l, "GET", doc.file_path);
  if (res.status === 404) {
    // Pfad stimmt nicht mehr – Datei im Archiv-Ordner wiederfinden und merken
    await res.body?.cancel();
    const acc = await account(admin, hid);
    const found = (await locate(l, doc.file_path, acc.root_path.replace(/\/+$/, ""), { size: Number(doc.size) || 0, names: [fileNameFor(doc.title, doc.doc_date, doc.file_name), fileNameFor(doc.title, null, doc.file_name)] })).path;
    if (found && found !== doc.file_path) {
      await admin.from("archive_docs").update({ file_path: found, file_name: found.split("/").pop() }).eq("id", doc.id);
      res = await dav(l, "GET", found);
    }
  }
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 404) throw new UserError("Die Datei ist in HiDrive nicht mehr vorhanden.", 404);
    throw davError(res, "dem Öffnen");
  }
  const fname = encodeURIComponent(doc.file_name);
  return new Response(res.body, {
    status: 200,
    headers: {
      ...CORS,
      "Content-Type": doc.mime || res.headers.get("content-type") || "application/octet-stream",
      "Content-Disposition": `inline; filename*=UTF-8''${fname}`,
      "Cache-Control": "private, no-store",
    },
  });
}

async function actionDelete(admin: Any, userId: string, body: Any) {
  const { doc, hid } = await visibleDoc(admin, userId, String(body.doc_id || ""));
  try {
    const l = await login(admin, hid);
    const acc = await account(admin, hid);
    await deleteFile(l, doc.file_path, acc.root_path.replace(/\/+$/, ""));
  } catch (err) {
    if (!body.force) throw err;   // „trotzdem entfernen“, wenn HiDrive nicht erreichbar ist
  }
  await admin.from("archive_docs").delete().eq("id", doc.id);
  return { deleted: true };
}

// Ordner ansehen (nur Verwaltung) – Grundlage für den Rezept-Import
async function actionList(admin: Any, userId: string, body: Any) {
  const m = await membership(admin, userId);
  if (!m.owner) throw new UserError("Nur wer den Haushalt verwaltet, kann HiDrive-Ordner ansehen.", 403);
  const l = await login(admin, m.hid);
  const path = String(body.path || `/users/${l.user}`).replace(/\/+$/, "") || "/";
  if (/(^|\/)\.\.(\/|$)/.test(path)) throw new UserError("Ungültiger Ordner.");
  return { path, items: await listDir(l, path) };
}

// Dateien im Archiv-Ordner (bis 2 Unterordner tief), die die App noch nicht kennt
async function actionScan(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  const acc = await account(admin, m.hid);
  const l = await login(admin, m.hid);
  const root = acc.root_path.replace(/\/+$/, "");
  const files: Any[] = [];
  const walk = async (dir: string, depth: number) => {
    const items = await listDir(l, dir);
    for (const it of items) {
      if (files.length >= 3000) return;
      if (it.name.startsWith(".")) continue;                   // versteckte Dateien (.DS_Store …)
      if (it.dir) { if (depth < 2) await walk(it.path, depth + 1); continue; }
      const rel = it.path.slice(root.length + 1);
      files.push({ ...it, folder: rel.includes("/") ? rel.split("/")[0] : "" });
    }
  };
  await walk(root, 0);
  // alle Einträge des Haushalts (auch private anderer – die werden nur abgeglichen, nie angezeigt)
  const docs: Any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("archive_docs").select("id, file_path, file_name, title, doc_date, size, category")
      .eq("household_id", m.hid).range(from, from + 999);
    if (error) throw error;
    docs.push(...(data || []));
    if (!data || data.length < 1000) break;
  }

  // Abgleich: HiDrive ist maßgeblich – Ordner = Kategorie, Pfad wiederfinden, wenn die Datei woanders liegt
  const key = (p: string) => p.normalize("NFC");
  const byPath = new Map(files.map((f) => [key(f.path), f]));
  const claimed = new Set<string>();
  const fixes: { id: string; upd: Any }[] = [];
  const missing: Any[] = [];
  for (const d of docs) {
    if (!d.file_path.startsWith(root + "/")) continue;
    // alte Einträge mit „&amp;“ reparieren
    const ampFix: Any = {};
    if (/&amp;/.test(d.title || "")) ampFix.title = fixAmp(d.title);
    if (/&amp;/.test(d.file_name || "")) ampFix.file_name = fixAmp(d.file_name);
    if (/&amp;/.test(d.file_path)) { ampFix.file_path = fixAmp(d.file_path); }
    if (Object.keys(ampFix).length) { Object.assign(d, ampFix); fixes.push({ id: d.id, upd: { ...ampFix } }); }
    const f = byPath.get(key(d.file_path));
    if (f) {
      claimed.add(key(f.path));
      const upd: Any = {};
      if (f.path !== d.file_path) { upd.file_path = f.path; upd.file_name = f.name; }
      if (f.folder && f.folder !== d.category) upd.category = f.folder;
      if (Object.keys(upd).length) fixes.push({ id: d.id, upd });
    } else missing.push(d);
  }
  const norm = (n: string) => n.normalize("NFC").toLowerCase();
  for (const d of missing) {
    const free = files.filter((f) => !claimed.has(key(f.path)));
    const oldName = d.file_path.split("/").pop();
    const ext = (oldName.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    const names = new Set([oldName, fileNameFor(d.title, d.doc_date, oldName), fileNameFor(d.title, null, oldName)].map(norm));
    const tokens = oldName.replace(/\.[^.]+$/, "").split(/[\s_\-–.,()]+/).filter((t: string) => t.length >= 5 && !/^\d{8}$/.test(t)).map(norm);
    let hit = free.filter((f) => names.has(norm(f.name)));
    if (hit.length !== 1 && tokens.length) hit = free.filter((f) => f.name.toLowerCase().endsWith(ext) && tokens.every((t: string) => norm(f.name).includes(t)));
    if (hit.length !== 1 && d.size) hit = free.filter((f) => f.size === Number(d.size) && f.name.toLowerCase().endsWith(ext));
    if (hit.length === 1) {
      const f = hit[0];
      claimed.add(key(f.path));
      fixes.push({ id: d.id, upd: { file_path: f.path, file_name: f.name, ...(f.folder ? { category: f.folder } : {}) } });
    }
  }
  for (const x of fixes) {
    const { error } = await admin.from("archive_docs").update(x.upd).eq("id", x.id);
    if (error) console.warn("Abgleich", x.id, error);
  }
  return {
    root, total: files.length, fixed: new Set(fixes.map((x) => x.id)).size,
    missing: missing.length - fixes.filter((x) => missing.some((d) => d.id === x.id)).length,
    files: files.filter((f) => !claimed.has(key(f.path))).slice(0, 1000),
  };
}

// Datei aus dem Archiv-Ordner holen (nur dort, nicht beliebig in HiDrive)
async function actionFetch(admin: Any, userId: string, body: Any) {
  const m = await membership(admin, userId);
  const acc = await account(admin, m.hid);
  const path = String(body.path || "");
  if (!path.startsWith(acc.root_path.replace(/\/+$/, "") + "/") || /(^|\/)\.\.(\/|$)/.test(path)) throw new UserError("Datei nicht gefunden.", 404);
  const l = await login(admin, m.hid);
  const res = await dav(l, "GET", path);
  if (!res.ok) { await res.body?.cancel(); throw davError(res, "dem Lesen der Datei"); }
  return new Response(res.body, { status: 200, headers: { ...CORS, "Content-Type": res.headers.get("content-type") || "application/octet-stream", "Cache-Control": "private, no-store" } });
}

// Unterordner des Archiv-Ordners = Kategorien
async function actionFolders(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  const acc = await account(admin, m.hid);
  const l = await login(admin, m.hid);
  const items = await listDir(l, acc.root_path);
  return { folders: items.filter((i) => i.dir && !i.name.startsWith(".")).map((i) => i.name) };
}

// Datei wiederfinden, falls der gespeicherte Pfad nicht (mehr) stimmt:
// andere Unicode-Schreibweise (Mac legt „ü“ oft zerlegt ab) oder in HiDrive verschoben/umbenannt
async function locate(l: Login, path: string, root: string, hint: { size?: number; names?: string[] } = {}) {
  const variants = [...new Set([path, fixAmp(path), path.normalize("NFC"), path.normalize("NFD"), fixAmp(path).normalize("NFD")])];
  for (const v of variants) if (await exists(l, v)) return { path: v, note: "" };
  const norm = (n: string) => n.normalize("NFC").toLowerCase();
  const oldName = fixAmp(path.split("/").pop()!);
  const want = new Set([oldName, ...(hint.names || []).map(fixAmp)].map(norm));
  const ext = (oldName.match(/\.[^.]+$/) || [""])[0].toLowerCase();
  // markante Teile des alten Namens (z. B. „PK8027152P“), ohne reine Datumszahlen
  const tokens = oldName.replace(/\.[^.]+$/, "").split(/[\s_\-–.,()]+/).filter((t) => t.length >= 5 && !/^\d{8}$/.test(t)).map(norm);
  const all: Any[] = [];
  let note = "";
  const walk = async (dir: string, depth: number) => {
    for (const it of await listDir(l, dir)) {
      if (it.dir) { if (depth < 2) await walk(it.path, depth + 1); continue; }
      all.push(it);
    }
  };
  try { await walk(root, 0); } catch (err) { note = ` (Ordner konnte nicht vollständig gelesen werden: ${(err as Error).message})`; console.warn("Suche:", err); }
  const sameDir = path.slice(0, path.lastIndexOf("/")).normalize("NFC");
  const pick = (hits: Any[]) => (hits.find((h) => h.path.slice(0, h.path.lastIndexOf("/")).normalize("NFC") === sameDir) || hits[0]).path;
  // 1. gleicher oder erwarteter neuer Name
  let hits = all.filter((it) => want.has(norm(it.name)));
  if (hits.length) return { path: pick(hits), note };
  // 2. alle markanten Teile im Namen und gleiche Endung
  if (tokens.length) {
    hits = all.filter((it) => it.name.toLowerCase().endsWith(ext) && tokens.every((t) => norm(it.name).includes(t)));
    if (hits.length === 1) return { path: hits[0].path, note };
  }
  // 3. genau eine Datei mit gleicher Größe und Endung
  if (hint.size) {
    hits = all.filter((it) => it.size === hint.size && it.name.toLowerCase().endsWith(ext));
    if (hits.length === 1) return { path: hits[0].path, note };
  }
  const here = all.filter((it) => it.path.slice(0, it.path.lastIndexOf("/")).normalize("NFC") === sameDir).map((it) => it.name);
  return { path: null, note: note || (here.length ? ` Im Ordner liegen: ${here.slice(0, 5).join(", ")}${here.length > 5 ? " …" : ""}.` : " Der Ordner ist leer.") };
}

// Löschen: HiDrive meldet bei manchen Namen (&, „–“) Erfolg oder 404, löscht aber nicht.
// Darum die Datei im Ordner suchen, mit der Adresse löschen, die HiDrive selbst liefert,
// und danach im Ordner nachsehen, ob sie wirklich weg ist.
async function deleteFile(l: Login, path: string, root = "") {
  const tries: string[] = [];
  const norm = (n: string) => fixAmp(n).normalize("NFC").toLowerCase();
  const want = norm(path.split("/").pop()!);
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
  const find = async (dir: string) => {
    try { return (await listDir(l, dir)).find((it: Any) => !it.dir && norm(it.name) === want) || null; }
    catch { return null; }   // Ordner gibt es nicht (mehr)
  };
  // 1. im gespeicherten Ordner, 2. sonst irgendwo im Archiv (nur bei genau einem Treffer)
  let hit: Any = await find(dirOf(path));
  if (!hit && root) {
    const all: Any[] = [];
    const walk = async (dir: string, depth: number) => {
      for (const it of await listDir(l, dir)) {
        if (it.dir) { if (depth < 2) await walk(it.path, depth + 1); }
        else if (norm(it.name) === want) all.push(it);
      }
    };
    try { await walk(root, 0); } catch { /* egal */ }
    if (all.length === 1) hit = all[0];
  }
  if (!hit) return { deleted: false, missing: true };
  const a = davUrl(hit.path);
  const urls = [...new Set([hit.url, a, a.replace(/%(26|2B|2C|3B|3D|40|24|21|27|28|29)/gi, (m) => decodeURIComponent(m)), davUrl(hit.path.normalize("NFD"))].filter(Boolean))];
  for (const u of urls) {
    const res = await fetch(u, { method: "DELETE", headers: { Authorization: basic(l) } });
    await res.body?.cancel();
    tries.push(String(res.status));
    if (res.status === 401 || res.status === 403) throw davError(res, "dem Löschen");
    if (!res.ok) continue;
    if (!(await find(dirOf(hit.path)))) return { deleted: true };
    await new Promise((r) => setTimeout(r, 1500));   // HiDrive braucht manchmal einen Moment
    if (!(await find(dirOf(hit.path)))) return { deleted: true };
  }
  throw new UserError(`HiDrive hat die Datei „${hit.name}“ nicht gelöscht (${tries.join(", ")}).`, 502);
}

// Verschieben/Umbenennen – mit Ausweichwegen, weil HiDrive bei manchen Namen
// (z. B. mit Umlauten oder „–“) das Ziel im MOVE-Befehl nicht versteht
async function moveFile(l: Login, src: string, target: string, category: string) {
  const tries: string[] = [];
  const attempt = async (dest: string, label: string) => {
    const res = await dav(l, "MOVE", src, { headers: { Destination: dest, Overwrite: "F" } });
    await res.body?.cancel();
    tries.push(`${label} ${res.status}`);
    if (res.status === 201 || res.status === 204) return true;
    // Manche Server melden einen ungewohnten Status, obwohl verschoben wurde – nachsehen
    if (!(await exists(l, src)) && (await exists(l, target))) return true;
    if (res.status === 401 || res.status === 507) throw davError(res, "dem Verschieben");
    return false;
  };
  if (await attempt(davUrl(target), "A")) return;
  if (await attempt(new URL(davUrl(target)).pathname, "B")) return;
  if (target.normalize("NFD") !== target && await attempt(davUrl(target.normalize("NFD")), "C")) return;
  // „&“, „+“, „,“ usw. im Ziel unkodiert lassen (in Pfaden erlaubt) – manche Server stolpern über %26
  const relaxed = davUrl(target).replace(/%(26|2B|2C|3B|3D|40|24|21|27|28|29)/gi, (m) => decodeURIComponent(m));
  if (relaxed !== davUrl(target) && await attempt(relaxed, "D")) return;

  // Ausweichweg: kopieren (herunterladen + hochladen), prüfen, dann Original löschen
  console.warn("MOVE klappt nicht", tries.join(", "), src, "→", target, "– kopiere stattdessen");
  const get = await dav(l, "GET", src);
  if (!get.ok) { await get.body?.cancel(); throw new UserError(`HiDrive konnte die Datei nicht nach „${category}“ verschieben (${tries.join(", ")}; Lesen ${get.status}).`, 502); }
  const len = Number(get.headers.get("content-length") || 0);
  const init: Any = { headers: { "Content-Type": "application/octet-stream" } };
  let body: Any = get.body;
  if (!len || len <= 50 * 1024 * 1024) body = new Uint8Array(await get.arrayBuffer());
  else init.duplex = "half";
  const put = await dav(l, "PUT", target, { ...init, body });
  await put.body?.cancel();
  tries.push(`PUT ${put.status}`);
  if (!(put.status === 201 || put.status === 204 || put.ok) || !(await exists(l, target))) {
    throw new UserError(`HiDrive konnte die Datei nicht nach „${category}“ verschieben (${tries.join(", ")}). Die Datei selbst ist unverändert vorhanden.`, 502);
  }
  // Original weg – sonst taucht es beim nächsten „Aus HiDrive übernehmen“ wieder auf
  try { await deleteFile(l, src); }
  catch (err) { console.warn("Original nach dem Kopieren nicht gelöscht:", (err as Error).message, src); }
}

// Datei passend zu Kategorie (Ordner) und ggf. Titel/Datum (Dateiname) ablegen
async function actionPlace(admin: Any, userId: string, body: Any, rename: boolean) {
  const { doc, hid } = await visibleDoc(admin, userId, String(body.doc_id || ""));
  const category = cleanName(String(body.category ?? doc.category) || "Sonstiges", 60);
  const acc = await account(admin, hid);
  const root = acc.root_path.replace(/\/+$/, "");
  const update: Any = { category };
  if ("title" in body) update.title = fixAmp(String(body.title || doc.title).trim().slice(0, 200) || doc.title);
  else if (/&amp;/.test(doc.title || "")) update.title = fixAmp(doc.title);
  if ("doc_date" in body) update.doc_date = body.doc_date || null;
  // nur Dateien im Archiv-Ordner anfassen
  if (doc.file_path.startsWith(root + "/")) {
    const dir = `${root}/${category}`;
    let src = doc.file_path;
    let curDir = src.slice(0, src.lastIndexOf("/"));
    let curName = src.split("/").pop();
    // Rezepte ohne Datum im Namen („Lasagne Bolognese.pdf“)
    const date = /rezept/i.test(category) ? null : ("doc_date" in update ? update.doc_date : doc.doc_date);
    let name = rename ? fileNameFor(update.title ?? doc.title, date, curName) : curName;
    // „Name (2).pdf“ gilt als schon passend, wenn „Name.pdf“ gewünscht ist
    const same = (a: string, b: string) => a === b || a.replace(/ \(\d+\)(\.[^.]*)?$/, "$1") === b;
    if (curDir !== dir || !same(curName, name)) {
      const l = await login(admin, hid);
      // Quelle prüfen – ggf. wiederfinden und den Pfad in der Datenbank korrigieren
      const loc = await locate(l, src, root, { size: Number(doc.size) || 0, names: [name, fileNameFor(doc.title, doc.doc_date, curName), fileNameFor(doc.title, null, curName)] });
      const found = loc.path;
      if (!found) {
        throw new UserError(`Die Datei „${curName}“ wurde in HiDrive nicht gefunden – weder unter ${curDir.slice(root.length) || "/"} noch sonst im Archiv-Ordner.${loc.note}`, 404);
      }
      if (found !== src) {
        src = found;
        curDir = src.slice(0, src.lastIndexOf("/"));
        curName = src.split("/").pop();
        update.file_path = src;
        update.file_name = curName;
      }
      dirsKnown.delete(dir);
      await ensureDir(l, dir);
      if (curDir === dir && curName === name) {
        // passt schon (nach dem Wiederfinden)
      } else if (curDir === dir && curName.toLowerCase() === name.toLowerCase()) {
        // nur Groß-/Kleinschreibung anders – direkt umbenennen
      } else {
        name = await freeName(l, dir, name);
      }
      if (!(curDir === dir && curName === name)) {
        const target = `${dir}/${name}`;
        await moveFile(l, src, target, category);
        update.file_path = target;
        update.file_name = name;
      }
    }
  }
  const { error } = await admin.from("archive_docs").update(update).eq("id", doc.id);
  if (error) throw error;
  return { category, path: update.file_path || doc.file_path, file_name: update.file_name || doc.file_name, moved: !!update.file_path };
}

// ---------------------------------------------------------------------
// Bücher (eigener HiDrive-Ordner, Schritt 41)
// ---------------------------------------------------------------------
const BOOK_EXT = /\.(epub|pdf|mobi|azw3?|docx?|txt|rtf|cbz|cbr)$/i;

// Kleiner ZIP-Leser (EPUB ist ein ZIP-Archiv)
function zipIndex(buf: Uint8Array) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("kein ZIP");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const map = new Map<string, { method: number; csize: number; off: number }>();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    map.set(name, { method, csize, off });
    p += 46 + nlen + elen + clen;
  }
  return { map, dv };
}
async function zipRead(buf: Uint8Array, idx: Any, name: string): Promise<Uint8Array | null> {
  const e = idx.map.get(name) || [...idx.map.entries()].find(([k]: Any) => k.toLowerCase() === name.toLowerCase())?.[1];
  if (!e) return null;
  const start = e.off + 30 + idx.dv.getUint16(e.off + 26, true) + idx.dv.getUint16(e.off + 28, true);
  const data = buf.subarray(start, start + e.csize);
  if (e.method === 0) return data;
  if (e.method !== 8) return null;
  const out = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
  return new Uint8Array(out);
}
const xmlTag = (x: string, tag: string) => { const m = x.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i")); return m ? xmlText(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : ""; };
const xmlAll = (x: string, tag: string) => [...x.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gi"))].map((m) => xmlText(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()).filter(Boolean);
const attrOf = (tagStr: string, a: string) => { const m = tagStr.match(new RegExp(`\\s${a}\\s*=\\s*["']([^"']*)["']`, "i")); return m ? xmlText(m[1]) : ""; };

async function readEpub(bytes: Uint8Array) {
  const idx = zipIndex(bytes);
  const cont = await zipRead(bytes, idx, "META-INF/container.xml");
  if (!cont) throw new Error("kein EPUB");
  const opfPath = attrOf((new TextDecoder().decode(cont).match(/<rootfile\b[^>]*>/i) || [""])[0], "full-path");
  const opfRaw = opfPath ? await zipRead(bytes, idx, opfPath) : null;
  if (!opfRaw) throw new Error("kein OPF");
  const opf = new TextDecoder().decode(opfRaw);
  const base = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const metas = [...opf.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  const metaNamed = (n: string) => { const t = metas.find((m) => attrOf(m, "name").toLowerCase() === n); return t ? attrOf(t, "content") : ""; };
  const items = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => ({ id: attrOf(m[0], "id"), href: attrOf(m[0], "href"), type: attrOf(m[0], "media-type"), props: attrOf(m[0], "properties") }));
  // Reihe: Calibre-Angabe oder EPUB 3 „belongs-to-collection“
  let series = metaNamed("calibre:series"), sidx = metaNamed("calibre:series_index");
  if (!series) {
    const coll = opf.match(/<meta[^>]*property=["']belongs-to-collection["'][^>]*>([^<]+)<\/meta>/i);
    if (coll) series = xmlText(coll[1]).trim();
    const pos = opf.match(/<meta[^>]*property=["']group-position["'][^>]*>([^<]+)<\/meta>/i);
    if (pos) sidx = pos[1].trim();
  }
  // Cover
  const coverId = metaNamed("cover");
  let cover = items.find((i) => /cover-image/.test(i.props)) || items.find((i) => i.id === coverId && /^image\//.test(i.type))
    || items.find((i) => /^image\//.test(i.type) && /cover/i.test(i.id + i.href));
  let coverBytes: Uint8Array | null = null, coverType = "";
  if (cover) {
    const path = decodeURIComponent(base + cover.href).replace(/\/\.\//g, "/");
    coverBytes = await zipRead(bytes, idx, path);
    coverType = cover.type || "image/jpeg";
  }
  // Beschreibung ist oft doppelt verpackt (&lt;p&gt;…) – Tags entfernen, Zeichen zurückwandeln
  const desc = xmlText(xmlTag(opf, "dc:description").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return {
    title: xmlTag(opf, "dc:title"),
    author: xmlAll(opf, "dc:creator").slice(0, 4).join(", "),
    series, series_index: sidx && !isNaN(Number(sidx)) ? Number(sidx) : null,
    description: desc.slice(0, 3900), language: xmlTag(opf, "dc:language").slice(0, 20),
    coverBytes, coverType,
  };
}

// „Autor - Titel.pdf“ → { author, title }
function fromFileName(name: string) {
  const base = name.replace(/\.[^.]+$/, "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  const m = base.match(/^(.+?)\s+[-–]\s+(.+)$/);
  return m ? { author: m[1].trim(), title: m[2].trim() } : { author: "", title: base };
}

async function booksRoot(admin: Any, hid: string, l: Login) {
  const { data } = await admin.from("households").select("books_folder").eq("id", hid).maybeSingle();
  const folder = String(data?.books_folder || "Buecher").trim().replace(/\/+$/, "") || "Buecher";
  if (/(^|\/)\.\.(\/|$)/.test(folder)) throw new UserError("Ungültiger Bücher-Ordner.");
  return folder.startsWith("/") ? folder : `/users/${l.user}/${folder}`;
}

async function actionBooksSync(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  const l = await login(admin, m.hid);
  const root = await booksRoot(admin, m.hid, l);
  if (!(await exists(l, root))) throw new UserError(`Der Bücher-Ordner „${root.split("/").pop()}“ wurde in HiDrive nicht gefunden.`, 404);
  const files = (await listDir(l, root)).filter((f) => !f.dir && !f.name.startsWith(".") && BOOK_EXT.test(f.name));
  const { data: rows, error } = await admin.from("books").select("id, path, size, modified, scanned, cover_path").eq("household_id", m.hid);
  if (error) {
    if (/books/.test(error.message || "")) throw new UserError("Bitte zuerst das SQL aus Schritt 41 in Supabase ausführen.", 503);
    throw error;
  }
  const byPath = new Map((rows || []).map((r: Any) => [r.path, r]));
  const seen = new Set(files.map((f) => f.path));
  // entfernte Bücher
  const gone = (rows || []).filter((r: Any) => !seen.has(r.path));
  if (gone.length) {
    await admin.from("books").delete().in("id", gone.map((r: Any) => r.id));
    const covers = gone.map((r: Any) => r.cover_path).filter(Boolean);
    if (covers.length) await admin.storage.from("household-files").remove(covers);
  }
  // neue oder geänderte Bücher
  const fresh: Any[] = [];
  for (const f of files) {
    const r: Any = byPath.get(f.path);
    const changed = r && (Number(r.size) !== Number(f.size) || (f.modified && r.modified && Date.parse(r.modified) !== Date.parse(f.modified)));
    if (r && !changed) continue;
    const ext = (f.name.match(/\.([^.]+)$/) || ["", ""])[1].toLowerCase();
    const guess = fromFileName(f.name);
    fresh.push({ household_id: m.hid, path: f.path, file_name: f.name.slice(0, 255), size: f.size || 0, modified: f.modified,
      format: ext, title: guess.title.slice(0, 300), author: guess.author.slice(0, 300), scanned: ext !== "epub" });
  }
  if (fresh.length) {
    const { error: e2 } = await admin.from("books").upsert(fresh, { onConflict: "household_id,path" });
    if (e2) throw e2;
  }
  // EPUBs in Portionen auslesen (große Bibliotheken: mehrere Durchläufe)
  const { data: todo } = await admin.from("books").select("id, path, size, title, author, cover_path").eq("household_id", m.hid).eq("scanned", false).limit(6);
  const started = Date.now();
  for (const b of todo || []) {
    if (Date.now() - started > 60000) break;
    const upd: Any = { scanned: true };
    try {
      if (Number(b.size) > 80 * 1024 * 1024) throw new Error("zu groß");
      const res = await dav(l, "GET", b.path);
      if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
      const meta = await readEpub(new Uint8Array(await res.arrayBuffer()));
      if (meta.title) upd.title = meta.title.slice(0, 300);
      if (meta.author) upd.author = meta.author.slice(0, 300);
      upd.series = (meta.series || "").slice(0, 200);
      upd.series_index = meta.series_index;
      upd.description = meta.description || "";
      upd.language = meta.language || "";
      if (meta.coverBytes && meta.coverBytes.length < 5 * 1024 * 1024) {
        const ext = /png/.test(meta.coverType) ? "png" : /webp/.test(meta.coverType) ? "webp" : /gif/.test(meta.coverType) ? "gif" : "jpg";
        const cp = `${m.hid}/books/${b.id}.${ext}`;
        const up = await admin.storage.from("household-files").upload(cp, meta.coverBytes, { contentType: meta.coverType || "image/jpeg", upsert: true });
        if (!up.error) upd.cover_path = cp;
        else console.warn("Cover:", up.error);
      }
    } catch (err) {
      console.warn("EPUB lesen", b.path, err);
    }
    await admin.from("books").update(upd).eq("id", b.id);
  }
  const { count } = await admin.from("books").select("id", { count: "exact", head: true }).eq("household_id", m.hid).eq("scanned", false);
  return { folder: root, total: files.length, pending: count || 0, removed: gone.length, added: fresh.length };
}

async function actionBookFetch(admin: Any, userId: string, body: Any) {
  const m = await membership(admin, userId);
  const { data: b } = await admin.from("books").select("path, file_name, format").eq("id", String(body.book_id || "")).eq("household_id", m.hid).maybeSingle();
  if (!b) throw new UserError("Buch nicht gefunden.", 404);
  const l = await login(admin, m.hid);
  const res = await dav(l, "GET", b.path);
  if (!res.ok) { await res.body?.cancel(); throw davError(res, "dem Laden des Buchs"); }
  return new Response(res.body, { status: 200, headers: { ...CORS, "Content-Type": res.headers.get("content-type") || "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(b.file_name)}`, "Cache-Control": "private, no-store" } });
}

// ---------------------------------------------------------------------
// Wiki-Anhänge in HiDrive: /users/<user>/Wiki/<Seitentitel>/<Datei>
// In der Datenbank (wiki_files.path, <img data-path>) steht „hd:<Pfad>“.
// ---------------------------------------------------------------------
const WIKI_FOLDER = "Wiki";
const HD = "hd:";
const wikiRoot = (l: Login) => `/users/${l.user}/${WIKI_FOLDER}`;

async function wikiPage(admin: Any, userId: string, pageId: string) {
  const m = await membership(admin, userId);
  const { data: p } = await admin.from("wiki_pages").select("id, household_id, title, is_private, created_by")
    .eq("id", pageId).eq("household_id", m.hid).maybeSingle();
  if (!p || (p.is_private && p.created_by !== userId)) throw new UserError("Wiki-Seite nicht gefunden.", 404);
  return { page: p, m };
}

// Darf dieser Benutzer die Datei sehen? Sie muss zu einer sichtbaren Seite gehören.
async function wikiAllowed(admin: Any, userId: string, ref: string) {
  const m = await membership(admin, userId);
  const visible = (p: Any) => p && p.household_id === m.hid && (!p.is_private || p.created_by === userId);
  const { data: f } = await admin.from("wiki_files").select("id, page_id, name, mime").eq("path", ref).maybeSingle();
  if (f) {
    const { data: p } = await admin.from("wiki_pages").select("household_id, is_private, created_by").eq("id", f.page_id).maybeSingle();
    if (visible(p)) return { m, file: f };
  }
  const like = ref.replace(/[\\%_]/g, (c) => "\\" + c);
  const { data: pages } = await admin.from("wiki_pages").select("household_id, is_private, created_by")
    .eq("household_id", m.hid).like("content_html", `%${like}%`).limit(20);
  if ((pages || []).some(visible)) return { m, file: null };
  throw new UserError("Datei nicht gefunden.", 404);
}

// Ohne HTML-Sonderzeichen, damit der Pfad im Seitentext genau so steht
const wikiName = (s: string, max: number) => cleanName(String(s || "").replace(/&/g, "+").replace(/[<>"'`]+/g, "-"), max);

async function wikiPut(l: Login, title: string, wanted: string, body: Any, init: Any = {}) {
  const dir = `${wikiRoot(l)}/${wikiName(title, 80)}`;
  await ensureDir(l, dir);
  const name = await freeName(l, dir, wikiName(wanted, 150));
  const res = await dav(l, "PUT", `${dir}/${name}`, { headers: { "Content-Type": "application/octet-stream" }, ...init, body });
  await res.body?.cancel();
  if (!(res.status === 201 || res.status === 204 || res.ok)) throw davError(res, "dem Hochladen");
  return { path: HD + `${dir}/${name}`, name };
}

async function actionWikiUpload(admin: Any, userId: string, req: Request) {
  const { page, m } = await wikiPage(admin, userId, String(req.headers.get("x-pp-page") || ""));
  const l = await login(admin, m.hid);
  if (!req.body) throw new UserError("Keine Datei übertragen.");
  const wanted = decodeURIComponent(req.headers.get("x-pp-name") || "") || "Datei";
  const len = Number(req.headers.get("content-length") || 0);
  if (len > 50 * 1024 * 1024) throw new UserError("Die Datei ist größer als 50 MB.");
  const bytes = new Uint8Array(await req.arrayBuffer());
  const r = await wikiPut(l, page.title, wanted, bytes);
  return { ...r, size: bytes.length };
}

async function actionWikiFetch(admin: Any, userId: string, body: Any) {
  const ref = String(body.path || "");
  if (!ref.startsWith(HD)) throw new UserError("Ungültiger Pfad.");
  const { m, file } = await wikiAllowed(admin, userId, ref);
  const l = await login(admin, m.hid);
  const path = ref.slice(HD.length);
  if (!path.startsWith(wikiRoot(l) + "/") || /(^|\/)\.\.(\/|$)/.test(path)) throw new UserError("Ungültiger Pfad.");
  const res = await dav(l, "GET", path);
  if (!res.ok) { await res.body?.cancel(); throw davError(res, "dem Öffnen"); }
  const name = (file && file.name) || path.split("/").pop() || "datei";
  return new Response(res.body, { status: 200, headers: { ...CORS,
    "Content-Type": (file && file.mime) || res.headers.get("content-type") || "application/octet-stream",
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "private, max-age=3600" } });
}

// Anhang löschen (Eintrag + Datei)
async function actionWikiDelete(admin: Any, userId: string, body: Any) {
  const m = await membership(admin, userId);
  const { data: f } = await admin.from("wiki_files").select("id, page_id, path").eq("id", String(body.file_id || "")).eq("household_id", m.hid).maybeSingle();
  if (!f) throw new UserError("Anhang nicht gefunden.", 404);
  await wikiPage(admin, userId, f.page_id);
  if (f.path.startsWith(HD)) {
    const l = await login(admin, m.hid);
    await deleteFile(l, f.path.slice(HD.length));
  } else {
    await admin.storage.from("wiki-files").remove([f.path]);
  }
  await admin.from("wiki_files").delete().eq("id", f.id);
  return { deleted: true };
}

// Vor dem Löschen einer Seite: alle ihre Dateien (Anhänge + Bilder) entfernen
async function actionWikiPageFiles(admin: Any, userId: string, body: Any) {
  const { page, m } = await wikiPage(admin, userId, String(body.page_id || ""));
  const { data: files } = await admin.from("wiki_files").select("path").eq("page_id", page.id);
  const { data: full } = await admin.from("wiki_pages").select("content_html").eq("id", page.id).single();
  const refs = new Set<string>((files || []).map((f: Any) => f.path));
  for (const mm of String(full?.content_html || "").matchAll(/data-path="([^"]+)"/g)) refs.add(xmlText(mm[1]));
  const hd = [...refs].filter((r) => r.startsWith(HD));
  const st = [...refs].filter((r) => !r.startsWith(HD));
  if (hd.length) {
    const l = await login(admin, m.hid);
    for (const r of hd) { try { await deleteFile(l, r.slice(HD.length)); } catch (err) { console.warn("Wiki löschen:", r, (err as Error).message); } }
    // leeren Seitenordner aufräumen
    const dirs = new Set(hd.map((r) => r.slice(HD.length, r.lastIndexOf("/"))));
    for (const d of dirs) {
      try { if (d.startsWith(wikiRoot(l) + "/") && !(await listDir(l, d)).length) { const x = await dav(l, "DELETE", d + "/"); await x.body?.cancel(); dirsKnown.delete(d); } } catch { /* egal */ }
    }
  }
  // alte Dateien in Supabase (Ordner der Seite)
  const folder = `${page.household_id}/${page.id}`;
  const { data: objs } = await admin.storage.from("wiki-files").list(folder, { limit: 1000 });
  const old = new Set([...st, ...(objs || []).map((o: Any) => `${folder}/${o.name}`)]);
  if (old.size) await admin.storage.from("wiki-files").remove([...old]);
  return { removed: hd.length + old.size };
}

// Einmaliger Umzug: Supabase-Speicher → HiDrive (portionsweise, nur Verwaltung)
async function actionWikiMigrate(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  if (!m.owner) throw new UserError("Den Umzug startet, wer den Haushalt verwaltet.", 403);
  const l = await login(admin, m.hid);
  const started = Date.now();
  const timeUp = () => Date.now() - started > 90_000;
  const { data: pages } = await admin.from("wiki_pages").select("id, title, content_html").eq("household_id", m.hid);
  const title = new Map((pages || []).map((p: Any) => [p.id, p.title]));
  let moved = 0, failed = 0;
  const errors: string[] = [];
  const get = async (path: string) => {
    const { data, error } = await admin.storage.from("wiki-files").download(path);
    if (error || !data) throw new Error(`nicht im Speicher (${path.split("/").pop()})`);
    return new Uint8Array(await data.arrayBuffer());
  };

  // 1. Anhänge
  const { data: files } = await admin.from("wiki_files").select("id, page_id, path, name").eq("household_id", m.hid).not("path", "like", "hd:%").limit(500);
  for (const f of files || []) {
    if (timeUp()) break;
    try {
      const r = await wikiPut(l, String(title.get(f.page_id) || "Seite"), f.name, await get(f.path));
      const { error } = await admin.from("wiki_files").update({ path: r.path }).eq("id", f.id);
      if (error) throw error;
      await admin.storage.from("wiki-files").remove([f.path]);
      moved++;
    } catch (err) { failed++; errors.push(`${f.name}: ${(err as Error).message}`); }
  }

  // 2. Bilder im Seitentext
  for (const p of pages || []) {
    if (timeUp()) break;
    let html = String(p.content_html || "");
    const refs = [...new Set([...html.matchAll(/data-path="([0-9a-f-]{36}\/[0-9a-f-]{36}\/[^"]+)"/gi)].map((x) => x[1]))];
    if (!refs.length) continue;
    const gone: string[] = [];
    let k = 0;
    for (const ref of refs) {
      if (timeUp()) break;
      try {
        const ext = (ref.match(/\.[a-z0-9]{2,5}$/i) || [".jpg"])[0].toLowerCase();
        const r = await wikiPut(l, p.title, `Bild ${++k}${ext}`, await get(ref));
        html = html.split(`data-path="${ref}"`).join(`data-path="${r.path}"`);
        gone.push(ref);
        moved++;
      } catch (err) { failed++; errors.push(`Bild in „${p.title}“: ${(err as Error).message}`); }
    }
    if (gone.length) {
      const { error } = await admin.from("wiki_pages").update({ content_html: html }).eq("id", p.id);
      if (error) { errors.push(`„${p.title}“: ${error.message}`); continue; }
      await admin.storage.from("wiki-files").remove(gone);
    }
  }

  // Was ist noch übrig?
  const { count } = await admin.from("wiki_files").select("id", { count: "exact", head: true }).eq("household_id", m.hid).not("path", "like", "hd:%");
  const { data: again } = await admin.from("wiki_pages").select("content_html").eq("household_id", m.hid);
  const imgs = (again || []).reduce((n: number, p: Any) => n + new Set([...String(p.content_html || "").matchAll(/data-path="[0-9a-f-]{36}\/[0-9a-f-]{36}\/[^"]+"/gi)].map((x) => x[0])).size, 0);
  return { moved, failed, errors: errors.slice(0, 5), remaining: (count || 0) + imgs, folder: wikiRoot(l) };
}

// Wie viel liegt noch im Supabase-Speicher?
async function actionWikiStatus(admin: Any, userId: string) {
  const m = await membership(admin, userId);
  const { count } = await admin.from("wiki_files").select("id", { count: "exact", head: true }).eq("household_id", m.hid).not("path", "like", "hd:%");
  const { data: pages } = await admin.from("wiki_pages").select("content_html").eq("household_id", m.hid);
  const imgs = (pages || []).reduce((n: number, p: Any) => n + new Set([...String(p.content_html || "").matchAll(/data-path="[0-9a-f-]{36}\/[0-9a-f-]{36}\/[^"]+"/gi)].map((x) => x[0])).size, 0);
  return { old: (count || 0) + imgs, owner: m.owner };
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------
// ---------------------------------------------------------------------
// Mail-Archiv: Original-Mail (.eml) aus HiDrive holen (nur mit Freigabe in mail_access)
// ---------------------------------------------------------------------
async function actionMailFetch(admin: Any, userId: string, body: Any) {
  const id = String(body.id || "");
  if (!id) throw new UserError("Keine Mail angegeben.");
  const m = await membership(admin, userId);
  const { data: acc } = await admin.from("mail_access").select("user_id").eq("user_id", userId).maybeSingle();
  if (!acc) throw new UserError("Kein Zugriff auf das Mail-Archiv.", 403);
  const { data: row, error } = await admin.from("mail_archive").select("*").eq("id", id).maybeSingle();
  if (error) throw new UserError("Mail konnte nicht gelesen werden: " + error.message, 500);
  if (!row) throw new UserError("Die Mail gibt es nicht (mehr).", 404);
  if (row.household_id && row.household_id !== m.hid) throw new UserError("Kein Zugriff auf diese Mail.", 403);
  const l = await login(admin, m.hid);
  let path = fixAmp(String(row.hidrive_path || "")).trim();
  if (!path) throw new UserError("Zu dieser Mail ist keine Datei in HiDrive hinterlegt.", 404);
  if (/(^|\/)\.\.(\/|$)/.test(path)) throw new UserError("Ungültiger Pfad.");
  if (!path.startsWith("/")) path = `/users/${l.user}/${path}`;
  // Das Mail-Archiv liegt ggf. im Heimatordner eines anderen HiDrive-Benutzers
  // (z. B. /users/familiepichowicz/…) – dann dessen Zugang aus den Secrets nehmen.
  const owner = (path.match(/^\/users\/([^/]+)\//) || [])[1] || "";
  let ml: Login = l;
  if (owner && owner !== l.user) {
    const mu = (Deno.env.get("HIDRIVE_MAIL_USER") || "").trim().toLowerCase();
    const mp = Deno.env.get("HIDRIVE_MAIL_PASS") || "";
    if (!mu || !mp) throw new UserError(`Die Mails liegen im HiDrive-Ordner von „${owner}“, das Archiv ist aber als „${l.user}“ verbunden. Bitte in Supabase die Secrets HIDRIVE_MAIL_USER und HIDRIVE_MAIL_PASS (Zugang von „${owner}“) anlegen.`, 409);
    ml = { user: mu, pass: mp };
  }
  const res = await dav(ml, "GET", path);
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 404) throw new UserError("Die Mail-Datei ist in HiDrive nicht mehr vorhanden.", 404);
    throw davError(res, "dem Laden der Mail");
  }
  const fname = encodeURIComponent(path.split("/").pop() || "mail.eml");
  return new Response(res.body, {
    status: 200,
    headers: { ...CORS, "Content-Type": "message/rfc822", "Content-Disposition": `inline; filename*=UTF-8''${fname}`, "Cache-Control": "private, no-store" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);
  try {
    const admin = adminClient();
    const user = await currentUser(admin, req);
    if (req.headers.get("x-pp-action") === "upload") return json(await actionUpload(admin, user.id, req));
    if (req.headers.get("x-pp-action") === "wiki_upload") return json(await actionWikiUpload(admin, user.id, req));
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "status": return json(await actionStatus(admin, user.id));
      case "connect": return json(await actionConnect(admin, user.id, body));
      case "disconnect": return json(await actionDisconnect(admin, user.id));
      case "list": return json(await actionList(admin, user.id, body));
      case "scan": return json(await actionScan(admin, user.id));
      case "fetch": return await actionFetch(admin, user.id, body);
      case "folders": return json(await actionFolders(admin, user.id));
      case "books_sync": return json(await actionBooksSync(admin, user.id));
      case "book_fetch": return await actionBookFetch(admin, user.id, body);
      case "move": return json(await actionPlace(admin, user.id, { doc_id: body.doc_id, category: body.category }, false));
      case "place": return json(await actionPlace(admin, user.id, body, true));
      case "download": return await actionDownload(admin, user.id, body);
      case "mail_fetch": return await actionMailFetch(admin, user.id, body);
      case "delete": return json(await actionDelete(admin, user.id, body));
      case "wiki_fetch": return await actionWikiFetch(admin, user.id, body);
      case "wiki_delete": return json(await actionWikiDelete(admin, user.id, body));
      case "wiki_page_files": return json(await actionWikiPageFiles(admin, user.id, body));
      case "wiki_migrate": return json(await actionWikiMigrate(admin, user.id));
      case "wiki_status": return json(await actionWikiStatus(admin, user.id));
      default: throw new UserError("Unbekannte Aktion.");
    }
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});