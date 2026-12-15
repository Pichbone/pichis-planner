// =====================================================================
// Pichis Planner – Server-Funktion "icloud"
// Spricht per CalDAV mit iCloud. Nur diese Funktion kennt die
// app-spezifischen Passwörter (verschlüsselt in calendar_accounts).
//
// Aktionen (POST, JSON-Body { action, ... }):
//   status      – eigene Verbindung und Kalender
//   connect     – { username, password } verbinden und Kalender einlesen
//   sync        – Kalenderliste neu einlesen
//   disconnect  – Verbindung löschen
//   events      – { start, end } Termine aller sichtbaren Kalender
//   create      – neuen Termin in einem eigenen Kalender anlegen
//   update      – Termin ändern (bei Serien nur Titel, Ort, Notiz)
//   delete      – Termin bzw. ganze Serie löschen
//   add_feed    – Kalender per Link (ICS, z. B. Outlook) abonnieren
//   remove_feed – Abo entfernen
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";
import { XMLParser } from "npm:fast-xml-parser@4.5.0";
import ICAL from "npm:ical.js@1.5.0";

const ICLOUD_ROOT = "https://caldav.icloud.com/";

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
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------
// Verschlüsselung (AES-GCM, Schlüssel aus dem Secret ICLOUD_ENC_KEY)
// ---------------------------------------------------------------------

function b64ToBytes(b64: string) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
function bytesToB64(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function getKey() {
  const raw = Deno.env.get("ICLOUD_ENC_KEY");
  if (!raw) throw new UserError("Server-Schlüssel ICLOUD_ENC_KEY fehlt.", 500);
  const bytes = b64ToBytes(raw.trim());
  if (bytes.length !== 32) throw new UserError("ICLOUD_ENC_KEY muss 32 Bytes (Base64) lang sein.", 500);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(text: string) {
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text)));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv);
  all.set(ct, iv.length);
  return bytesToB64(all);
}

async function decrypt(b64: string) {
  const key = await getKey();
  const all = b64ToBytes(b64);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, key, all.slice(12));
  return new TextDecoder().decode(pt);
}

function basicAuth(username: string, password: string) {
  return "Basic " + bytesToB64(new TextEncoder().encode(`${username}:${password}`));
}

// ---------------------------------------------------------------------
// CalDAV
// ---------------------------------------------------------------------

const xml = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
  isArray: (name) => ["response", "propstat", "comp"].includes(name),
});

async function dav(method: string, url: string, auth: string, body: string, depth: "0" | "1") {
  let target = url;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(target, {
      method,
      redirect: "manual",
      headers: {
        Authorization: auth,
        "Content-Type": "application/xml; charset=utf-8",
        Depth: depth,
        "User-Agent": "PichisPlanner/1.0",
      },
      body,
    });
    if ([301, 302, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) break;
      target = new URL(loc, target).toString();
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new UserError("Apple-ID oder app-spezifisches Passwort stimmt nicht.", 401);
    }
    if (!res.ok && res.status !== 207) {
      await res.body?.cancel();
      throw new UserError(`iCloud meldet einen Fehler (${res.status}).`, 502);
    }
    return { text: await res.text(), url: target };
  }
  throw new UserError("Zu viele Weiterleitungen von iCloud.", 502);
}

// Einzelne Termin-Datei lesen/schreiben/löschen (GET, PUT, DELETE)
async function davObject(method: "GET" | "PUT" | "DELETE", url: string, auth: string,
                         opts: { body?: string; ifMatch?: string; ifNoneMatch?: boolean } = {}) {
  let target = url;
  for (let i = 0; i < 5; i++) {
    const headers: Record<string, string> = { Authorization: auth, "User-Agent": "PichisPlanner/1.0" };
    if (opts.body) headers["Content-Type"] = "text/calendar; charset=utf-8";
    if (opts.ifMatch) headers["If-Match"] = opts.ifMatch;
    if (opts.ifNoneMatch) headers["If-None-Match"] = "*";
    const res = await fetch(target, { method, redirect: "manual", headers, body: opts.body });

    if ([301, 302, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) break;
      target = new URL(loc, target).toString();
      continue;
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new UserError("Apple-ID oder app-spezifisches Passwort stimmt nicht.", 401);
    }
    if (res.status === 412) {
      await res.body?.cancel();
      throw new UserError("Der Termin wurde inzwischen woanders geändert. Bitte neu laden und nochmal versuchen.", 409);
    }
    if (res.status === 404 && method === "DELETE") {
      await res.body?.cancel();
      return { text: "", etag: "", url: target };
    }
    if (res.status === 403) {
      await res.body?.cancel();
      throw new UserError("Dieser Kalender erlaubt keine Änderungen.", 403);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new UserError(`iCloud meldet einen Fehler (${res.status}).`, 502);
    }
    return { text: method === "GET" ? await res.text() : (await res.body?.cancel(), ""), etag: res.headers.get("etag") || "", url: target };
  }
  throw new UserError("Zu viele Weiterleitungen von iCloud.", 502);
}

// deno-lint-ignore no-explicit-any
type Any = any;

function responses(text: string): Any[] {
  const doc = xml.parse(text);
  return (doc && doc.multistatus && doc.multistatus.response) || [];
}

function okProp(resp: Any): Any {
  for (const ps of resp?.propstat || []) {
    if (String(ps.status || "").includes(" 200")) return ps.prop || {};
  }
  return {};
}

function textOf(x: Any): string | null {
  if (x === undefined || x === null) return null;
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return textOf(x[0]);
  if (typeof x === "object") {
    if ("href" in x) return textOf(x.href);
    if ("#text" in x) return String(x["#text"]);
  }
  return null;
}

async function discoverHome(auth: string) {
  const r1 = await dav("PROPFIND", ICLOUD_ROOT, auth,
    `<?xml version="1.0" encoding="utf-8"?>
     <d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`, "0");
  const principal = textOf(okProp(responses(r1.text)[0])["current-user-principal"]);
  if (!principal) throw new UserError("iCloud-Konto wurde nicht gefunden.", 502);

  const principalUrl = new URL(principal, r1.url).toString();
  const r2 = await dav("PROPFIND", principalUrl, auth,
    `<?xml version="1.0" encoding="utf-8"?>
     <d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
       <d:prop><c:calendar-home-set/></d:prop>
     </d:propfind>`, "0");
  const home = textOf(okProp(responses(r2.text)[0])["calendar-home-set"]);
  if (!home) throw new UserError("Keine Kalender im iCloud-Konto gefunden.", 502);
  return new URL(home, r2.url).toString();
}

type RemoteCalendar = { href: string; name: string; color: string; read_only: boolean };

async function listCalendars(home: string, auth: string): Promise<RemoteCalendar[]> {
  const r = await dav("PROPFIND", home, auth,
    `<?xml version="1.0" encoding="utf-8"?>
     <d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
       <d:prop>
         <d:displayname/>
         <d:resourcetype/>
         <a:calendar-color/>
         <c:supported-calendar-component-set/>
         <d:current-user-privilege-set/>
       </d:prop>
     </d:propfind>`, "1");

  const out: RemoteCalendar[] = [];
  for (const resp of responses(r.text)) {
    const prop = okProp(resp);
    const rt = prop.resourcetype;
    if (!rt || typeof rt !== "object" || !("calendar" in rt)) continue;

    const comps: Any[] = prop["supported-calendar-component-set"]?.comp || [];
    if (comps.length && !comps.some((c) => String(c["@_name"]).toUpperCase() === "VEVENT")) continue;

    const href = textOf(resp.href);
    if (!href) continue;

    let color = textOf(prop["calendar-color"]) || "#2F5D50";
    if (/^#[0-9a-f]{8}$/i.test(color)) color = color.slice(0, 7);
    if (!/^#[0-9a-f]{6}$/i.test(color)) color = "#2F5D50";

    const priv = JSON.stringify(prop["current-user-privilege-set"] || "");
    const read_only = priv.length > 2 && !/"(write|write-content|all)"/.test(priv);

    out.push({
      href: new URL(href, r.url).toString(),
      name: textOf(prop.displayname) || "Kalender",
      color,
      read_only,
    });
  }
  return out;
}

function caldavTime(d: Date) {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

async function fetchCalendarData(href: string, auth: string, from: Date, to: Date) {
  const r = await dav("REPORT", href, auth,
    `<?xml version="1.0" encoding="utf-8"?>
     <c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
       <d:prop><d:getetag/><c:calendar-data/></d:prop>
       <c:filter>
         <c:comp-filter name="VCALENDAR">
           <c:comp-filter name="VEVENT">
             <c:time-range start="${caldavTime(from)}" end="${caldavTime(to)}"/>
           </c:comp-filter>
         </c:comp-filter>
       </c:filter>
     </c:calendar-query>`, "1");

  const out: { href: string; etag: string; ics: string }[] = [];
  for (const resp of responses(r.text)) {
    const prop = okProp(resp);
    const ics = textOf(prop["calendar-data"]);
    if (!ics) continue;
    out.push({
      href: new URL(textOf(resp.href) || "", r.url).toString(),
      etag: textOf(prop.getetag) || "",
      ics,
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// Termine aus iCalendar-Daten lesen (inkl. Serien und Ausnahmen)
// ---------------------------------------------------------------------

type OutEvent = {
  uid: string;
  occurrence: string | null;
  title: string;
  location: string;
  notes: string;
  all_day: boolean;
  start: string;
  end: string;
  recurring: boolean;
  alarm: number | null;   // Minuten vor Beginn (ganztägig: 0 = am Tag 9 Uhr, 1440 = Vortag 9 Uhr)
};

function alarmOf(ev: Any): number | null {
  try {
    const comp = ev.component || ev;
    const valarm = comp.getFirstSubcomponent("valarm");
    if (!valarm) return null;
    const trig = valarm.getFirstPropertyValue("trigger");
    if (!trig || typeof trig.toSeconds !== "function") return null;
    const secs = trig.toSeconds();
    const allDay = ev.startDate && ev.startDate.isDate;
    if (allDay) {
      if (secs === 9 * 3600) return 0;
      if (secs === -15 * 3600) return 1440;
      return null;
    }
    return secs <= 0 ? Math.round(-secs / 60) : null;
  } catch {
    return null;
  }
}

function expandIcs(ics: string, from: Date, to: Date): OutEvent[] {
  const out: OutEvent[] = [];
  let comp: Any;
  try {
    comp = new ICAL.Component(ICAL.parse(ics));
  } catch {
    return out;
  }

  for (const tz of comp.getAllSubcomponents("vtimezone")) {
    try { ICAL.TimezoneService.register(tz); } catch { /* bekannte Zeitzone */ }
  }

  const rangeEnd = ICAL.Time.fromJSDate(to, true);

  const vevents: Any[] = comp.getAllSubcomponents("vevent");

  const push = (ev: Any, s: Any, e: Any, recurring: boolean, occurrence: string | null) => {
    if (!s) return;
    const allDay = !!s.isDate;
    let start: string, end: string;
    if (allDay) {
      let eT = e ? e.clone() : s.clone();
      if (eT.compare(s) <= 0) { eT = s.clone(); eT.adjust(1, 0, 0, 0); }
      start = s.toString().slice(0, 10);
      end = eT.toString().slice(0, 10);
      // Ganztägige Termine haben ein reines Datum – mit dem deutschen Kalendertag vergleichen
      const berlinDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
      const firstDay = berlinDay(from);
      const lastDay = berlinDay(new Date(to.getTime() - 1));
      if (end <= firstDay || start > lastDay) return;
    } else {
      const sd = s.toJSDate();
      const ed = e ? e.toJSDate() : sd;
      if (ed <= from || sd >= to) return;
      start = sd.toISOString();
      end = (ed < sd ? sd : ed).toISOString();
    }
    out.push({
      uid: ev.uid || "",
      occurrence,
      title: ev.summary || "(Ohne Titel)",
      location: ev.location || "",
      notes: ev.description || "",
      all_day: allDay,
      start,
      end,
      recurring,
      alarm: alarmOf(ev),
    });
  };

  // Nach UID gruppieren (eine Datei kann viele Termine enthalten, z. B. Outlook-Abos)
  const groups = new Map<string, Any[]>();
  for (const v of vevents) {
    const uid = String(v.getFirstPropertyValue("uid") || crypto.randomUUID());
    if (!groups.has(uid)) groups.set(uid, []);
    groups.get(uid)!.push(v);
  }

  for (const list of groups.values()) {
    const masters = list.filter((v) => !v.hasProperty("recurrence-id"));
    const exceptions = list.filter((v) => v.hasProperty("recurrence-id"));

    try {
      if (!masters.length) {
        for (const x of exceptions) {
          const ev = new ICAL.Event(x);
          push(ev, ev.startDate, ev.endDate, true, ev.recurrenceId ? ev.recurrenceId.toString() : null);
        }
        continue;
      }

      for (const m of masters) {
        const ev = new ICAL.Event(m);
        if (!ev.isRecurring()) {
          push(ev, ev.startDate, ev.endDate, false, null);
          continue;
        }

        for (const x of exceptions) {
          try { ev.relateException(new ICAL.Event(x)); } catch { /* fremde Ausnahme */ }
        }

        const it = ev.iterator();
        let next: Any;
        let guard = 0;
        while ((next = it.next()) && guard++ < 50000) {
          if (next.compare(rangeEnd) >= 0) break;
          const det = ev.getOccurrenceDetails(next);
          push(det.item, det.startDate, det.endDate, true, next.toString());
        }
      }
    } catch (err) {
      console.warn("Termin übersprungen:", (err as Error).message);
    }
  }
  return out;
}

// ---------------------------------------------------------------------
// Abonnierte Kalender (ICS-Links, z. B. aus Outlook veröffentlicht)
// ---------------------------------------------------------------------

const feedCache = new Map<string, { text: string; at: number }>();

function normalizeFeedUrl(raw: string) {
  let s = String(raw || "").trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:/i, "https:");
  let u: URL;
  try { u = new URL(s); } catch { throw new UserError("Das ist kein gültiger Link."); }
  if (!/^https?:$/.test(u.protocol)) throw new UserError("Der Link muss mit https:// oder webcal:// beginnen.");
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.includes(":")) {
    throw new UserError("Dieser Link kann nicht geladen werden.");
  }
  return u.toString();
}

async function fetchFeed(url: string, fresh = false) {
  const cached = feedCache.get(url);
  if (!fresh && cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.text;

  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "PichisPlanner/1.0", Accept: "text/calendar, */*" },
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 404 || res.status === 410) throw new UserError("Der Kalender-Link ist nicht mehr gültig (Fehler 404).", 502);
    throw new UserError(`Der Kalender-Link antwortet mit Fehler ${res.status}.`, 502);
  }
  const text = await res.text();
  if (text.length > 20_000_000) throw new UserError("Der Kalender ist zu groß.", 502);
  if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) throw new UserError("Unter diesem Link liegt kein Kalender (ICS).", 502);
  feedCache.set(url, { text, at: Date.now() });
  return text;
}

// ---------------------------------------------------------------------
// Datenbank-Hilfen
// ---------------------------------------------------------------------

function adminClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );
}

async function currentUser(req: Request) {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const { data, error } = await adminClient().auth.getUser(token);
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

async function syncCalendarRows(admin: Any, accountId: string, userId: string, remote: RemoteCalendar[]) {
  const { data: existing, error } = await admin.from("calendars")
    .select("id, href").eq("account_id", accountId);
  if (error) throw error;

  const byHref = new Map((existing || []).map((c: Any) => [c.href, c]));
  const remoteHrefs = new Set(remote.map((c) => c.href));

  for (const c of remote) {
    const row: Any = byHref.get(c.href);
    if (row) {
      await admin.from("calendars").update({ name: c.name, read_only: c.read_only }).eq("id", row.id);
    } else {
      await admin.from("calendars").insert({
        account_id: accountId, user_id: userId, href: c.href,
        name: c.name, color: c.color, read_only: c.read_only,
      });
    }
  }
  const gone = (existing || []).filter((c: Any) => !remoteHrefs.has(c.href)).map((c: Any) => c.id);
  if (gone.length) await admin.from("calendars").delete().in("id", gone);
}

async function ownStatus(admin: Any, userId: string) {
  const { data: acc } = await admin.from("calendar_accounts")
    .select("id, username, status").eq("user_id", userId).maybeSingle();
  let { data: cals, error: calErr } = await admin.from("calendars")
    .select("id, name, color, share_with_household, read_only, kind")
    .eq("user_id", userId).order("name");
  if (calErr && /kind/.test(calErr.message || "")) {
    // Kalender-Abos (Schritt 9) noch nicht eingerichtet
    ({ data: cals } = await admin.from("calendars")
      .select("id, name, color, share_with_household, read_only")
      .eq("user_id", userId).order("name"));
  }
  return {
    connected: !!acc,
    username: acc?.username || null,
    status: acc?.status || null,
    calendars: cals || [],
  };
}

// ---------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------

async function actionConnect(admin: Any, userId: string, body: Any) {
  const username = String(body.username || "").trim();
  const password = String(body.password || "").trim().replace(/\s+/g, "");
  if (!username || !password) throw new UserError("Bitte Apple-ID und app-spezifisches Passwort eingeben.");

  const auth = basicAuth(username, password);
  const home = await discoverHome(auth);
  const remote = await listCalendars(home, auth);
  if (!remote.length) throw new UserError("In diesem iCloud-Konto wurden keine Kalender gefunden.");

  const { data: acc, error } = await admin.from("calendar_accounts").upsert({
    user_id: userId,
    username,
    secret_enc: await encrypt(password),
    calendar_home: home,
    status: "ok",
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id" }).select("id").single();
  if (error) throw error;

  await syncCalendarRows(admin, acc.id, userId, remote);
  return ownStatus(admin, userId);
}

async function actionSync(admin: Any, userId: string) {
  const { data: acc } = await admin.from("calendar_accounts")
    .select("id, username, secret_enc, calendar_home").eq("user_id", userId).maybeSingle();
  if (!acc) throw new UserError("Kein iCloud-Konto verbunden.");
  const auth = basicAuth(acc.username, await decrypt(acc.secret_enc));
  try {
    const remote = await listCalendars(acc.calendar_home, auth);
    await syncCalendarRows(admin, acc.id, userId, remote);
    await admin.from("calendar_accounts").update({ status: "ok" }).eq("id", acc.id);
  } catch (err) {
    if (err instanceof UserError && err.status === 401) {
      await admin.from("calendar_accounts").update({ status: "error" }).eq("id", acc.id);
    }
    throw err;
  }
  return ownStatus(admin, userId);
}

async function actionEvents(admin: Any, userId: string, body: Any) {
  const from = new Date(body.start);
  const to = new Date(body.end);
  if (isNaN(+from) || isNaN(+to) || to <= from) throw new UserError("Ungültiger Zeitraum.");
  if (to.getTime() - from.getTime() > 100 * 86400000) throw new UserError("Zeitraum zu groß (max. 100 Tage).");

  // Wer gehört zu meinen Haushalten?
  const { data: myHh } = await admin.from("household_members").select("household_id").eq("user_id", userId);
  const hids = (myHh || []).map((x: Any) => x.household_id);
  let memberIds = [userId];
  if (hids.length) {
    const { data: all } = await admin.from("household_members").select("user_id").in("household_id", hids);
    memberIds = [...new Set([userId, ...(all || []).map((x: Any) => x.user_id)])];
  }

  let { data: cals, error } = await admin.from("calendars")
    .select("id, account_id, user_id, href, name, color, share_with_household, read_only, kind")
    .in("user_id", memberIds);
  if (error && /kind/.test(error.message || "")) {
    // Kalender-Abos (Schritt 9) noch nicht eingerichtet
    ({ data: cals, error } = await admin.from("calendars")
      .select("id, account_id, user_id, href, name, color, share_with_household, read_only")
      .in("user_id", memberIds));
  }
  if (error) throw error;

  // Termine aus nicht freigegebenen Kalendern, zu denen ich eingeladen wurde
  const invited = new Map<string, Set<string>>();
  if (hids.length) {
    const { data: metas } = await admin.from("event_meta")
      .select("calendar_id, uid").in("household_id", hids).contains("member_ids", [userId]);
    for (const m of metas || []) {
      if (!invited.has(m.calendar_id)) invited.set(m.calendar_id, new Set());
      invited.get(m.calendar_id)!.add(m.uid);
    }
  }

  const visible = (cals || []).filter((c: Any) =>
    c.user_id === userId || c.share_with_household || invited.has(c.id));
  if (!visible.length) return { events: [], errors: [] };

  const accountIds = [...new Set(visible.filter((c: Any) => c.account_id).map((c: Any) => c.account_id))];
  const { data: accounts } = await admin.from("calendar_accounts")
    .select("id, user_id, username, secret_enc, status").in("id", accountIds);
  const authByAccount = new Map<string, string>();
  for (const a of accounts || []) {
    try { authByAccount.set(a.id, basicAuth(a.username, await decrypt(a.secret_enc))); } catch { /* übersprungen */ }
  }

  const events: Any[] = [];
  const errors: Any[] = [];
  const failedAccounts = new Set<string>();

  await Promise.all(visible.map(async (cal: Any) => {
    const isFeed = cal.kind === "ics";
    const auth = isFeed ? "" : authByAccount.get(cal.account_id);
    if (!isFeed && !auth) return;
    const onlyUids = (cal.user_id === userId || cal.share_with_household) ? null : invited.get(cal.id);
    try {
      const objects = isFeed
        ? [{ href: "", etag: "", ics: await fetchFeed(cal.href, !!body.fresh) }]
        : await fetchCalendarData(cal.href, auth!, from, to);
      for (const obj of objects) {
        for (const ev of expandIcs(obj.ics, from, to)) {
          if (onlyUids && !onlyUids.has(ev.uid)) continue;
          events.push({
            ...ev,
            id: `${cal.id}|${ev.uid}|${ev.occurrence || ""}`,
            calendar_id: cal.id,
            calendar_name: cal.name,
            calendar_color: cal.color,
            owner_id: cal.user_id,
            read_only: isFeed || cal.read_only || cal.user_id !== userId,
            href: obj.href,
            etag: obj.etag,
          });
        }
      }
    } catch (err) {
      const status = err instanceof UserError ? err.status : 500;
      if (status === 401 && !isFeed) failedAccounts.add(cal.account_id);
      errors.push({ calendar_id: cal.id, owner_id: cal.user_id, message: (err as Error).message });
    }
  }));

  if (failedAccounts.size) {
    await admin.from("calendar_accounts").update({ status: "error" }).in("id", [...failedAccounts]);
  }
  const okAccounts = accountIds.filter((id) => !failedAccounts.has(id as string));
  const stale = (accounts || []).filter((a: Any) => a.status === "error" && okAccounts.includes(a.id)).map((a: Any) => a.id);
  if (stale.length) await admin.from("calendar_accounts").update({ status: "ok" }).in("id", stale);

  return { events, errors };
}

// ---------------------------------------------------------------------
// Termine anlegen, ändern, löschen
// ---------------------------------------------------------------------

const BERLIN_VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Berlin",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "TZNAME:CEST",
  "DTSTART:19700329T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "TZNAME:CET",
  "DTSTART:19701025T030000",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
].join("\r\n");

const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_TIME = /^\d{2}:\d{2}$/;
const REPEAT_FREQ: Record<string, string> = {
  daily: "FREQ=DAILY",
  weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",   // nur werktags (Mo–Fr)
  weekly: "FREQ=WEEKLY",
  monthly: "FREQ=MONTHLY",
  yearly: "FREQ=YEARLY",
};

// Serie mit festen Wochentagen muss an einem dieser Tage beginnen
// (der erste Termin zählt im Kalender sonst immer mit)
const RR_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];   // Index = getUTCDay()
function shiftToDays(f: Any, days: string[]) {
  let add = 0;
  const d = new Date(f.start_date + "T12:00:00Z");
  while (add < 7 && !days.includes(RR_DAYS[d.getUTCDay()])) { d.setUTCDate(d.getUTCDate() + 1); add++; }
  if (!add || add >= 7) return;
  const shift = (iso: string) => {
    const x = new Date(iso + "T12:00:00Z");
    x.setUTCDate(x.getUTCDate() + add);
    return x.toISOString().slice(0, 10);
  };
  f.start_date = shift(f.start_date);
  f.end_date = shift(f.end_date);
}
function shiftToWeekday(f: Any) { shiftToDays(f, ["MO", "TU", "WE", "TH", "FR"]); }

// Ende eines Tages in einer Zeitzone als UTC-Zeitpunkt (für UNTIL)
function utcEndOfDay(dateIso: string, tz: string) {
  const [y, m, d] = dateIso.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 23, 59, 59);
  let offset = 0;
  try {
    const p: Record<string, string> = {};
    for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(guess))) p[x.type] = x.value;
    offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - guess;
  } catch { /* UTC */ }
  return new Date(guess - offset).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

// Benutzerdefinierte Wiederholung aus der App prüfen und vervollständigen
function buildRRule(raw: string, f: EventInput) {
  const parts: Record<string, string> = {};
  for (const kv of String(raw).toUpperCase().split(";")) {
    if (!kv) continue;
    const [k, v] = kv.split("=");
    if (!k || v === undefined || parts[k] !== undefined) throw new UserError("Ungültige Wiederholung.");
    parts[k] = v;
  }
  for (const k of Object.keys(parts)) {
    if (!["FREQ", "INTERVAL", "BYDAY", "UNTIL", "COUNT"].includes(k)) throw new UserError("Ungültige Wiederholung.");
  }
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(parts.FREQ)) throw new UserError("Ungültige Wiederholung.");
  const out = ["FREQ=" + parts.FREQ];
  if (parts.INTERVAL !== undefined) {
    const n = Number(parts.INTERVAL);
    if (!Number.isInteger(n) || n < 1 || n > 999) throw new UserError("Ungültiger Abstand der Wiederholung.");
    if (n > 1) out.push("INTERVAL=" + n);
  }
  if (parts.BYDAY !== undefined) {
    const list = parts.BYDAY.split(",");
    const plain = list.every((x) => /^(MO|TU|WE|TH|FR|SA|SU)$/.test(x));
    const nth = list.length === 1 && /^(-1|[1-5])(MO|TU|WE|TH|FR|SA|SU)$/.test(list[0]);
    if (!(plain && parts.FREQ === "WEEKLY") && !(nth && parts.FREQ === "MONTHLY")) throw new UserError("Ungültige Wochentage.");
    out.push("BYDAY=" + [...new Set(list)].join(","));
    if (plain) shiftToDays(f, list);
  }
  if (parts.UNTIL !== undefined && parts.COUNT !== undefined) throw new UserError("Bitte entweder ein Enddatum oder eine Anzahl wählen.");
  if (parts.UNTIL !== undefined) {
    if (!/^\d{8}$/.test(parts.UNTIL)) throw new UserError("Ungültiges Enddatum.");
    const iso = `${parts.UNTIL.slice(0, 4)}-${parts.UNTIL.slice(4, 6)}-${parts.UNTIL.slice(6, 8)}`;
    if (iso < f.start_date) throw new UserError("Das Ende der Wiederholung liegt vor dem ersten Termin.");
    out.push("UNTIL=" + (f.all_day ? parts.UNTIL : utcEndOfDay(iso, f.tz)));
  }
  if (parts.COUNT !== undefined) {
    const n = Number(parts.COUNT);
    if (!Number.isInteger(n) || n < 1 || n > 999) throw new UserError("Ungültige Anzahl.");
    out.push("COUNT=" + n);
  }
  return out.join(";");
}

type EventInput = {
  title: string;
  location: string;
  notes: string;
  all_day: boolean;
  start_date: string;
  end_date: string;   // bei ganztägig: letzter Tag (einschließlich)
  start_time: string;
  end_time: string;
  tz: string;
  repeat: string;
  rrule: string;      // benutzerdefinierte Wiederholung (optional)
  alarm: string;      // "keep", "none" oder Minuten vorher
};

const ALARM_VALUES = ["keep", "none", "0", "5", "10", "15", "30", "60", "120", "1440", "2880"];

function readEventInput(body: Any): EventInput {
  const f: EventInput = {
    title: String(body.title || "").trim().slice(0, 200),
    location: String(body.location || "").trim().slice(0, 300),
    notes: String(body.notes || "").trim().slice(0, 5000),
    all_day: !!body.all_day,
    start_date: String(body.start_date || ""),
    end_date: String(body.end_date || body.start_date || ""),
    start_time: String(body.start_time || ""),
    end_time: String(body.end_time || ""),
    tz: String(body.tz || "Europe/Berlin"),
    repeat: String(body.repeat || "none"),
    rrule: String(body.rrule || "").slice(0, 200),
    alarm: ALARM_VALUES.includes(String(body.alarm)) ? String(body.alarm) : "keep",
  };
  if (!f.title) throw new UserError("Bitte einen Titel eingeben.");
  if (!RE_DATE.test(f.start_date) || !RE_DATE.test(f.end_date)) throw new UserError("Ungültiges Datum.");
  if (f.all_day) {
    if (f.end_date < f.start_date) throw new UserError("Das Ende liegt vor dem Beginn.");
  } else {
    if (!RE_TIME.test(f.start_time) || !RE_TIME.test(f.end_time)) throw new UserError("Ungültige Uhrzeit.");
    if (`${f.end_date}T${f.end_time}` <= `${f.start_date}T${f.start_time}`) throw new UserError("Das Ende muss nach dem Beginn liegen.");
  }
  if (!/^[A-Za-z_]+(\/[A-Za-z_+-]+)*$/.test(f.tz)) f.tz = "Europe/Berlin";
  return f;
}

function nextDay(iso: string) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function setText(ev: Any, name: string, value: string) {
  ev.removeAllProperties(name);
  if (value) ev.addPropertyWithValue(name, value);
}

function setTimes(vcal: Any, ev: Any, f: EventInput) {
  ev.removeAllProperties("dtstart");
  ev.removeAllProperties("dtend");
  ev.removeAllProperties("duration");

  if (f.all_day) {
    ev.addPropertyWithValue("dtstart", ICAL.Time.fromDateString(f.start_date));
    ev.addPropertyWithValue("dtend", ICAL.Time.fromDateString(nextDay(f.end_date)));
    return;
  }

  const s = ev.addPropertyWithValue("dtstart", ICAL.Time.fromDateTimeString(`${f.start_date}T${f.start_time}:00`));
  const e = ev.addPropertyWithValue("dtend", ICAL.Time.fromDateTimeString(`${f.end_date}T${f.end_time}:00`));
  s.setParameter("tzid", f.tz);
  e.setParameter("tzid", f.tz);

  const hasTz = vcal.getAllSubcomponents("vtimezone").some((tz: Any) => tz.getFirstPropertyValue("tzid") === f.tz);
  if (!hasTz && f.tz === "Europe/Berlin") {
    vcal.addSubcomponent(new ICAL.Component(ICAL.parse(BERLIN_VTIMEZONE)));
  }
}

function setAlarm(ev: Any, f: EventInput) {
  if (f.alarm === "keep") return;
  for (const a of ev.getAllSubcomponents("valarm")) ev.removeSubcomponent(a);
  if (f.alarm === "none") return;

  const minutes = Number(f.alarm);
  let trigger: string;
  if (f.all_day) {
    // Ganztägig: am Tag um 9 Uhr bzw. am Vortag um 9 Uhr
    trigger = minutes >= 1440 ? "-PT15H" : "PT9H";
  } else {
    trigger = minutes === 0 ? "PT0S" : `-PT${minutes}M`;
  }
  const valarm = new ICAL.Component("valarm");
  valarm.addPropertyWithValue("action", "DISPLAY");
  valarm.addPropertyWithValue("description", f.title || "Erinnerung");
  valarm.addPropertyWithValue("trigger", ICAL.Duration.fromString(trigger));
  valarm.addPropertyWithValue("uid", crypto.randomUUID().toUpperCase());
  ev.addSubcomponent(valarm);
}

function touch(ev: Any, isNew: boolean) {
  const now = ICAL.Time.fromJSDate(new Date(), true);
  ev.removeAllProperties("dtstamp");
  ev.addPropertyWithValue("dtstamp", now);
  ev.removeAllProperties("last-modified");
  ev.addPropertyWithValue("last-modified", now);
  if (isNew) {
    ev.addPropertyWithValue("created", now);
    ev.addPropertyWithValue("sequence", 0);
  } else {
    const seq = Number(ev.getFirstPropertyValue("sequence") || 0);
    ev.removeAllProperties("sequence");
    ev.addPropertyWithValue("sequence", seq + 1);
  }
}

async function writableCalendar(admin: Any, userId: string, calendarId: string) {
  const { data: cal } = await admin.from("calendars")
    .select("id, account_id, user_id, href, read_only").eq("id", calendarId).maybeSingle();
  if (!cal || cal.user_id !== userId) {
    throw new UserError("Termine kannst du nur in deinen eigenen Kalendern anlegen und ändern.", 403);
  }
  if (cal.read_only) throw new UserError("Dieser Kalender ist schreibgeschützt.", 403);
  return cal;
}

async function authForAccount(admin: Any, accountId: string) {
  const { data: acc } = await admin.from("calendar_accounts")
    .select("username, secret_enc").eq("id", accountId).maybeSingle();
  if (!acc) throw new UserError("Kein iCloud-Konto verbunden.");
  return basicAuth(acc.username, await decrypt(acc.secret_enc));
}

function checkHref(cal: Any, href: string) {
  const base = new URL(cal.href);
  const target = new URL(String(href || ""));
  // Gleicher Pfad wie der Kalender – Host kann bei iCloud abweichen (pXX-caldav)
  if (!target.hostname.endsWith("icloud.com") || !target.pathname.startsWith(base.pathname)) {
    throw new UserError("Termin gehört nicht zu diesem Kalender.", 400);
  }
  return target.toString();
}

async function actionCreate(admin: Any, userId: string, body: Any) {
  const cal = await writableCalendar(admin, userId, body.calendar_id);
  const auth = await authForAccount(admin, cal.account_id);
  const f = readEventInput(body);

  const uid = crypto.randomUUID().toUpperCase();
  const vcal = new ICAL.Component(["vcalendar", [], []]);
  vcal.addPropertyWithValue("version", "2.0");
  vcal.addPropertyWithValue("prodid", "-//Pichis Planner//DE");
  vcal.addPropertyWithValue("calscale", "GREGORIAN");

  const ev = new ICAL.Component("vevent");
  ev.addPropertyWithValue("uid", uid);
  setText(ev, "summary", f.title);
  setText(ev, "location", f.location);
  setText(ev, "description", f.notes);
  let rule = "";
  if (f.rrule) rule = buildRRule(f.rrule, f);          // verschiebt ggf. den Start auf den ersten passenden Tag
  else if (REPEAT_FREQ[f.repeat]) {
    if (f.repeat === "weekdays") shiftToWeekday(f);
    rule = REPEAT_FREQ[f.repeat];
  }
  setTimes(vcal, ev, f);
  if (rule) ev.addPropertyWithValue("rrule", ICAL.Recur.fromString(rule));
  setAlarm(ev, f);
  touch(ev, true);
  vcal.addSubcomponent(ev);

  const folder = cal.href.endsWith("/") ? cal.href : cal.href + "/";
  const href = new URL(encodeURIComponent(uid) + ".ics", folder).toString();
  const res = await davObject("PUT", href, auth, { body: vcal.toString(), ifNoneMatch: true });
  return { uid, href: res.url, etag: res.etag, calendar_id: cal.id };
}

async function actionUpdate(admin: Any, userId: string, body: Any) {
  const cal = await writableCalendar(admin, userId, body.calendar_id);
  const auth = await authForAccount(admin, cal.account_id);
  const href = checkHref(cal, body.href);
  const f = readEventInput(body);

  const current = await davObject("GET", href, auth);
  const vcal = new ICAL.Component(ICAL.parse(current.text));
  const vevents: Any[] = vcal.getAllSubcomponents("vevent");
  const master = vevents.find((v) => !v.hasProperty("recurrence-id")) || vevents[0];
  if (!master) throw new UserError("Termin nicht gefunden.", 404);

  setText(master, "summary", f.title);
  setText(master, "location", f.location);
  setText(master, "description", f.notes);

  // Bei Serien bleiben die Zeiten unverändert (nur Text wird angepasst)
  const isSeries = master.hasProperty("rrule") || master.hasProperty("rdate");
  if (!isSeries) setTimes(vcal, master, f);
  setAlarm(master, { ...f, all_day: master.getFirstPropertyValue("dtstart")?.isDate ?? f.all_day });
  touch(master, false);

  const res = await davObject("PUT", current.url, auth, {
    body: vcal.toString(),
    ifMatch: body.etag || current.etag || undefined,
  });
  return { uid: master.getFirstPropertyValue("uid"), href: res.url, etag: res.etag, series: isSeries };
}

async function actionAddFeed(admin: Any, userId: string, body: Any) {
  const url = normalizeFeedUrl(body.url);
  const name = String(body.name || "").trim().slice(0, 60) || "Abonnierter Kalender";
  const color = /^#[0-9a-f]{6}$/i.test(String(body.color || "")) ? String(body.color) : "#0F766E";

  const { data: existing } = await admin.from("calendars")
    .select("id").eq("user_id", userId).eq("kind", "ics").eq("href", url).maybeSingle();
  if (existing) throw new UserError("Diesen Kalender hast du schon abonniert.");

  // Prüfen, ob unter dem Link wirklich ein Kalender liegt
  const text = await fetchFeed(url, true);
  const count = (text.match(/BEGIN:VEVENT/g) || []).length;

  const { error } = await admin.from("calendars").insert({
    account_id: null,
    user_id: userId,
    href: url,
    name,
    color,
    share_with_household: body.share !== false,
    read_only: true,
    kind: "ics",
  });
  if (error) throw error;
  return { ...(await ownStatus(admin, userId)), feed_events: count };
}

async function actionRemoveFeed(admin: Any, userId: string, body: Any) {
  const { error } = await admin.from("calendars").delete()
    .eq("id", String(body.calendar_id || "")).eq("user_id", userId).eq("kind", "ics");
  if (error) throw error;
  return ownStatus(admin, userId);
}

async function actionDelete(admin: Any, userId: string, body: Any) {
  const cal = await writableCalendar(admin, userId, body.calendar_id);
  const auth = await authForAccount(admin, cal.account_id);
  const href = checkHref(cal, body.href);
  await davObject("DELETE", href, auth, { ifMatch: body.etag || undefined });
  if (body.uid) {
    await admin.from("event_meta").delete().eq("calendar_id", cal.id).eq("uid", String(body.uid));
  }
  return { deleted: true };
}

// ---------------------------------------------------------------------
// ICS-Datei importieren
//   ics_preview – { ics }  → Termine und Aufgaben der Datei (zum Auswählen)
//   ics_import  – { calendar_id, items: [ics-Teil je Termin] } → in iCloud anlegen
// ---------------------------------------------------------------------

const ICS_MAX = 3 * 1024 * 1024;

// ICAL.Time → Datum und Uhrzeit in Berlin (ganztägig: nur Datum)
function berlinOf(t: Any): { date: string; time: string | null } | null {
  if (!t) return null;
  if (t.isDate) return { date: t.toString().slice(0, 10), time: null };
  const floating = !t.zone || t.zone.tzid === "floating";
  if (floating) {
    const s = t.toString();   // YYYY-MM-DDTHH:MM:SS
    return { date: s.slice(0, 10), time: s.slice(11, 16) };
  }
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(t.toJSDate())) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function textProp(c: Any, name: string, max: number) {
  const v = c.getFirstPropertyValue(name);
  return v == null ? "" : String(v).trim().slice(0, max);
}
function categoriesOf(c: Any) {
  const out: string[] = [];
  for (const p of c.getAllProperties("categories")) for (const v of p.getValues()) {
    const t = String(v).trim();
    if (t && !out.includes(t)) out.push(t.slice(0, 40));
  }
  return out.slice(0, 5);
}
function rruleOf(c: Any) {
  const r = c.getFirstPropertyValue("rrule");
  return r ? String(r.toString()) : "";
}

function actionIcsPreview(body: Any) {
  const ics = String(body.ics || "");
  if (!ics.trim()) throw new UserError("Die Datei ist leer.");
  if (ics.length > ICS_MAX) throw new UserError("Die Datei ist zu groß (höchstens 3 MB).");
  let comp: Any;
  try {
    comp = new ICAL.Component(ICAL.parse(ics));
  } catch {
    throw new UserError("Das ist keine gültige ICS-Kalenderdatei.");
  }
  if (comp.name !== "vcalendar") throw new UserError("Das ist keine gültige ICS-Kalenderdatei.");
  const zones: Any[] = comp.getAllSubcomponents("vtimezone");
  for (const tz of zones) { try { ICAL.TimezoneService.register(tz); } catch { /* bekannt */ } }

  // Termine: nach UID gruppieren (Serie + Ausnahmen gehören zusammen)
  const groups = new Map<string, Any[]>();
  for (const v of comp.getAllSubcomponents("vevent")) {
    const uid = String(v.getFirstPropertyValue("uid") || "pp-" + crypto.randomUUID());
    if (!v.getFirstPropertyValue("uid")) v.addPropertyWithValue("uid", uid);
    if (!groups.has(uid)) groups.set(uid, []);
    groups.get(uid)!.push(v);
  }
  const events: Any[] = [];
  for (const [uid, list] of groups) {
    if (events.length >= 1000) break;
    const master = list.find((v) => !v.hasProperty("recurrence-id")) || list[0];
    try {
      const ev = new ICAL.Event(master);
      const s = berlinOf(ev.startDate);
      if (!s) continue;
      let e = berlinOf(ev.endDate);
      // Ganztägig: Ende ist exklusiv → letzter Tag
      if (ev.startDate.isDate && e) {
        const d = new Date(e.date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1);
        e = { date: d.toISOString().slice(0, 10) < s.date ? s.date : d.toISOString().slice(0, 10), time: null };
      }
      const minutes = !ev.startDate.isDate && ev.endDate
        ? Math.max(0, Math.round((ev.endDate.toJSDate() - ev.startDate.toJSDate()) / 60000)) : null;

      // Eigenständige Datei für genau diesen Termin – ohne Teilnehmer/Organisator,
      // damit iCloud keine Einladungen verschickt
      const out = new ICAL.Component(["vcalendar", [], []]);
      out.addPropertyWithValue("version", "2.0");
      out.addPropertyWithValue("prodid", "-//Pichis Planner//Import//DE");
      out.addPropertyWithValue("calscale", "GREGORIAN");
      const clone = (x: Any) => new ICAL.Component(JSON.parse(JSON.stringify(x.toJSON())));
      for (const tz of zones) out.addSubcomponent(clone(tz));
      for (const v of list) {
        const c = clone(v);
        c.removeAllProperties("attendee");
        c.removeAllProperties("organizer");
        c.removeAllProperties("x-ms-olk-conftype");
        out.addSubcomponent(c);
      }
      const raw = out.toString();
      if (raw.length > 200000) continue;
      events.push({
        uid,
        title: textProp(master, "summary", 200) || "(Ohne Titel)",
        location: textProp(master, "location", 300),
        notes: textProp(master, "description", 2000),
        all_day: !!ev.startDate.isDate,
        start_date: s.date, start_time: s.time,
        end_date: e ? e.date : s.date, end_time: e ? e.time : null,
        minutes,
        rrule: rruleOf(master),
        categories: categoriesOf(master),
        raw,
      });
    } catch (err) {
      console.warn("ICS-Termin übersprungen:", (err as Error).message);
    }
  }

  const todos: Any[] = [];
  for (const t of comp.getAllSubcomponents("vtodo")) {
    if (todos.length >= 1000) break;
    try {
      const status = String(t.getFirstPropertyValue("status") || "").toUpperCase();
      const due = berlinOf(t.getFirstPropertyValue("due")) || berlinOf(t.getFirstPropertyValue("dtstart"));
      const prio = Number(t.getFirstPropertyValue("priority") || 0);
      todos.push({
        uid: String(t.getFirstPropertyValue("uid") || ""),
        title: textProp(t, "summary", 200) || "(Ohne Titel)",
        notes: textProp(t, "description", 2000),
        due_date: due ? due.date : null,
        due_time: due ? due.time : null,
        important: prio >= 1 && prio <= 4,
        done: status === "COMPLETED" || t.hasProperty("completed"),
        rrule: rruleOf(t),
        categories: categoriesOf(t),
      });
    } catch (err) {
      console.warn("ICS-Aufgabe übersprungen:", (err as Error).message);
    }
  }

  const calName = textProp(comp, "x-wr-calname", 100);
  events.sort((a, b) => (a.start_date + (a.start_time || "")).localeCompare(b.start_date + (b.start_time || "")));
  return { name: calName, events, todos };
}

async function actionIcsImport(admin: Any, userId: string, body: Any) {
  const cal = await writableCalendar(admin, userId, body.calendar_id);
  const auth = await authForAccount(admin, cal.account_id);
  const items: string[] = Array.isArray(body.items) ? body.items.slice(0, 30).map(String) : [];
  if (!items.length) throw new UserError("Keine Termine ausgewählt.");
  const folder = cal.href.endsWith("/") ? cal.href : cal.href + "/";
  const result = { created: 0, existing: 0, failed: 0, errors: [] as string[] };

  for (const raw of items) {
    let title = "";
    try {
      if (raw.length > 200000) throw new UserError("Termin zu groß.");
      const vcal = new ICAL.Component(ICAL.parse(raw));
      const evs: Any[] = vcal.getAllSubcomponents("vevent");
      if (!evs.length) throw new UserError("Kein Termin enthalten.");
      const uid = String(evs[0].getFirstPropertyValue("uid") || crypto.randomUUID());
      title = String(evs[0].getFirstPropertyValue("summary") || "");
      for (const ev of evs) {
        ev.removeAllProperties("attendee");
        ev.removeAllProperties("organizer");
        if (!ev.hasProperty("dtstamp")) ev.addPropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
      }
      vcal.removeAllProperties("method");
      const name = uid.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || crypto.randomUUID();
      const href = new URL(name + ".ics", folder).toString();
      await davObject("PUT", href, auth, { body: vcal.toString(), ifNoneMatch: true });
      result.created++;
    } catch (err) {
      const st = (err as Any).status;
      // 409 = Datei gibt es schon (gleiche UID) · 403 = iCloud lehnt ab (meist: Termin schon vorhanden)
      if (st === 409 || st === 403) result.existing++;
      else {
        result.failed++;
        if (result.errors.length < 5) result.errors.push(`${title || "Termin"}: ${(err as Error).message}`.slice(0, 160));
      }
      if (st === 401) throw err;   // Passwort falsch – abbrechen
    }
  }
  return result;
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);

  try {
    const user = await currentUser(req);
    const body = await req.json().catch(() => ({}));
    const admin = adminClient();

    switch (body.action) {
      case "status":
        return json(await ownStatus(admin, user.id));
      case "connect":
        return json(await actionConnect(admin, user.id, body));
      case "sync":
        return json(await actionSync(admin, user.id));
      case "disconnect":
        await admin.from("calendar_accounts").delete().eq("user_id", user.id);
        return json({ connected: false, calendars: [] });
      case "events":
        return json(await actionEvents(admin, user.id, body));
      case "create":
        return json(await actionCreate(admin, user.id, body));
      case "update":
        return json(await actionUpdate(admin, user.id, body));
      case "add_feed":
        return json(await actionAddFeed(admin, user.id, body));
      case "remove_feed":
        return json(await actionRemoveFeed(admin, user.id, body));
      case "delete":
        return json(await actionDelete(admin, user.id, body));
      case "ics_preview":
        return json(actionIcsPreview(body));
      case "ics_import":
        return json(await actionIcsImport(admin, user.id, body));
      default:
        throw new UserError("Unbekannte Aktion.");
    }
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});