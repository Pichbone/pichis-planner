// =====================================================================
// Pichis Planner – Server-Funktion "digest"
// Schickt die tägliche Zusammenfassung (Termine, Aufgaben, Einkaufsliste)
// per E-Mail über das eigene Postfach (SMTP).
//
// Aufrufe:
//   - vom Zeitplan (pg_cron) alle 15 Minuten, mit Header x-digest-secret
//   - aus der App: { action: "test" } schickt sofort eine Testmail
//                  { action: "weekly_test" } schickt sofort den Wochenrückblick (Schritt 52)
//   Der Zeitplan verschickt außerdem die Tagebuch-Erinnerungen (Push).
//
// Benötigte Secrets: ICLOUD_ENC_KEY, SMTP_HOST, SMTP_PORT (465), SMTP_USER,
//                    SMTP_PASS, DIGEST_FROM, DIGEST_CRON_SECRET, optional APP_URL
// "Verify JWT" bei dieser Funktion AUSSCHALTEN (der Zeitplan hat kein Login).
// =====================================================================

// ---- Gemeinsamer Teil (identisch mit der Funktion "icloud") ----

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
// Push-Versand (gleicher Code wie in der Funktion "push")
// ---------------------------------------------------------------------
// Web Push ohne fremde Bibliothek (nur WebCrypto)
// VAPID (RFC 8292) und Verschlüsselung aes128gcm (RFC 8188 / RFC 8291)
// ---------------------------------------------------------------------

const te = new TextEncoder();

function b64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

type VapidKeys = { publicKey: string; privateJwk: JsonWebKey };

// Neues VAPID-Schlüsselpaar erzeugen
async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: b64url(raw), privateJwk };
}

async function vapidHeader(endpoint: string, keys: VapidKeys, subject: string) {
  const aud = new URL(endpoint).origin;
  const header = b64url(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64url(te.encode(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })));
  const key = await crypto.subtle.importKey("jwk", keys.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(`${header}.${payload}`)));
  return `vapid t=${header}.${payload}.${b64url(sig)}, k=${keys.publicKey}`;
}

// Nutzdaten für ein Abo verschlüsseln (aes128gcm)
async function encryptPayload(payload: Uint8Array, p256dh: string, auth: string,
                                     _fixed?: { local: CryptoKeyPair; salt: Uint8Array }) {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);

  const local = _fixed ? _fixed.local
    : await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));

  const keyInfo = concat(te.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdh, keyInfo, 32);

  const salt = _fixed ? _fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plain = concat(payload, new Uint8Array([2]));   // 0x02 = letzter Datensatz
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plain));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

type Subscription = { endpoint: string; p256dh: string; auth: string };

// Eine Mitteilung senden. Rückgabe: HTTP-Status des Push-Dienstes
async function sendPush(sub: Subscription, data: unknown, keys: VapidKeys, subject: string, ttl = 86400) {
  const body = await encryptPayload(te.encode(JSON.stringify(data)), sub.p256dh, sub.auth);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(sub.endpoint, keys, subject),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ttl),
      Urgency: "high",
    },
    body,
  });
  try { await res.body?.cancel(); } catch { /* egal */ }
  return res.status;
}


// =====================================================================
// Tägliche Zusammenfassung
// =====================================================================

const TZ = "Europe/Berlin";

function berlinParts(d: Date) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(d)) p[part.type] = part.value;
  const hour = p.hour === "24" ? "00" : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${hour}:${p.minute}` };
}

function addDaysIso(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Mitternacht in Berlin als exakter Zeitpunkt (Sommer-/Winterzeit beachten)
function berlinMidnight(dateStr: string) {
  for (const off of ["+01:00", "+02:00"]) {
    const d = new Date(`${dateStr}T00:00:00${off}`);
    const bp = berlinParts(d);
    if (bp.date === dateStr && bp.time === "00:00") return d;
  }
  return new Date(`${dateStr}T00:00:00+01:00`);
}

const longDate = (iso: string) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" })
    .format(new Date(iso + "T00:00:00Z"));
const shortDate = (iso: string) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: "UTC", day: "numeric", month: "numeric" })
    .format(new Date(iso + "T00:00:00Z"));
const clock = (d: Date) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(d);

function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

const WASTE: Record<string, [string, string]> = {
  rest: ["⚫", "Restmüll"], bio: ["🟤", "Biotonne"], papier: ["🔵", "Papier"], gelb: ["🟡", "Gelber Sack"], glas: ["🟢", "Glas"],
  sperr: ["🛋️", "Sperrmüll"], gruen: ["🌿", "Grünschnitt"], schadstoff: ["☣️", "Schadstoffe"], sonstig: ["♻️", "Abholung"],
};
const wasteName = (w: Any) => (w.kind === "sonstig" && w.title) ? w.title : (WASTE[w.kind] || WASTE.sonstig)[1];

type Digest = {
  userId: string;
  name: string;
  today: string;
  events: Any[];
  calError: boolean;
  overdue: Any[];
  dueToday: Any[];
  shopping: { list: string; items: Any[] }[];
  media: Any[];
  names: Map<string, string>;
  tags: Map<string, Any>;
  metas: Map<string, Any>;
  birthdays: Any[];
  dinner: Any | null;
  notes: Any[];
  waste: Any[];
  wasteNext: Any[];
  commute: Any | null;
  deadlines: Any[];
  maildocs?: Any[];
  tv?: Any[];
};

// Fristen aus dem Archiv (Schritt 45)
const DEADLINE_KIND: Record<string, string> = { kuendigung: "Kündigen bis", vertragsende: "Vertrag endet", garantie: "Garantie endet", ablauf: "Läuft ab", frist: "Frist" };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
const inDays = (n: number) => n <= 0 ? "heute" : n === 1 ? "morgen" : `in ${n} Tagen`;

// ---------------------------------------------------------------------
// Geburtstage (29. Februar → 28. Februar in Nicht-Schaltjahren)
// ---------------------------------------------------------------------
function bdayOn(b: Any, year: number) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const day = b.birth_month === 2 && b.birth_day === 29 && !leap ? 28 : b.birth_day;
  return `${year}-${String(b.birth_month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Geburtstage, die in 0 … maxDays Tagen anstehen (nur die, die der Benutzer sehen darf)
async function upcomingBirthdays(admin: Any, userId: string, hids: string[], today: string, maxDays: number) {
  if (!hids.length) return [];
  const { data, error } = await admin.from("birthdays")
    .select("id, name, relation, birth_month, birth_day, birth_year, remind_days, is_private, created_by")
    .in("household_id", hids);
  if (error) return [];   // Schritt 18 noch nicht eingespielt
  const out: Any[] = [];
  const y = +today.slice(0, 4);
  for (const b of data || []) {
    if (b.is_private && b.created_by !== userId) continue;
    let date = bdayOn(b, y);
    if (date < today) date = bdayOn(b, y + 1);
    const days = Math.round((Date.parse(date + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
    if (days > maxDays) continue;
    const age = b.birth_year ? +date.slice(0, 4) - b.birth_year : null;
    out.push({ ...b, date, days, age });
  }
  return out.sort((a, b) => a.days - b.days || String(a.name).localeCompare(String(b.name), "de"));
}

async function collectDigest(admin: Any, userId: string, displayName: string, today: string, withCommute = true): Promise<Digest> {
  const { data: hm } = await admin.from("household_members").select("household_id").eq("user_id", userId);
  const hids: string[] = (hm || []).map((x: Any) => x.household_id);

  // Namen der Familienmitglieder
  const names = new Map<string, string>();
  if (hids.length) {
    const { data: mem } = await admin.from("household_members").select("user_id").in("household_id", hids);
    const ids = [...new Set((mem || []).map((m: Any) => m.user_id))];
    const { data: profs } = await admin.from("profiles").select("id, display_name").in("id", ids);
    for (const p of profs || []) names.set(p.id, p.display_name);
  }

  // Termine heute
  let events: Any[] = [];
  let calError = false;
  try {
    const start = berlinMidnight(today);
    const end = berlinMidnight(addDaysIso(today, 1));
    const r = await actionEvents(admin, userId, { start: start.toISOString(), end: end.toISOString() });
    calError = (r.errors || []).length > 0;
    const seen = new Set<string>();
    events = (r.events || []).filter((e: Any) => {
      const key = `${e.uid}|${e.start}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a: Any, b: Any) => {
      if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
      return a.start < b.start ? -1 : 1;
    });
  } catch (err) {
    console.error("Kalender:", err);
    calError = true;
  }

  // Tags und Personen zu den Terminen
  const tags = new Map<string, Any>();
  const metas = new Map<string, Any>();
  if (hids.length) {
    const [{ data: t }, { data: m }] = await Promise.all([
      admin.from("event_tags").select("id, name, color").in("household_id", hids),
      admin.from("event_meta").select("calendar_id, uid, tag_ids, member_ids").in("household_id", hids),
    ]);
    for (const x of t || []) tags.set(x.id, x);
    for (const x of m || []) metas.set(`${x.calendar_id}|${x.uid}`, x);
  }

  // Aufgaben: überfällig und heute (gemeinsame + eigene private)
  let overdue: Any[] = [], dueToday: Any[] = [];
  if (hids.length) {
    const { data: todos } = await admin.from("todos")
      .select("title, due_date, due_time, duration_minutes, priority, assigned_to, is_private, created_by, repeat")
      .in("household_id", hids).eq("is_done", false).lte("due_date", today)
      .order("priority", { ascending: false }).order("due_date", { ascending: true });
    const visible = (todos || []).filter((t: Any) => !t.is_private || t.created_by === userId);
    overdue = visible.filter((t: Any) => t.due_date < today);
    dueToday = visible.filter((t: Any) => t.due_date === today).sort((a: Any, b: Any) => {
      if (a.due_time === b.due_time) return b.priority - a.priority;
      if (!a.due_time) return 1;
      if (!b.due_time) return -1;
      return a.due_time < b.due_time ? -1 : 1;
    });
  }

  // Einkaufsliste
  const shopping: { list: string; items: Any[] }[] = [];
  if (hids.length) {
    const [{ data: lists }, { data: items }] = await Promise.all([
      admin.from("shopping_lists").select("id, name, sort_order").in("household_id", hids).order("sort_order"),
      admin.from("shopping_items").select("list_id, name, quantity").in("household_id", hids)
        .eq("is_done", false).order("created_at"),
    ]);
    for (const l of lists || []) {
      const its = (items || []).filter((i: Any) => i.list_id === l.id);
      if (its.length) shopping.push({ list: l.name, items: its });
    }
  }

  // Medien, die heute erscheinen
  let media: Any[] = [];
  if (hids.length) {
    const { data: m } = await admin.from("media_items")
      .select("type, title, creator, genre, url").in("household_id", hids)
      .eq("release_date", today).eq("is_done", false);
    media = m || [];
  }

  // Geburtstage heute und in den nächsten 7 Tagen
  const birthdays = await upcomingBirthdays(admin, userId, hids, today, 7);

  // Abendessen heute (Essensplan, Schritt 32)
  let dinner: Any = null;
  if (hids.length) {
    const { data: mp, error: mpErr } = await admin.from("meal_plan")
      .select("*, recipes(name, url, ingredients)")
      .in("household_id", hids).eq("day", today);
    // eigenes Gericht (Schritt 40: „Wer isst mit?“) – sonst das für alle
    const mine = (mp || []).filter((x: Any) => !Array.isArray(x.eaters) || !x.eaters.length || x.eaters.includes(userId))
      .sort((a: Any, b: Any) => (a.sort || 0) - (b.sort || 0));
    if (!mpErr && mine[0]) {
      const m = mine[0];
      const name = (m.recipes && m.recipes.name) || m.title;
      if (name) {
        dinner = { name, servings: m.servings, note: m.note || "", url: (m.recipes && m.recipes.url) || "",
          ingredients: String((m.recipes && m.recipes.ingredients) || "").split(/\n/).map((s: string) => s.trim()).filter(Boolean).length };
      }
    }
  }

  // Müllabfuhr an diesem Tag (Schritt 38)
  let waste: Any[] = [], wasteNext: Any[] = [];
  if (hids.length) {
    const { data: wd, error: wdErr } = await admin.from("waste_dates").select("day, kind, title").in("household_id", hids)
      .gte("day", today).lte("day", addDaysIso(today, 21)).order("day");
    if (!wdErr) {
      waste = (wd || []).filter((w: Any) => w.day === today);
      // die nächsten zwei Abholtage danach
      const days = [...new Set((wd || []).filter((w: Any) => w.day > today).map((w: Any) => w.day))].slice(0, 2);
      wasteNext = (wd || []).filter((w: Any) => days.includes(w.day));
    }
  }

  // Fristen aus dem Archiv, deren Erinnerungszeit läuft (Schritt 45)
  let deadlines: Any[] = [];
  if (hids.length) {
    const { data: dl, error: dlErr } = await admin.from("archive_deadlines")
      .select("kind, title, due_date, remind_days, note, archive_docs(title, is_private, created_by)")
      .in("household_id", hids).eq("done", false).gte("due_date", today).lte("due_date", addDaysIso(today, 365)).order("due_date").limit(50);
    if (!dlErr) {
      deadlines = (dl || []).filter((x: Any) => x.archive_docs && (!x.archive_docs.is_private || x.archive_docs.created_by === userId))
        .filter((x: Any) => daysBetween(today, x.due_date) <= Math.max(7, Number(x.remind_days) || 30)).slice(0, 8);
    }
  }

  // Neue Dokumente aus dem Mail-Archiv (Schritt 53) – nur für Personen mit Zugriff aufs Mail-Archiv
  let maildocs: Any[] = [];
  try {
    const { data: ma } = await admin.from("mail_access").select("user_id").eq("user_id", userId).maybeSingle();
    if (ma) {
      const since = new Date(Date.now() - 36 * 3600e3).toISOString();
      const { data: md, error: mdErr } = await admin.from("mail_archive")
        .select("subject, from_addr, sent_at, doc_kind, doc_suggestion, doc_found_at")
        .eq("doc_state", "offen").gte("doc_found_at", since).order("sent_at", { ascending: false }).limit(20);
      if (!mdErr) maildocs = (md || []).filter((x: Any) => !(x.doc_suggestion && x.doc_suggestion.is_document === false));
    }
  } catch (err) {
    console.warn("Mail-Dokumente im Tagesüberblick:", err);
  }

  // Notizen mit dem heutigen Datum (gemeinsame + eigene private)
  let notes: Any[] = [];
  if (hids.length) {
    const { data: ns } = await admin.from("notes")
      .select("title, body, note_time, is_private, created_by")
      .in("household_id", hids).eq("note_date", today).order("note_time", { ascending: true, nullsFirst: true }).limit(10);
    notes = (ns || []).filter((n: Any) => !n.is_private || n.created_by === userId);
  }

  // Fahrzeit zur Arbeit mit aktueller Verkehrslage (nur an Fahrtagen)
  let commute: Any = null;
  try {
    const { data: p, error: pErr } = await admin.from("profiles")
      .select("commute_from, commute_from_lat, commute_from_lon, commute_to, commute_to_lat, commute_to_lon, commute_days, commute_time")
      .eq("id", userId).maybeSingle();
    const [y, mo, dd] = today.split("-").map(Number);
    const dow = (new Date(Date.UTC(y, mo - 1, dd)).getUTCDay() + 6) % 7 + 1;   // 1 = Mo
    if (withCommute && !pErr && p && p.commute_from_lat != null && p.commute_to_lat != null && p.commute_time &&
        (p.commute_days || []).includes(dow) && (Deno.env.get("TOMTOM_API_KEY") || "").trim()) {
      const from = { lat: p.commute_from_lat, lon: p.commute_from_lon }, to = { lat: p.commute_to_lat, lon: p.commute_to_lon };
      const r = await tomtomRoute(from, to);
      commute = { ...r, depart: String(p.commute_time).slice(0, 5), toName: p.commute_to, at: clock(new Date()),
        maps: `https://maps.apple.com/?saddr=${from.lat},${from.lon}&daddr=${to.lat},${to.lon}&dirflg=d` };
    }
  } catch (err) {
    console.warn("Fahrzeit im Tagesüberblick:", err);
  }

  return { userId, media, name: displayName, today, events, calError, overdue, dueToday, shopping, names, tags, metas, birthdays, dinner, notes, commute, waste, wasteNext, deadlines, maildocs };
}

function isEmpty(d: Digest) {
  return !d.events.length && !d.overdue.length && !d.dueToday.length && !d.shopping.length && !d.media.length &&
    !d.birthdays.some((b: Any) => b.days === 0) && !d.dinner && !d.notes.length && !d.waste.length && !(d.deadlines || []).length && !(d.maildocs || []).length && !(d.tv || []).length;
}

// TV-Merkliste für die tägliche Mail. Ein TV-Abend reicht bis 5 Uhr früh.
// Abend-Mail (Vorschau auf morgen): zusätzlich, was heute noch läuft.
async function collectTv(admin: Any, userId: string, day: string, mode: "today" | "tomorrow") {
  const now = Date.now(), H = 3600e3;
  const end = berlinMidnight(addDaysIso(day, 1)).getTime() + 5 * H;
  const from = mode === "tomorrow" ? now : Math.max(berlinMidnight(day).getTime(), now - 0.5 * H);
  const { data, error } = await admin.from("tv_items").select("title, channel, kind, starts_at")
    .eq("user_id", userId).eq("is_seen", false).gte("starts_at", new Date(from).toISOString()).lt("starts_at", new Date(end).toISOString())
    .order("starts_at").limit(30);
  if (error) { console.warn("TV-Merkliste:", error.message); return []; }   // SQL noch nicht eingespielt
  const split = berlinMidnight(day).getTime() + 5 * H;
  return (data || []).map((x: Any) => ({ ...x, tonight: mode === "tomorrow" && Date.parse(x.starts_at) < split }));
}

function eventTimeText(e: Any, today: string) {
  if (e.all_day) return "Ganztägig";
  const s = new Date(e.start), en = new Date(e.end);
  const sDay = berlinParts(s).date, eDay = berlinParts(new Date(+en - 1)).date;
  if (sDay === today && eDay === today) return `${clock(s)}–${clock(en)}`;
  if (sDay === today) return `ab ${clock(s)}`;
  if (eDay === today) return `bis ${clock(en)}`;
  return "Ganztägig";
}

function renderDigest(d: Digest, appUrl: string, mode: "today" | "tomorrow" = "today") {
  // „tomorrow“ = Vorschau auf den nächsten Tag (z. B. für die Abend-Mail)
  const T = mode === "tomorrow";
  const hour = +berlinParts(new Date()).time.slice(0, 2);
  const day = T ? "morgen" : "heute", Day = T ? "Morgen" : "Heute";
  const subject = T ? `Vorschau auf morgen: ${longDate(d.today)}` : `Dein Tag: ${longDate(d.today)}`;
  const hello = hour < 10 ? "Guten Morgen" : hour >= 17 ? "Guten Abend" : "Hallo";
  const realToday = T ? addDaysIso(d.today, -1) : d.today;

  const section = (icon: string, title: string, body: string) => `
    <tr><td style="padding:22px 0 8px;font:600 13px/1.2 -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;text-transform:uppercase;letter-spacing:.05em">${icon} ${esc(title)}</td></tr>
    <tr><td style="background:#FFFDF9;border:1px solid #E2D9CA;border-radius:12px;padding:6px 16px">${body}</td></tr>`;
  const row = (left: string, main: string, sub = "", color = "#2F5D50") => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #EFE8DC">
      <tr>
        <td width="4" style="background:${esc(color)};border-radius:2px"></td>
        <td width="92" valign="top" style="padding:10px 8px 10px 10px;font:600 13px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B">${left}</td>
        <td valign="top" style="padding:10px 0;font:15px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#1F2A27">${main}${sub ? `<div style="font-size:13px;color:#6B706B;margin-top:2px">${sub}</div>` : ""}</td>
      </tr>
    </table>`;

  // Termine
  let eventsHtml = "";
  const textLines: string[] = [`${hello}, ${d.name}!`, T ? `Vorschau auf morgen: ${longDate(d.today)}` : `Dein Tag: ${longDate(d.today)}`, ""];
  textLines.push("TERMINE");
  if (d.events.length) {
    eventsHtml = d.events.map((e) => {
      const meta = d.metas.get(`${e.calendar_id}|${e.uid}`);
      const tagNames = meta ? meta.tag_ids.map((id: string) => d.tags.get(id)).filter(Boolean) : [];
      const people = meta ? meta.member_ids.map((id: string) => d.names.get(id)).filter(Boolean) : [];
      const subs: string[] = [];
      if (e.location) subs.push("📍 " + esc(e.location));
      const owner = d.names.get(e.owner_id);
      subs.push(esc(e.calendar_name) + (owner && e.owner_id !== d.userId ? ` · ${esc(owner)}` : ""));
      if (people.length) subs.push("👥 " + people.map(esc).join(", "));
      const tagHtml = tagNames.map((t: Any) =>
        `<span style="display:inline-block;font-size:11px;font-weight:600;padding:1px 7px;border-radius:99px;background:${esc(t.color)}22;color:#1F2A27;margin:4px 4px 0 0">${esc(t.name)}</span>`).join("");
      textLines.push(`- ${eventTimeText(e, d.today)}  ${e.title}${e.location ? " (" + e.location + ")" : ""}${tagNames.length ? " [" + tagNames.map((t: Any) => t.name).join(", ") + "]" : ""}`);
      return row(eventTimeText(e, d.today), `<strong>${esc(e.title)}</strong>`, subs.join(" · ") + (tagHtml ? "<br>" + tagHtml : ""), e.calendar_color);
    }).join("");
  } else {
    eventsHtml = `<p style="font:14px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;margin:10px 0">Keine Termine ${day}.</p>`;
    textLines.push(`- Keine Termine ${day}.`);
  }
  if (d.calError) {
    eventsHtml += `<p style="font:13px -apple-system,Segoe UI,Arial,sans-serif;color:#B5402B;margin:10px 0">Einige Kalender konnten nicht geladen werden – bitte die iCloud-Verbindung in der App prüfen.</p>`;
  }

  // Aufgaben
  const todoTime = (t: Any) => {
    if (!t.due_time) return Day;
    const start = String(t.due_time).slice(0, 5);
    if (!t.duration_minutes) return start;
    const [h, m] = start.split(":").map(Number);
    const end = h * 60 + m + t.duration_minutes;
    return end < 1440 ? `${start}–${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}` : start;
  };
  const todoRow = (t: Any, overdue: boolean) => {
    const who = t.assigned_to ? d.names.get(t.assigned_to) : "";
    const stillOpen = overdue && T && t.due_date === realToday;   // Vorschau: heute fällig, noch offen
    const subs = [stillOpen ? `<span style="color:#B5402B;font-weight:600">heute fällig, noch offen</span>` : overdue ? `<span style="color:#B5402B;font-weight:600">fällig seit ${shortDate(t.due_date)}</span>` : "",
      who ? "für " + esc(who) : "", t.is_private ? "🔒 privat" : "", t.repeat !== "none" ? "🔁" : ""].filter(Boolean).join(" · ");
    textLines.push(`- ${stillOpen ? "[noch offen] " : overdue ? "[überfällig] " : (t.due_time ? todoTime(t) + "  " : "")}${t.priority ? "! " : ""}${t.title}${who ? " (für " + who + ")" : ""}`);
    return row(stillOpen ? "Noch offen" : overdue ? "Überfällig" : todoTime(t), `${t.priority ? '<span style="color:#E0703F;font-weight:800">! </span>' : ""}${esc(t.title)}`, subs, overdue ? "#B5402B" : "#2F5D50");
  };
  textLines.push("", "AUFGABEN");
  let todosHtml = d.overdue.map((t) => todoRow(t, true)).join("") + d.dueToday.map((t) => todoRow(t, false)).join("");
  if (!todosHtml) {
    todosHtml = `<p style="font:14px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;margin:10px 0">Nichts fällig – schön!</p>`;
    textLines.push("- Nichts fällig.");
  }

  // Einkaufsliste
  textLines.push("", "EINKAUFSLISTE");
  let shopHtml = "";
  if (d.shopping.length) {
    shopHtml = d.shopping.map((s) => {
      const items = s.items.slice(0, 40).map((i: Any) => (i.quantity ? `${i.quantity} ` : "") + i.name);
      const more = s.items.length > 40 ? ` … und ${s.items.length - 40} weitere` : "";
      textLines.push(`${s.list}: ${items.join(", ")}${more}`);
      return row(esc(s.list), esc(items.join(", ")) + esc(more), `${s.items.length} offen`, "#E0703F");
    }).join("");
  } else {
    shopHtml = `<p style="font:14px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;margin:10px 0">Die Einkaufsliste ist leer.</p>`;
    textLines.push("- leer");
  }

  // Medien
  const MEDIA_ICON: Record<string, string> = { song: "🎵", album: "💿", film: "🎬", kino: "🍿", serie: "📺", iptv: "📡", buch: "📚", link: "🔗" };
  let mediaHtml = "";
  if (d.media.length) {
    textLines.push("", `${Day.toUpperCase()} ERSCHEINT`);
    mediaHtml = d.media.map((m) => {
      textLines.push(`- ${MEDIA_ICON[m.type] || ""} ${m.title}${m.creator ? " – " + m.creator : ""}`);
      const title = /^https?:\/\//.test(m.url || "")
        ? `<a href="${esc(m.url)}" style="color:#1F2A27">${esc(m.title)}</a>` : esc(m.title);
      return row(MEDIA_ICON[m.type] || "", `<strong>${title}</strong>`, [m.creator, m.genre].filter(Boolean).map(esc).join(" · "), "#7A4FA8");
    }).join("");
  }

  // Geburtstage
  let bdayHtml = "";
  if (d.birthdays.length) {
    textLines.push("", "GEBURTSTAGE");
    bdayHtml = d.birthdays.map((b: Any) => {
      const when = b.days === 0 ? Day : b.days === 1 ? (T ? "Übermorgen" : "Morgen") : shortDate(b.date);
      const age = b.age && b.age > 0 ? (b.days === 0 ? `wird ${day} ${b.age}` : `wird ${b.age}`) : "";
      const sub = [b.relation, age].filter(Boolean).join(" · ");
      textLines.push(`- ${when}: ${b.name}${sub ? " (" + sub + ")" : ""}`);
      return row(esc(when), b.days === 0 ? `🎉 <strong>${esc(b.name)}</strong>` : esc(b.name), esc(sub), "#9D174D");
    }).join("");
  }

  // Fahrzeit
  let commuteHtml = "";
  if (d.commute) {
    const c = d.commute;
    const msg = commuteMessage(c, c.depart, c.toName);
    textLines.push("", "FAHRZEIT", `- ${msg.title}`, `  ${msg.body} (Verkehrslage ${c.at} Uhr)`);
    commuteHtml = row(esc(c.depart), `<a href="${esc(c.maps)}" style="color:#1F2A27;text-decoration:none"><strong>${esc(msg.title)}</strong></a>`,
      esc(msg.body.replace(/^Abfahrt [0-9:]+ → /, "")) + ` · Verkehrslage ${esc(c.at)} Uhr`, c.delay >= 10 ? "#B5402B" : "#3B6EA5");
  }

  // Müllabfuhr
  let wasteHtml = "";
  const wasteLabel = (list: Any[]) => list.map((w: Any) => `${(WASTE[w.kind] || WASTE.sonstig)[0]} ${wasteName(w)}`);
  const wasteText: string[] = [];
  if (d.waste.length) {
    wasteText.push(`- ${Day}: ${d.waste.map(wasteName).join(", ")}${T ? " (Tonnen heute Abend rausstellen)" : ""}`);
    wasteHtml += row(Day, `<strong>${wasteLabel(d.waste).map(esc).join(" · ")}</strong>`, T ? "Tonnen heute Abend rausstellen" : "Wird heute abgeholt", T ? "#B5402B" : "#4B5563");
  }
  for (const wday of [...new Set((d.wasteNext || []).map((w: Any) => w.day))]) {
    const list = d.wasteNext.filter((w: Any) => w.day === wday);
    const n = daysBetween(d.today, wday);
    const tonight = !T && n === 1;   // morgen früh Abholung → heute Abend rausstellen
    const left = n === 1 ? (T ? "Übermorgen" : "Morgen") : new Intl.DateTimeFormat("de-DE", { timeZone: "UTC", weekday: "short", day: "numeric", month: "numeric" }).format(new Date(wday + "T00:00:00Z"));
    wasteText.push(`- ${left}: ${list.map(wasteName).join(", ")}${tonight ? " (heute Abend rausstellen)" : ""}`);
    wasteHtml += row(esc(left), `<strong>${wasteLabel(list).map(esc).join(" · ")}</strong>`, tonight ? "Tonnen heute Abend rausstellen" : inDays(T ? n + 1 : n), tonight ? "#B5402B" : "#4B5563");
  }
  if (wasteText.length) textLines.push("", "MÜLLABFUHR", ...wasteText);

  // Fristen
  let deadlineHtml = "";
  if ((d.deadlines || []).length) {
    textLines.push("", "FRISTEN");
    deadlineHtml = d.deadlines.map((x: Any) => {
      const n = daysBetween(d.today, x.due_date);
      textLines.push(`- ${inDays(n)} (${shortDate(x.due_date)}): ${x.title}`);
      return row(esc(inDays(n)), `<strong>${esc(x.title)}</strong>`,
        [`${DEADLINE_KIND[x.kind] || "Frist"} ${shortDate(x.due_date)}`, x.note, x.archive_docs && x.archive_docs.title ? "📄 " + x.archive_docs.title : ""].filter(Boolean).map(esc).join(" · "),
        n <= 7 ? "#B5402B" : "#B7791F");
    }).join("");
  }

  // Neue Dokumente aus den Mails (Schritt 53)
  let maildocHtml = "";
  if ((d.maildocs || []).length) {
    textLines.push("", "NEUE DOKUMENTE IN DEINEN MAILS");
    const shown = d.maildocs.slice(0, 6);
    maildocHtml = shown.map((x: Any) => {
      const s = x.doc_suggestion || {};
      const title = s.title || x.subject || "(kein Betreff)";
      const sub = [x.doc_kind, s.category ? "→ " + s.category : "", s.doc_date ? shortDate(s.doc_date) : ""].filter(Boolean).join(" · ");
      textLines.push(`- ${title}${sub ? " (" + sub + ")" : ""}`);
      return row("📧", `<strong>${esc(title)}</strong>`, esc(sub), "#2F5D50");
    }).join("");
    if (d.maildocs.length > shown.length) {
      textLines.push(`- … und ${d.maildocs.length - shown.length} weitere`);
      maildocHtml += row("", `… und ${d.maildocs.length - shown.length} weitere`, "", "#6B706B");
    }
    textLines.push("  Ablegen: in der App unter Archiv");
    maildocHtml += row("", "Mit einem Klick ablegen: in der App unter Archiv", "", "#6B706B");
  }

  // Abendessen
  let dinnerHtml = "";
  if (d.dinner) {
    const m = d.dinner;
    const sub = [m.servings ? `${m.servings} Portionen` : "", m.ingredients ? `${m.ingredients} Zutaten` : "", m.note].filter(Boolean).map(esc).join(" · ");
    textLines.push("", "ABENDESSEN", `- ${m.name}${m.note ? " (" + m.note + ")" : ""}`);
    const title = /^https?:\/\//.test(m.url) ? `<a href="${esc(m.url)}" style="color:#1F2A27">${esc(m.name)}</a>` : esc(m.name);
    dinnerHtml = row(Day, `<strong>${title}</strong>`, sub, "#C2410C");
  }

  // TV-Merkliste
  let tvHtml = "";
  if ((d.tv || []).length) {
    textLines.push("", "IM FERNSEHEN");
    tvHtml = d.tv.map((x: Any) => {
      const p = berlinParts(new Date(x.starts_at)), late = p.time < "05:00";
      const when = T ? (x.tonight ? "Heute" : "Morgen") : "";
      const time = [when, p.time].filter(Boolean).join(" ") + (late ? " (nachts)" : "");
      textLines.push(`- ${time}  ${x.title}${x.channel ? " (" + x.channel + ")" : ""}`);
      return row(esc(time), `<strong>${esc(x.title)}</strong>`, esc(x.channel || ""), "#4338CA");
    }).join("");
  }

  // Notizen des Tages
  let notesHtml = "";
  if (d.notes.length) {
    textLines.push("", `NOTIZEN FÜR ${day.toUpperCase()}`);
    notesHtml = d.notes.map((n: Any) => {
      let body = String(n.body || "").replace(/\s+/g, " ").trim();
      if (body.length > 220) body = body.slice(0, 217).replace(/\s+\S*$/, "") + " …";
      const title = n.title || body.slice(0, 60) || "Notiz";
      const when = n.note_time ? String(n.note_time).slice(0, 5) : Day;
      textLines.push(`- ${n.note_time ? when + "  " : ""}${title}${n.title && body ? ": " + body : ""}`);
      return row(esc(when), `${n.is_private ? "🔒 " : ""}<strong>${esc(title)}</strong>`, n.title ? esc(body) : "", "#B7791F");
    }).join("");
  }

  const link = appUrl
    ? `<a href="${esc(appUrl)}" style="display:inline-block;background:#2F5D50;color:#fff;text-decoration:none;font:600 14px -apple-system,Segoe UI,Arial,sans-serif;padding:10px 18px;border-radius:10px">Pichis Planner öffnen</a>`
    : "";
  if (appUrl) textLines.push("", "Pichis Planner: " + appUrl);
  textLines.push("", "Diese Zusammenfassung kannst du in der App unter Einstellungen abschalten.");

  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${esc(subject)}</title></head>
<body style="margin:0;background:#F6F1E8">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1E8">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
  <tr><td style="font:600 12px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;text-transform:uppercase;letter-spacing:.06em">Pichis Planner</td></tr>
  <tr><td style="padding:4px 0 2px;font:700 24px/1.25 Georgia,serif;color:#1F2A27">${esc(hello)}, ${esc(d.name)}!</td></tr>
  <tr><td style="font:15px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B">${T ? "Vorschau auf morgen · " : ""}${esc(longDate(d.today))}</td></tr>
  ${bdayHtml && d.birthdays[0].days === 0 ? section("🎂", "Geburtstage", bdayHtml) : ""}
  ${commuteHtml ? section("🚗", "Fahrzeit", commuteHtml) : ""}
  ${wasteHtml ? section("🗑️", "Müllabfuhr", wasteHtml) : ""}
  ${deadlineHtml ? section("⏰", "Fristen", deadlineHtml) : ""}
  ${maildocHtml ? section("📧", "Neue Dokumente in deinen Mails", maildocHtml) : ""}
  ${section("📅", `Termine ${day}`, eventsHtml)}
  ${notesHtml ? section("📝", `Notizen für ${day}`, notesHtml) : ""}
  ${section("✅", "Aufgaben", todosHtml)}
  ${dinnerHtml ? section("🍽️", "Abendessen", dinnerHtml) : ""}
  ${tvHtml ? section("📺", "Im Fernsehen", tvHtml) : ""}
  ${section("🛒", "Einkaufsliste", shopHtml)}
  ${mediaHtml ? section("🎬", `${Day} erscheint`, mediaHtml) : ""}
  ${bdayHtml && d.birthdays[0].days !== 0 ? section("🎂", "Geburtstage demnächst", bdayHtml) : ""}
  <tr><td style="padding:24px 0 8px">${link}</td></tr>
  <tr><td style="font:12px/1.5 -apple-system,Segoe UI,Arial,sans-serif;color:#9AA19C">Diese Zusammenfassung kannst du in Pichis Planner unter Einstellungen abschalten.</td></tr>
</table>
</td></tr></table>
</body></html>`;

  return { subject, html, text: textLines.join("\n") };
}

// ---------------------------------------------------------------------
// Versand über das eigene Postfach (SMTP über TLS, Port 465)
// Eigene kleine Umsetzung ohne fremde Bibliothek.
// ---------------------------------------------------------------------

function b64Utf8(s: string) {
  return bytesToB64(new TextEncoder().encode(s));
}

function wrap76(b64: string) {
  return b64.replace(/.{1,76}/g, "$&\r\n");
}

// Kopfzeilen mit Umlauten nach RFC 2047 kodieren
function encodeHeaderWord(s: string) {
  // deno-lint-ignore no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const parts: string[] = [];
  let chunk = "";
  for (const ch of s) {
    if (new TextEncoder().encode(chunk + ch).length > 40) { parts.push(chunk); chunk = ""; }
    chunk += ch;
  }
  if (chunk) parts.push(chunk);
  return parts.map((p) => `=?UTF-8?B?${b64Utf8(p)}?=`).join(" ");
}

function parseAddress(raw: string) {
  const m = raw.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^"|"$/g, ""), email: m[2].trim() };
  return { name: "", email: raw.trim() };
}

type Attachment = { name: string; type: string; content?: string; bytes?: Uint8Array };

// Große Binärdaten zügig in Base64 (in Stücken, ohne riesige Zwischen-Strings)
function b64Bytes(bytes: Uint8Array) {
  const parts: string[] = [];
  const CH = 3 * 16384;
  for (let i = 0; i < bytes.length; i += CH) {
    const sub = bytes.subarray(i, i + CH);
    let s = "";
    for (let j = 0; j < sub.length; j++) s += String.fromCharCode(sub[j]);
    parts.push(btoa(s));
  }
  return parts.join("");
}
// Dateiname für Anhänge: ASCII-Ersatz + UTF-8-Form (RFC 2231)
function attachName(name: string) {
  const ascii = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss").replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return { ascii, star: "UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()) };
}

function buildMessage(from: string, to: string, subject: string, html: string, text: string, attachments: Attachment[] = []) {
  const f = parseAddress(from);
  const boundary = "pp-" + crypto.randomUUID();
  const mixed = "ppm-" + crypto.randomUUID();
  const domain = f.email.split("@")[1] || "pichis-planner";
  const fromHeader = f.name ? `${encodeHeaderWord(f.name)} <${f.email}>` : f.email;
  const head = [
    `From: ${fromHeader}`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
  ];
  if (attachments.length) {
    // Text/HTML als erster Teil, danach die Anhänge
    return [
      ...head,
      `Content-Type: multipart/mixed; boundary="${mixed}"`,
      "",
      `--${mixed}`,
      buildAlternative(boundary, html, text),
      ...attachments.flatMap((a) => [
        `--${mixed}`,
        `Content-Type: ${a.type}; name="${attachName(a.name).ascii}"`,
        "Content-Transfer-Encoding: base64",
        `Content-Disposition: attachment; filename="${attachName(a.name).ascii}"; filename*=${attachName(a.name).star}`,
        "",
        wrap76(a.bytes ? b64Bytes(a.bytes) : b64Utf8(a.content || "")),
      ]),
      `--${mixed}--`,
      "",
    ].join("\r\n");
  }
  return [...head, buildAlternative(boundary, html, text)].join("\r\n");
}

function buildAlternative(boundary: string, html: string, text: string) {
  return [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(b64Utf8(text)),
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(b64Utf8(html)),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function smtpSend(host: string, port: number, user: string, pass: string,
                        from: string, to: string, message: string) {
  const conn = await Deno.connectTls({ hostname: host, port });
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";

  const write = async (s: string) => {
    let data = enc.encode(s);
    while (data.length) {
      const n = await conn.write(data);
      data = data.subarray(n);
    }
  };

  const readReply = async () => {
    const chunk = new Uint8Array(4096);
    const deadline = Date.now() + 30000;
    while (true) {
      const lines = buf.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          buf = lines.slice(i + 1).join("\r\n");
          return { code: parseInt(lines[i].slice(0, 3), 10), text };
        }
      }
      if (Date.now() > deadline) throw new Error("Mailserver antwortet nicht.");
      const n = await conn.read(chunk);
      if (n === null) throw new Error("Verbindung zum Mailserver wurde getrennt.");
      buf += dec.decode(chunk.subarray(0, n));
    }
  };

  const cmd = async (line: string, expect: number[], hide = false) => {
    await write(line + "\r\n");
    const r = await readReply();
    if (!expect.includes(r.code)) {
      throw new Error(`${hide ? "Anmeldung" : line.split(" ")[0]}: ${r.text}`);
    }
    return r;
  };

  try {
    const hello = await readReply();
    if (hello.code !== 220) throw new Error("Mailserver: " + hello.text);

    const ehlo = await cmd("EHLO pichis-planner", [250]);
    if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text)) {
      await cmd("AUTH PLAIN " + b64Utf8(`\u0000${user}\u0000${pass}`), [235], true);
    } else {
      await cmd("AUTH LOGIN", [334]);
      await cmd(b64Utf8(user), [334], true);
      await cmd(b64Utf8(pass), [235], true);
    }

    await cmd(`MAIL FROM:<${parseAddress(from).email}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd("DATA", [354]);
    await write(message + "\r\n.\r\n");
    const done = await readReply();
    if (done.code !== 250) throw new Error("DATA: " + done.text);
    try { await cmd("QUIT", [221]); } catch { /* egal */ }
  } finally {
    try { conn.close(); } catch { /* bereits zu */ }
  }
}

// Stratos Spamfilter lehnt Mails mit bestimmten Links ab („B-URL“). Dann geht die Mail
// ein zweites Mal raus – ohne Links. Anhänge bleiben unverändert.
const LINK_TEXT_RE = /(?:https?|webcals?):\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|(?:[\w.+-]+@)?\b(?:[a-z0-9-]+\.)+(?:de|com|net|org|eu|app|io|info|tv|me|shop|online|at|ch)\b(?:\/[^\s<>"]*)?/gi;
function stripLinksText(s: string) {
  return s.replace(LINK_TEXT_RE, "[Link entfernt]");
}
function stripLinksHtml(html: string) {
  const noAnchors = html
    .replace(/<a\b[^>]*display:inline-block[^>]*>[\s\S]*?<\/a>/gi, "")   // Knöpfe ganz weglassen
    .replace(/<\/?a\b[^>]*>/gi, "");                                     // sonst nur den Text behalten
  // Nur den sichtbaren Text ändern, nicht die HTML-Tags selbst
  const clean = noAnchors.split(/(<[^>]+>)/).map((p) => p.startsWith("<") ? p : stripLinksText(p)).join("");
  const note = `<p style="text-align:center;font:12px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;margin:12px">${LINK_NOTE}</p>`;
  return /<\/body>/i.test(clean) ? clean.replace(/<\/body>/i, note + "</body>") : clean + note;
}
const LINK_NOTE = "Links wurden weggelassen, weil der Mailserver sie blockiert hat.";

async function sendMail(to: string, subject: string, html: string, text: string, attachments: Attachment[] = []) {
  const host = Deno.env.get("SMTP_HOST");
  const port = Number(Deno.env.get("SMTP_PORT") || "465");
  const user = Deno.env.get("SMTP_USER");
  const pass = Deno.env.get("SMTP_PASS");
  const from = Deno.env.get("DIGEST_FROM") || user || "";
  if (!host || !user || !pass) throw new UserError("Secrets SMTP_HOST, SMTP_USER und SMTP_PASS müssen gesetzt sein.", 500);
  if (port === 25 || port === 587) {
    throw new UserError("Supabase erlaubt die Ports 25 und 587 nicht. Bitte SMTP_PORT = 465 verwenden.", 500);
  }

  try {
    const send = (s: string, h: string, t: string) =>
      smtpSend(host.trim(), port, user.trim(), pass, from, to, buildMessage(from, to, s, h, t, attachments));
    try {
      await send(subject, html, text);
    } catch (err) {
      if (!/B-URL/i.test(String((err as Error)?.message || err))) throw err;
      console.warn("Mailserver blockiert einen Link – zweiter Versuch ohne Links.");
      await send(stripLinksText(subject), stripLinksHtml(html), stripLinksText(text) + "\n\n" + LINK_NOTE);
    }
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (/Anmeldung|535|534|authentication/i.test(msg)) {
      throw new UserError("Anmeldung am Postfach fehlgeschlagen – bitte SMTP_USER und SMTP_PASS prüfen. (" + msg.slice(0, 120) + ")", 502);
    }
    if (/SPAM|phishing|local policy|\(B-/i.test(msg)) {
      throw new UserError("Der Spamfilter des Mailservers lehnt den Inhalt der Mail ab. (" + msg.slice(0, 160) + ")", 502);
    }
    if (/MAIL|RCPT|550|553|554|sender/i.test(msg)) {
      throw new UserError("Der Mailserver lehnt die Mail ab – DIGEST_FROM muss zur Adresse des Postfachs passen. (" + msg.slice(0, 120) + ")", 502);
    }
    if (/dns|lookup|connect|refused|timed out|tls/i.test(msg)) {
      throw new UserError("Keine Verbindung zum Mailserver – bitte SMTP_HOST und SMTP_PORT prüfen. (" + msg.slice(0, 120) + ")", 502);
    }
    throw new UserError("Mailversand fehlgeschlagen: " + msg.slice(0, 200), 502);
  }
}

// ---------------------------------------------------------------------
// Buch an den Kindle schicken (Schritt 41): Datei aus HiDrive holen,
// als Anhang an die Kindle-Adresse der Person mailen
// ---------------------------------------------------------------------
const KINDLE_TYPES: Record<string, string> = {
  epub: "application/epub+zip", pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword", txt: "text/plain", rtf: "application/rtf",
};
async function kindleSend(admin: Any, userId: string, bookId: string) {
  const { data: prof } = await admin.from("profiles").select("kindle_email").eq("id", userId).maybeSingle();
  const to = String(prof?.kindle_email || "").trim();
  if (!to) throw new UserError("Bitte zuerst deine Kindle-Adresse (…@kindle.com) bei den Büchern eintragen.");
  const { data: book } = await admin.from("books").select("id, household_id, path, file_name, format, title, author, size").eq("id", bookId).maybeSingle();
  if (!book) throw new UserError("Buch nicht gefunden.", 404);
  const { data: mem } = await admin.from("household_members").select("user_id").eq("household_id", book.household_id).eq("user_id", userId).maybeSingle();
  if (!mem) throw new UserError("Buch nicht gefunden.", 404);
  const fmt = String(book.format || "").toLowerCase();
  if (!KINDLE_TYPES[fmt]) throw new UserError(`${fmt.toUpperCase() || "Dieses Format"} nimmt Amazon per Mail nicht an – bitte in Calibre als EPUB speichern.`);
  if (Number(book.size) > 35 * 1024 * 1024) throw new UserError("Das Buch ist zu groß für eine Mail (über 35 MB). Bitte per Kabel oder „Send to Kindle“ übertragen.");

  // HiDrive-Zugang des Haushalts (verschlüsselt gespeichert, Schritt 30/WebDAV)
  const { data: acc } = await admin.from("hidrive_accounts").select("refresh_enc").eq("household_id", book.household_id).maybeSingle();
  if (!acc) throw new UserError("HiDrive ist nicht verbunden.", 409);
  const login = JSON.parse(await decrypt(acc.refresh_enc));
  const url = "https://webdav.hidrive.strato.com" + String(book.path).split("/").map((s: string) => encodeURIComponent(s)).join("/");
  const res = await fetch(url, { headers: { Authorization: "Basic " + bytesToB64(new TextEncoder().encode(`${login.user}:${login.pass}`)) } });
  if (!res.ok) { await res.body?.cancel(); throw new UserError(res.status === 404 ? "Die Datei ist in HiDrive nicht mehr vorhanden." : `HiDrive meldet einen Fehler (${res.status}).`, 502); }
  const bytes = new Uint8Array(await res.arrayBuffer());

  const title = book.title || book.file_name;
  const name = (`${book.author ? book.author + " - " : ""}${title}`).replace(/[\/\\:*?"<>|]+/g, "-").slice(0, 120) + "." + fmt;
  const html = `<p>${esc(title)}${book.author ? " – " + esc(book.author) : ""}</p><p style="color:#6B706B;font-size:12px">Gesendet aus Pichis Planner.</p>`;
  await sendMail(to, title.slice(0, 150), html, `${title}${book.author ? " – " + book.author : ""}\n\nGesendet aus Pichis Planner.`,
    [{ name, type: KINDLE_TYPES[fmt], bytes }]);
  await admin.from("books").update({ sent_at: new Date().toISOString() }).eq("id", book.id);
  return { sent: true, to };
}

async function sendDigestFor(admin: Any, profile: Any, today: string, force: boolean, mode: "today" | "tomorrow" = "today") {
  const { data: u, error } = await admin.auth.admin.getUserById(profile.id);
  if (error || !u?.user?.email) throw new UserError("Keine E-Mail-Adresse gefunden.", 500);

  const day = mode === "tomorrow" ? addDaysIso(today, 1) : today;
  const d = await collectDigest(admin, profile.id, profile.display_name || "", day, mode === "today");
  d.tv = await collectTv(admin, profile.id, day, mode);
  if (!force && profile.digest_skip_empty && isEmpty(d)) return { sent: false, reason: "leer" };

  const mail = renderDigest(d, Deno.env.get("APP_URL") || "", mode);
  await sendMail(u.user.email, mail.subject, mail.html, mail.text);
  return { sent: true, to: u.user.email };
}

// ---------------------------------------------------------------------
// Tagebuch-Erinnerung per Push (nur wenn heute noch nichts geschrieben)
// ---------------------------------------------------------------------

async function journalReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0, skipped: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, journal_reminder_time, journal_reminder_last")
    .eq("journal_reminder", true);
  if (error) {
    if (/journal_reminder/.test(error.message || "")) return result;   // Schritt 13 noch nicht eingespielt
    throw error;
  }
  const due = (users || []).filter((p: Any) =>
    p.journal_reminder_last !== now.date && String(p.journal_reminder_time).slice(0, 5) <= now.time);
  if (!due.length) return result;

  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of due) {
    result.checked++;
    await admin.from("profiles").update({ journal_reminder_last: now.date }).eq("id", p.id);
    const { count } = await admin.from("journal_entries")
      .select("id", { count: "exact", head: true }).eq("user_id", p.id).eq("entry_date", now.date);
    if (count) { result.skipped++; continue; }
    if (!keys?.publicKey) { result.skipped++; continue; }

    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, {
          title: "📔 Zeit fürs Tagebuch",
          body: "Wie war dein Tag? Nimm dir ein paar Minuten für einen Eintrag.",
          url: "/#/tagebuch",
          tag: "journal-" + now.date,
        }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Tagebuch-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// Geburtstags-Erinnerung per Push (je Person zur eingestellten Uhrzeit)
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Müllabfuhr: Erinnerung am Vorabend (Schritt 38)
// ---------------------------------------------------------------------
async function wasteReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, waste_push_time, waste_push_last").eq("waste_push", true);
  if (error) {
    if (/waste_push/.test(error.message || "")) return result;   // Schritt 38 noch nicht eingespielt
    throw error;
  }
  const due = (users || []).filter((p: Any) => p.waste_push_last !== now.date && String(p.waste_push_time || "19:00").slice(0, 5) <= now.time);
  if (!due.length) return result;
  const tomorrow = addDaysIso(now.date, 1);
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of due) {
    result.checked++;
    await admin.from("profiles").update({ waste_push_last: now.date }).eq("id", p.id);
    if (!keys?.publicKey) continue;
    const { data: hm } = await admin.from("household_members").select("household_id").eq("user_id", p.id);
    const hids = (hm || []).map((x: Any) => x.household_id);
    if (!hids.length) continue;
    const { data: wd, error: wErr } = await admin.from("waste_dates").select("kind, title").in("household_id", hids).eq("day", tomorrow);
    if (wErr || !wd || !wd.length) continue;
    const title = `🗑️ Morgen: ${wd.map(wasteName).join(", ")}`;
    const body = "Tonnen heute Abend rausstellen.";
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, { title, body, url: "/#/muell", tag: "waste-" + now.date }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Müll-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// Routinen: Erinnerung zur eingestellten Uhrzeit, wenn heute noch etwas offen ist
// ---------------------------------------------------------------------
// Offen ist: feste Tage – heute dran und nicht abgehakt; x-mal pro Woche – nur wenn es sonst nicht mehr aufgeht
function openRoutines(routines: Any[], checks: Any[], date: string) {
  const wd = (new Date(date + "T12:00:00Z").getUTCDay() + 6) % 7 + 1;   // 1 = Montag
  return routines.filter((r: Any) => {
    const mine = checks.filter((c: Any) => c.routine_id === r.id);
    if (mine.some((c: Any) => c.day === date)) return false;
    if (!r.per_week) return (r.days || []).includes(wd);
    const missing = r.per_week - mine.length;
    return missing > 0 && missing >= 8 - wd;
  });
}

async function routineReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, routine_push_time, routine_push_last").eq("routine_push", true);
  if (error) {
    if (/routine_push/.test(error.message || "")) return result;   // SQL „Routinen-Erinnerung“ noch nicht eingespielt
    throw error;
  }
  const due = (users || []).filter((p: Any) => p.routine_push_last !== now.date && String(p.routine_push_time || "20:00").slice(0, 5) <= now.time);
  if (!due.length) return result;
  const monday = addDaysIso(now.date, -((new Date(now.date + "T12:00:00Z").getUTCDay() + 6) % 7));
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of due) {
    result.checked++;
    await admin.from("profiles").update({ routine_push_last: now.date }).eq("id", p.id);
    if (!keys?.publicKey) continue;
    const [ro, ch] = await Promise.all([
      admin.from("routines").select("id, name, icon, days, per_week").eq("user_id", p.id).order("created_at"),
      admin.from("routine_checks").select("routine_id, day").eq("user_id", p.id).gte("day", monday).lte("day", now.date),
    ]);
    if (ro.error || ch.error) { console.warn("Routinen:", ro.error || ch.error); continue; }
    const open = openRoutines(ro.data || [], ch.data || [], now.date);
    if (!open.length) continue;
    const title = open.length === 1 ? "🔄 Noch 1 Routine offen" : `🔄 Noch ${open.length} Routinen offen`;
    const body = open.slice(0, 4).map((r: Any) => `${r.icon} ${r.name}`).join(", ") + (open.length > 4 ? ` und ${open.length - 4} mehr` : "");
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, { title, body, url: "/#/routinen", tag: "routines-" + now.date }, keys, pushSubject(), 3 * 3600);
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Routinen-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// Wasser: Erinnerung, wenn man hinter dem Trinkziel liegt (Schritt 44)
// ---------------------------------------------------------------------
async function waterReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, water_goal_ml, water_push_times, water_push_last").eq("water_push", true);
  if (error) {
    if (/water_/.test(error.message || "")) return result;   // Schritt 44 noch nicht eingespielt
    throw error;
  }
  const mins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
  const nowMin = mins(now.time);
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;
  for (const p of users || []) {
    // letzter fälliger Zeitpunkt heute (höchstens 90 Min. alt, damit nichts Veraltetes kommt)
    const slot = String(p.water_push_times || "").split(",").map((t: string) => t.trim()).filter((t: string) => /^\d\d:\d\d$/.test(t))
      .filter((t: string) => mins(t) <= nowMin && nowMin - mins(t) <= 90).sort().pop();
    if (!slot) continue;
    const stamp = `${now.date} ${slot}`;
    if (String(p.water_push_last || "") >= stamp) continue;
    result.checked++;
    await admin.from("profiles").update({ water_push_last: stamp }).eq("id", p.id);
    if (!keys?.publicKey) continue;
    const goal = Number(p.water_goal_ml) || 2000;
    const { data: drinks } = await admin.from("health_drinks").select("water_ml").eq("user_id", p.id).eq("day", now.date);
    const had = (drinks || []).reduce((a: number, d: Any) => a + (Number(d.water_ml) || 0), 0);
    // Erwartung: von 8 bis 21 Uhr gleichmäßig verteilt
    const share = Math.max(0, Math.min(1, (mins(slot) - 8 * 60) / (13 * 60)));
    if (had >= goal * share - 150) continue;
    const l = (x: number) => (Math.round(x / 100) / 10).toLocaleString("de-DE", { minimumFractionDigits: 1 });
    const title = `💧 Erst ${l(had)} von ${l(goal)} Litern`;
    const body = had ? "Zeit für ein großes Glas Wasser!" : "Heute noch nichts eingetragen – trink ein Glas Wasser.";
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, { title, body, url: "/#/gesundheit", tag: "water-" + now.date }, keys, pushSubject(), 3 * 3600);
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Wasser-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// Fristen aus dem Archiv: Push-Erinnerung (Schritt 45)
//   1. wenn die Vorlaufzeit beginnt (z. B. 30 Tage vorher), 2. sieben Tage vorher.
//   Abgelaufene Verträge mit automatischer Verlängerung rücken weiter.
// ---------------------------------------------------------------------
async function deadlineReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0, renewed: 0 };
  if (now.time < "08:00") return result;
  // Verlängerung: vorbei, nicht erledigt, verlängert sich automatisch
  const { data: old, error } = await admin.from("archive_deadlines").select("id, due_date, renew_months")
    .eq("done", false).gt("renew_months", 0).lt("due_date", now.date).limit(200);
  if (error) {
    if (/archive_deadlines/.test(error.message || "")) return result;   // Schritt 45 noch nicht eingespielt
    throw error;
  }
  for (const x of old || []) {
    const d = new Date(x.due_date + "T12:00:00Z");
    while (d.toISOString().slice(0, 10) < now.date) d.setUTCMonth(d.getUTCMonth() + x.renew_months);
    await admin.from("archive_deadlines").update({ due_date: d.toISOString().slice(0, 10) }).eq("id", x.id);
    result.renewed++;
  }
  const { data: list } = await admin.from("archive_deadlines")
    .select("id, household_id, kind, title, due_date, remind_days, remind_stage, note, doc_id, archive_docs(title, is_private, created_by)")
    .eq("done", false).lt("remind_stage", 2).gte("due_date", now.date).lte("due_date", addDaysIso(now.date, 366)).limit(500);
  const due = (list || []).filter((x: Any) => {
    const n = daysBetween(now.date, x.due_date);
    return x.remind_stage === 0 ? n <= (Number(x.remind_days) || 0) : n <= 7;
  });
  if (!due.length) return result;
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;
  for (const x of due) {
    result.checked++;
    const n = daysBetween(now.date, x.due_date);
    // Stufe merken: bei kurzer Vorlaufzeit (≤ 7 Tage) gibt es nur eine Erinnerung
    await admin.from("archive_deadlines").update({ remind_stage: n <= 7 ? 2 : 1 }).eq("id", x.id);
    if (!keys?.publicKey || !x.archive_docs) continue;
    let users: string[];
    if (x.archive_docs.is_private) users = [x.archive_docs.created_by];
    else {
      const { data: hm } = await admin.from("household_members").select("user_id").eq("household_id", x.household_id);
      users = (hm || []).map((m: Any) => m.user_id);
    }
    const { data: prof } = await admin.from("profiles").select("id, deadline_push").in("id", users);
    users = (prof || []).filter((p: Any) => p.deadline_push !== false).map((p: Any) => p.id);
    if (!users.length) continue;
    const title = `⏰ ${x.title}`;
    const body = `${DEADLINE_KIND[x.kind] || "Frist"} ${shortDate(x.due_date)} – ${inDays(n)}.${x.note ? " " + x.note : ""}`;
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").in("user_id", users);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, { title, body, url: "/#/archiv", tag: "deadline-" + x.id }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Fristen-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

async function birthdayReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, birthday_push_time, birthday_push_last")
    .eq("birthday_push", true);
  if (error) {
    if (/birthday_push/.test(error.message || "")) return result;   // Schritt 18 noch nicht eingespielt
    throw error;
  }
  const due = (users || []).filter((p: Any) =>
    p.birthday_push_last !== now.date && String(p.birthday_push_time).slice(0, 5) <= now.time);
  if (!due.length) return result;

  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of due) {
    result.checked++;
    await admin.from("profiles").update({ birthday_push_last: now.date }).eq("id", p.id);
    if (!keys?.publicKey) continue;
    const { data: hm } = await admin.from("household_members").select("household_id").eq("user_id", p.id);
    const hids = (hm || []).map((x: Any) => x.household_id);
    const list = (await upcomingBirthdays(admin, p.id, hids, now.date, 30))
      .filter((b: Any) => (b.remind_days || [0]).includes(b.days));
    if (!list.length) continue;

    const todays = list.filter((b: Any) => b.days === 0);
    const later = list.filter((b: Any) => b.days > 0);
    const who = (b: Any) => b.name + (b.age && b.age > 0 ? ` (${b.age})` : "");
    const inDays = (n: number) => n === 1 ? "morgen" : n === 7 ? "in einer Woche" : n === 14 ? "in zwei Wochen" : `in ${n} Tagen`;
    const title = todays.length
      ? `🎂 Heute: ${todays.map(who).join(", ")}`
      : `🎂 Bald Geburtstag: ${later.map((b: Any) => b.name).join(", ")}`;
    const body = todays.length
      ? (later.length ? `Bald: ${later.map((b: Any) => `${who(b)} ${inDays(b.days)}`).join(", ")}` : "Gratulieren nicht vergessen!")
      : later.map((b: Any) => `${who(b)} ${inDays(b.days)}`).join(", ");

    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, { title, body, url: "/#/geburtstage", tag: "bday-" + now.date }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Geburtstags-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// Sicherung: alle Daten, die die Person sehen darf, als JSON-Datei
// (Dateien wie Fotos und PDFs bleiben im Speicher bzw. in HiDrive; enthalten sind ihre Namen)
// Kommt eine neue Tabelle dazu: hier ergänzen – mit derselben Sichtbarkeit wie in der App!
// ---------------------------------------------------------------------

async function buildBackup(admin: Any, userId: string) {
  const { data: hm, error: hmError } = await admin.from("household_members").select("household_id, role, joined_at").eq("user_id", userId);
  if (hmError) throw hmError;
  const hids: string[] = (hm || []).map((x: Any) => x.household_id);
  const failed: string[] = [];

  // Supabase liefert höchstens 1000 Zeilen je Abfrage: seitenweise lesen, sonst fehlt der Rest unbemerkt
  type Opt = { cols?: string; order?: string; filter?: (q: Any) => Any; optional?: boolean };
  const read = async (table: string, scope: (q: Any) => Any, { cols = "*", order = "id", filter, optional }: Opt = {}) => {
    const rows: Any[] = [];
    try {
      for (let off = 0; ; ) {
        let q = scope(admin.from(table).select(cols));
        if (filter) q = filter(q);
        const { data, error } = await q.order(order).range(off, off + 999);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || !data.length) break;
        off += data.length;
        if (off >= 200000) throw new Error("zu viele Zeilen");
      }
      return rows;
    } catch (err) {
      const msg = String((err as Any)?.message || err);
      console.warn("Sicherung", table, msg);
      if (!(optional && /does not exist|schema cache|could not find/i.test(msg))) failed.push(table);
      return [];
    }
  };
  const all = async (table: string, opt: Opt = {}) => hids.length ? await read(table, (q) => q.in("household_id", hids), opt) : [];
  const own = (table: string, opt: Opt = {}) => read(table, (q) => q.eq("user_id", userId), opt);
  // Zeilen, die zu bestimmten Einträgen gehören (in Paketen, damit die Abfrage nicht zu lang wird)
  const of = async (table: string, col: string, ids: string[], opt: Opt = {}) => {
    const rows: Any[] = [];
    for (let i = 0; i < ids.length; i += 100) rows.push(...await read(table, (q) => q.in(col, ids.slice(i, i + 100)), opt));
    return rows;
  };
  const visible = (rows: Any[]) => rows.filter((r: Any) => !r.is_private || r.created_by === userId);
  const idSet = (rows: Any[]) => new Set(rows.map((r: Any) => r.id));

  // In kleinen Gruppen laden, damit die Datenbank nicht mit 40 Abfragen auf einmal belastet wird
  const jobs: Record<string, () => Promise<Any[]>> = {
    households: () => hids.length ? read("households", (q) => q.in("id", hids), { cols: "id, name, created_at" }) : Promise.resolve([]),
    members: () => all("household_members", { cols: "household_id, user_id, role, joined_at", order: "user_id" }),
    shopping_lists: () => all("shopping_lists"),
    shopping_items: () => all("shopping_items"),
    shopping_history: () => all("shopping_history", { cols: "household_id, name, name_key, category, use_count", order: "name_key" }),
    todos: () => all("todos").then(visible),
    todo_attachments: () => all("todo_attachments", { cols: "id, todo_id, name, size, mime, path, created_at" }),
    notes: () => all("notes").then(visible),
    tags: () => all("event_tags"),
    event_meta: () => all("event_meta"),
    media: () => all("media_items"),
    music_artists: () => own("music_artists"),
    messages: () => all("messages", { filter: (q) => q.or(`recipient_id.is.null,recipient_id.eq.${userId},sender_id.eq.${userId}`) }),
    birthdays: () => all("birthdays").then(visible),
    contacts: () => all("contacts").then(visible),
    wiki_pages: () => all("wiki_pages", { cols: "id, household_id, kind, title, icon, category, subject, content_html, tag_ids, is_private, is_pinned, created_by, created_at, updated_at" }).then(visible),
    wiki_files: () => all("wiki_files", { cols: "id, page_id, household_id, name, size, mime, pages, path, created_at" }),
    archive_docs: () => all("archive_docs", { cols: "id, household_id, title, category, doc_date, notes, tag_ids, file_name, file_path, size, mime, pages, is_private, created_by, created_at, updated_at" }).then(visible),
    archive_deadlines: () => all("archive_deadlines"),
    recipes: () => all("recipes").then(visible),
    meal_plan: () => all("meal_plan"),
    waste_dates: () => all("waste_dates"),
    trips: () => all("trips").then(visible),
    trip_items: () => all("trip_items"),
    cars: () => all("cars").then(visible),
    car_fuelings: () => all("car_fuelings"),
    car_costs: () => all("car_costs"),
    subscriptions: () => all("subscriptions").then(visible),
    // Überraschungen bleiben geheim: keine Ideen, die andere für diese Person notiert haben, und nur eigene „Ich schenke das“
    gift_wishes: () => all("gift_wishes").then((r) => r.filter((w: Any) => w.for_user !== userId || w.created_by === userId)),
    gift_claims: () => all("gift_claims", { order: "wish_id" }).then((r) => r.filter((c: Any) => c.claimed_by === userId)),
    books: () => all("books", { cols: "id, household_id, title, author, format, file_name, path, size" }),
    book_reads: () => own("book_reads", { order: "book_id" }),
    rss_feeds: () => all("rss_feeds").then(visible),
    rss_starred: () => own("rss_marks", { order: "link", filter: (q) => q.eq("starred", true) }),
    links: () => own("links", { optional: true }),
    tv_items: () => own("tv_items", { optional: true }),
    budget_periods: () => own("budget_periods", { optional: true }),
    budget_entries: () => own("budget_entries", { optional: true }),
    journal: () => own("journal_entries"),
    journal_images: () => own("journal_images"),
    my_day: () => own("my_day"),
    health_weight: () => own("health_weight"),
    health_drinks: () => own("health_drinks"),
    health_drink_presets: () => own("health_drink_presets"),
    health_meals: () => own("health_meals"),
    health_goals: () => own("health_goals", { order: "user_id" }),
    routines: () => own("routines", { optional: true }),
    routine_checks: () => own("routine_checks", { optional: true, order: "day" }),
    time_activities: () => own("time_activities", { optional: true }),
    time_entries: () => own("time_entries", { optional: true }),
    outings: () => all("outings", { optional: true }),
    radio_songs: () => own("radio_songs", { optional: true }),
    fit_exercises: () => own("fit_exercises"),
    fit_plans: () => own("fit_plans"),
    fit_plan_items: () => own("fit_plan_items"),
    fit_sessions: () => own("fit_sessions"),
    fit_sets: () => own("fit_sets"),
    mail_senders: () => own("mail_senders"),
  };
  const d: Record<string, Any[]> = {};
  const names = Object.keys(jobs);
  for (let i = 0; i < names.length; i += 8) {
    await Promise.all(names.slice(i, i + 8).map(async (k) => { d[k] = await jobs[k](); }));
  }

  // Unterpunkte nur zu Einträgen, die die Person sehen darf
  const keep = (child: string, col: string, parent: string) => { const ok = idSet(d[parent]); d[child] = d[child].filter((r: Any) => ok.has(r[col])); };
  keep("todo_attachments", "todo_id", "todos");
  keep("wiki_files", "page_id", "wiki_pages");
  keep("archive_deadlines", "doc_id", "archive_docs");
  keep("trip_items", "trip_id", "trips");
  keep("car_fuelings", "car_id", "cars");
  keep("car_costs", "car_id", "cars");
  d.task_contacts = await of("task_contacts", "task_id", d.todos.map((t: Any) => t.id), { order: "contact_id" });

  const profs = d.members.length ? await read("profiles", (q) => q.in("id", [...new Set(d.members.map((m: Any) => m.user_id))]), { cols: "id, display_name" }) : [];
  const { data: me } = await admin.from("profiles").select("*").eq("id", userId).maybeSingle();
  const { households, members, ...rest } = d;
  return {
    app: "Pichis Planner",
    format: 2,
    created_at: new Date().toISOString(),
    user_id: userId,
    hinweis: "Sicherung aller Daten, die diese Person sehen darf. Nicht enthalten: Fotos, PDFs und andere Dateien selbst (nur ihre Namen), Kalendertermine (liegen in iCloud), das Mail-Archiv (liegt in HiDrive), Teilnehmer von Terminen sowie Passwörter und Zugangsschlüssel.",
    nicht_gesichert: [...new Set(failed)],
    households,
    members: members.map((m: Any) => ({ ...m, name: profs.find((p: Any) => p.id === m.user_id)?.display_name || "" })),
    my_settings: me ? Object.fromEntries(Object.entries(me).filter(([k]) => !/secret|token|push/i.test(k))) : null,
    ...rest,
  };
}

const BACKUP_LABELS: [string, string[]][] = [
  ["Aufgaben", ["todos"]], ["Einkaufsartikel", ["shopping_items"]], ["Notizen", ["notes"]], ["Links", ["links"]], ["TV-Merkliste", ["tv_items"]], ["Budget-Buchungen", ["budget_entries"]],
  ["Geburtstage", ["birthdays"]], ["Kontakte", ["contacts"]], ["Wiki-Seiten", ["wiki_pages"]], ["Archiv-Dokumente (nur Angaben)", ["archive_docs"]],
  ["Medien", ["media"]], ["Bücher (nur Angaben)", ["books"]], ["Nachrichten", ["messages"]], ["Tagebuch-Einträge", ["journal"]], ["Mein-Tag-Gespräche", ["my_day"]],
  ["Rezepte", ["recipes"]], ["Essensplan-Einträge", ["meal_plan"]], ["Reisen und Packlisten", ["trips"]], ["Autos", ["cars"]], ["Tankungen und Autokosten", ["car_fuelings", "car_costs"]],
  ["Abos und Verträge", ["subscriptions"]], ["Wünsche und Geschenkideen", ["gift_wishes"]], ["Trainings", ["fit_sessions"]],
  ["Gewichtseinträge", ["health_weight"]], ["Mahlzeiten", ["health_meals"]], ["Getränke", ["health_drinks"]], ["Routinen", ["routines"]], ["Erfasste Zeiten", ["time_entries"]], ["Ausflugsideen", ["outings"]], ["Gemerkte Radiotitel", ["radio_songs"]],
];
function backupCounts(b: Any): [string, number][] {
  return BACKUP_LABELS.map(([label, keys]) => [label, keys.reduce((n, k) => n + (b[k] || []).length, 0)] as [string, number]).filter(([, n]) => n);
}

async function gzip(s: string) {
  return new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

async function sendBackup(admin: Any, userId: string, name: string) {
  const { data: u, error } = await admin.auth.admin.getUserById(userId);
  if (error || !u?.user?.email) throw new UserError("Keine E-Mail-Adresse gefunden.", 500);
  const b = await buildBackup(admin, userId);
  const json = JSON.stringify(b, null, 1);
  // Große Sicherungen gepackt schicken (.gz öffnen Mac und Windows per Doppelklick)
  const zipped = json.length > 5 * 1024 * 1024 ? await gzip(json) : null;
  if (zipped && zipped.length > 15 * 1024 * 1024) throw new UserError("Die Sicherung ist zu groß für eine E-Mail – bitte in der App herunterladen.", 413);
  const today = berlinParts(new Date()).date;
  const counts = backupCounts(b);
  const list = counts.map(([k, n]) => `${n} ${k}`).join(", ");
  const subject = `Sicherung Pichis Planner – ${shortDate(today)}`;
  const text = `Hallo ${name || ""},

im Anhang ist die Sicherung deiner Daten aus Pichis Planner vom ${shortDate(today)}.
Enthalten: ${list || "keine Einträge"}.
${b.nicht_gesichert.length ? `\nAchtung: Diese Bereiche konnten nicht gelesen werden und fehlen: ${b.nicht_gesichert.join(", ")}.\n` : ""}
Bitte die Datei gut aufheben (z. B. in iCloud Drive). Nicht enthalten sind Fotos und PDFs selbst, Kalendertermine (iCloud) und das Mail-Archiv (HiDrive).
`;
  const html = `<!doctype html><html lang="de"><body style="margin:0;background:#F6F1E8;font:15px/1.5 -apple-system,Segoe UI,Arial,sans-serif;color:#1F2A27">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<p style="font:600 12px -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;text-transform:uppercase;letter-spacing:.06em;margin:0">Pichis Planner</p>
<h1 style="font:700 22px Georgia,serif;margin:6px 0 12px">💾 Deine Sicherung</h1>
<p>Hallo ${esc(name || "")}, im Anhang ist die Sicherung deiner Daten vom ${esc(shortDate(today))}.</p>
<p style="background:#FFFDF9;border:1px solid #E2D9CA;border-radius:12px;padding:12px 16px">${counts.map(([k, n]) => `<b>${n}</b> ${esc(k)}`).join(" · ") || "Keine Einträge"}</p>
${b.nicht_gesichert.length ? `<p style="border:1px solid #B5402B;border-radius:12px;padding:12px 16px">⚠️ Diese Bereiche konnten nicht gelesen werden und fehlen: ${esc(b.nicht_gesichert.join(", "))}</p>` : ""}
<p style="color:#6B706B;font-size:13px">Bitte die Datei gut aufheben, z. B. in iCloud Drive. Nicht enthalten sind Fotos und PDFs selbst (nur ihre Namen), Kalendertermine (iCloud) und das Mail-Archiv (HiDrive). Die Sicherung kannst du in der App unter Einstellungen abschalten.</p>
</div></body></html>`;
  await sendMail(u.user.email, subject, html, text, [zipped
    ? { name: `pichis-planner-sicherung-${today}.json.gz`, type: "application/gzip", bytes: zipped }
    : { name: `pichis-planner-sicherung-${today}.json`, type: "application/json", content: json }]);
  return { sent: true, to: u.user.email, counts, failed: b.nicht_gesichert };
}

async function backupRun(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0, failed: 0 };
  if (now.time < "06:00") return result;
  const monthStart = now.date.slice(0, 8) + "01";
  const { data: users, error } = await admin.from("profiles").select("id, display_name, backup_last").eq("backup_enabled", true);
  if (error) {
    if (/backup_/.test(error.message || "")) return result;   // Schritt 28 noch nicht eingespielt
    throw error;
  }
  for (const p of users || []) {
    if (p.backup_last && p.backup_last >= monthStart) continue;   // diesen Monat schon gesichert
    result.checked++;
    await admin.from("profiles").update({ backup_last: now.date }).eq("id", p.id);
    try { await sendBackup(admin, p.id, p.display_name); result.sent++; }
    catch (err) {
      result.failed++;
      console.error("Sicherung für", p.id, err);
      // Nicht still scheitern: kurz Bescheid geben
      try {
        const { data: u } = await admin.auth.admin.getUserById(p.id);
        const why = err instanceof UserError ? err.message : "Unerwarteter Fehler.";
        const msg = "Die monatliche Sicherung von Pichis Planner hat nicht geklappt. Bitte in der App unter Einstellungen, Sicherung selbst herunterladen.";
        if (u?.user?.email) await sendMail(u.user.email, "Sicherung Pichis Planner fehlgeschlagen", `<!doctype html><html lang="de"><body><p>${esc(msg)}</p><p>Grund: ${esc(why)}</p></body></html>`, `${msg}\n\nGrund: ${why}\n`);
      } catch (e2) { console.error("Hinweis zur Sicherung:", e2); }
    }
  }
  return result;
}

// ---------------------------------------------------------------------
// Ortssuche für Termine (Ersatz, wenn OpenStreetMap nichts findet) – TomTom
// ---------------------------------------------------------------------
async function tomtomPlaces(q: string, lat?: number, lon?: number) {
  const key = (Deno.env.get("TOMTOM_API_KEY") || "").trim();
  if (!key) return [];
  q = String(q || "").trim().slice(0, 120);
  if (q.length < 3) return [];
  const url = new URL(`https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json`);
  url.searchParams.set("key", key);
  url.searchParams.set("language", "de-DE");
  url.searchParams.set("typeahead", "true");
  url.searchParams.set("limit", "6");
  url.searchParams.set("countrySet", "DE,AT,CH,NL,FR,IT,ES,LU,BE,DK,PL,CZ,HR,GR,PT");
  const la = Number(lat), lo = Number(lon);
  // ohne Standort: Rhein-Main als Mittelpunkt
  url.searchParams.set("lat", String(Number.isFinite(la) && la ? la : 50.0));
  url.searchParams.set("lon", String(Number.isFinite(lo) && lo ? lo : 8.27));
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  const j = await res.json();
  const seen = new Set<string>();
  return (j.results || []).map((r: Any) => {
    const a = r.address || {};
    const street = [a.streetName, a.streetNumber].filter(Boolean).join(" ");
    const town = [a.postalCode, a.municipality || a.localName].filter(Boolean).join(" ");
    const parts = [r.poi && r.poi.name, street, town, a.countryCode && a.countryCode !== "DE" ? a.country : ""].filter(Boolean);
    return [...new Set(parts)].join(", ");
  }).filter((l: string) => l && !seen.has(l) && seen.add(l));
}

// ---------------------------------------------------------------------
// Fahrtzeit mit Verkehrslage (TomTom) – Mitteilung vor der Abfahrt
// ---------------------------------------------------------------------

async function tomtomRoute(from: { lat: number; lon: number }, to: { lat: number; lon: number }) {
  const key = (Deno.env.get("TOMTOM_API_KEY") || "").trim();
  if (!key) throw new UserError("Secret TOMTOM_API_KEY fehlt in Supabase.", 503);
  const ok = (p: Any) => p && Number.isFinite(+p.lat) && Number.isFinite(+p.lon) && Math.abs(+p.lat) <= 90 && Math.abs(+p.lon) <= 180;
  if (!ok(from) || !ok(to)) throw new UserError("Bitte Start und Ziel aus der Vorschlagsliste wählen.");
  const loc = `${(+from.lat).toFixed(5)},${(+from.lon).toFixed(5)}:${(+to.lat).toFixed(5)},${(+to.lon).toFixed(5)}`;
  const url = `https://api.tomtom.com/routing/1/calculateRoute/${loc}/json?key=${encodeURIComponent(key)}&traffic=true&travelMode=car&routeType=fastest&computeTravelTimeFor=all`;
  const res = await fetch(url);
  if (res.status === 403 || res.status === 401) throw new UserError("Der TomTom-Schlüssel wird nicht akzeptiert.", 502);
  if (!res.ok) throw new UserError(`TomTom meldet einen Fehler (${res.status}).`, 502);
  const data = await res.json();
  const s = data?.routes?.[0]?.summary;
  if (!s) throw new UserError("Keine Route gefunden.", 502);
  const minutes = Math.round((s.travelTimeInSeconds || 0) / 60);
  const delay = Math.round((s.trafficDelayInSeconds || 0) / 60);
  const usual = s.noTrafficTravelTimeInSeconds ? Math.round(s.noTrafficTravelTimeInSeconds / 60) : Math.max(0, minutes - delay);
  return { minutes, delay, usual, km: Math.round((s.lengthInMeters || 0) / 100) / 10 };
}

function addMinutes(hhmm: string, min: number) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = ((h * 60 + m + min) % 1440 + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}
const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const shortPlace = (s: string) => String(s || "").split(",")[0].trim().slice(0, 40) || "Ziel";

function commuteMessage(r: Any, depart: string, toName: string) {
  const arrive = addMinutes(depart, r.minutes);
  const jam = r.delay >= 10;
  return {
    title: `${jam ? "⚠️ Stau" : "🚗"} ${r.minutes} Min. bis ${shortPlace(toName)}`,
    body: `Abfahrt ${depart} → Ankunft ca. ${arrive} Uhr · ${String(r.km).replace(".", ",")} km` +
      (r.delay >= 2 ? ` · +${r.delay} Min. durch Verkehr` : " · freie Fahrt"),
  };
}

async function commuteReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, commute_from, commute_from_lat, commute_from_lon, commute_to, commute_to_lat, commute_to_lon, commute_days, commute_time, commute_return_time, commute_lead, commute_last, commute_return_last")
    .eq("commute_enabled", true);
  if (error) {
    if (/commute_/.test(error.message || "")) return result;   // Schritt 27 noch nicht eingespielt
    throw error;
  }
  const [y, mo, d] = now.date.split("-").map(Number);
  const dow = (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() + 6) % 7 + 1;   // 1 = Mo
  const nowMin = minutesOf(now.time);

  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of users || []) {
    if (!(p.commute_days || []).includes(dow)) continue;
    if (p.commute_from_lat == null || p.commute_to_lat == null) continue;
    const trips = [
      { kind: "hin", time: p.commute_time, last: p.commute_last, col: "commute_last",
        from: { lat: p.commute_from_lat, lon: p.commute_from_lon }, to: { lat: p.commute_to_lat, lon: p.commute_to_lon },
        fromName: p.commute_from, toName: p.commute_to },
      { kind: "zurueck", time: p.commute_return_time, last: p.commute_return_last, col: "commute_return_last",
        from: { lat: p.commute_to_lat, lon: p.commute_to_lon }, to: { lat: p.commute_from_lat, lon: p.commute_from_lon },
        fromName: p.commute_to, toName: p.commute_from },
    ];
    for (const t of trips) {
      if (!t.time || t.last === now.date) continue;
      const depart = String(t.time).slice(0, 5);
      const notifyAt = minutesOf(depart) - (p.commute_lead ?? 15);
      // im Zeitfenster: ab „Vorlauf vor Abfahrt“ bis 30 Min. nach Abfahrt
      if (nowMin < notifyAt || nowMin > minutesOf(depart) + 30) continue;
      result.checked++;
      await admin.from("profiles").update({ [t.col]: now.date }).eq("id", p.id);
      if (!keys?.publicKey) continue;
      let r: Any;
      try { r = await tomtomRoute(t.from, t.to); } catch (err) { console.warn("Fahrtzeit:", err); continue; }
      const msg = commuteMessage(r, depart, t.toName);
      const maps = `https://maps.apple.com/?saddr=${t.from.lat},${t.from.lon}&daddr=${t.to.lat},${t.to.lon}&dirflg=d`;
      const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
      const gone: string[] = [];
      for (const s of subs || []) {
        try {
          const status = await sendPush(s, { ...msg, url: maps, tag: `commute-${t.kind}-${now.date}` }, keys, pushSubject());
          if (status === 404 || status === 410) gone.push(s.id);
          else if (status >= 200 && status < 300) result.sent++;
        } catch (err) {
          console.warn("Fahrtzeit-Push fehlgeschlagen", err);
        }
      }
      if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
    }
  }
  return result;
}

// ---------------------------------------------------------------------
// Aufgaben-Erinnerungen per Push (zur eingestellten Zeit)
// ---------------------------------------------------------------------

// TV-Merkliste: Mitteilung rund 15 Minuten vor Beginn
async function tvReminders(admin: Any) {
  const result = { due: 0, sent: 0 };
  const now = Date.now();
  // knapp unter 20 Minuten: So kommt sie auch bei einem Zeitplan von 15 Minuten immer vor dem Start
  const { data: items, error } = await admin.from("tv_items").select("id, user_id, title, channel, starts_at")
    .is("reminded_at", null).eq("is_seen", false)
    .gte("starts_at", new Date(now - 5 * 60e3).toISOString()).lte("starts_at", new Date(now + 19.5 * 60e3).toISOString()).limit(200);
  if (error) {
    if (/tv_items/.test(error.message || "")) return result;   // SQL noch nicht eingespielt
    throw error;
  }
  if (!items || !items.length) return result;
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;
  for (const x of items) {
    result.due++;
    // zuerst merken, damit es auch bei Fehlern keine doppelten Mitteilungen gibt
    const { error: e1 } = await admin.from("tv_items").update({ reminded_at: new Date().toISOString() }).eq("id", x.id);
    if (e1 || !keys?.publicKey) continue;
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", x.user_id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, {
          title: "📺 " + String(x.title).slice(0, 120),
          body: [berlinParts(new Date(x.starts_at)).time + " Uhr", x.channel].filter(Boolean).join(" · "),
          url: "/#/tv", tag: "tv-" + x.id,
        }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) { console.warn("TV-Push fehlgeschlagen", err); }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

async function todoReminders(admin: Any) {
  const result = { due: 0, sent: 0 };
  const nowIso = new Date().toISOString();
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();   // ältere verpasste nicht mehr nachholen
  const { data: todos, error } = await admin.from("todos")
    .select("id, title, due_date, due_time, is_private, assigned_to, created_by, remind_at")
    .lte("remind_at", nowIso).gte("remind_at", since)
    .is("reminded_at", null).eq("is_done", false)
    .limit(200);
  if (error) {
    if (/remind_at|reminded_at/.test(error.message || "")) return result;   // Schritt 25 noch nicht eingespielt
    throw error;
  }
  if (!todos || !todos.length) return result;

  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;
  const today = berlinParts(new Date()).date;

  for (const t of todos) {
    result.due++;
    // sofort als erledigt markieren – so gibt es auch bei Fehlern keine Doppel-Mitteilungen
    await admin.from("todos").update({ reminded_at: nowIso }).eq("id", t.id);
    if (!keys?.publicKey) continue;
    const userId = t.is_private ? t.created_by : (t.assigned_to || t.created_by);
    let when = "";
    if (t.due_date) {
      const day = t.due_date === today ? "heute" : t.due_date === addDaysIso(today, 1) ? "morgen" : shortDate(t.due_date);
      when = `Fällig ${day}${t.due_time ? " um " + String(t.due_time).slice(0, 5) + " Uhr" : ""}`;
    }
    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", userId);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, {
          title: "⏰ " + String(t.title).slice(0, 120),
          body: when || "Erinnerung an deine Aufgabe",
          url: "/#/aufgaben",
          tag: "todo-" + t.id,
        }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Aufgaben-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

// ---------------------------------------------------------------------
// „Mein Tag“-Erinnerung per Push (nur wenn heute noch nichts geschrieben)
// ---------------------------------------------------------------------

const MYDAY_QUESTIONS = [
  "Was hat dich heute beschäftigt?",
  "Was ist dir heute durch den Kopf gegangen?",
  "Wie war dein Tag – was ist hängen geblieben?",
  "Worüber hast du heute am meisten nachgedacht?",
  "Was hat dich heute gefreut – und was hat dich Kraft gekostet?",
  "Gab es heute einen Moment, der dir wichtig war?",
  "Was nimmst du aus dem heutigen Tag mit?",
  "Was hat dich heute überrascht?",
  "Was liegt dir heute Abend noch auf dem Herzen?",
  "Worauf bist du heute ein bisschen stolz?",
  "Was hat dich heute geärgert oder gestresst?",
  "Mit wem hattest du heute ein gutes Gespräch?",
  "Was würdest du an heute gern noch einmal anders machen?",
  "Was beschäftigt dich, wenn du an morgen denkst?",
];
// gleiche Frage wie in der App (Tag im Jahr + Jahr)
function mydayQuestion(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  const doy = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 86400000);
  return MYDAY_QUESTIONS[(doy + y) % MYDAY_QUESTIONS.length];
}

async function mydayReminders(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0, skipped: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, myday_reminder_time, myday_reminder_last")
    .eq("myday_reminder", true);
  if (error) {
    if (/myday_reminder/.test(error.message || "")) return result;   // Schritt 22 noch nicht eingespielt
    throw error;
  }
  const due = (users || []).filter((p: Any) =>
    p.myday_reminder_last !== now.date && String(p.myday_reminder_time).slice(0, 5) <= now.time);
  if (!due.length) return result;

  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow?.value;

  for (const p of due) {
    result.checked++;
    await admin.from("profiles").update({ myday_reminder_last: now.date }).eq("id", p.id);
    const { data: entry } = await admin.from("my_day").select("messages").eq("user_id", p.id).eq("day", now.date).maybeSingle();
    if ((entry?.messages || []).some((m: Any) => m.role === "user")) { result.skipped++; continue; }
    if (!keys?.publicKey) { result.skipped++; continue; }

    const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", p.id);
    const gone: string[] = [];
    for (const s of subs || []) {
      try {
        const status = await sendPush(s, {
          title: "💭 Mein Tag",
          body: mydayQuestion(now.date),
          url: "/#/meintag",
          tag: "myday-" + now.date,
        }, keys, pushSubject());
        if (status === 404 || status === 410) gone.push(s.id);
        else if (status >= 200 && status < 300) result.sent++;
      } catch (err) {
        console.warn("Mein-Tag-Push fehlgeschlagen", err);
      }
    }
    if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  }
  return result;
}

function pushSubject() {
  const s = Deno.env.get("PUSH_CONTACT") || Deno.env.get("SMTP_USER") || "";
  return s.startsWith("mailto:") || s.startsWith("https:") ? s : `mailto:${s || "admin@example.com"}`;
}

// ---------------------------------------------------------------------
// Wochenrückblick (Schritt 52): die letzten 7 Tage + Ausblick auf die nächsten 7
// Jede Person bekommt nur, was sie sehen darf; Training, Gewicht, Wasser sind privat.
// ---------------------------------------------------------------------
const WD = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const wdOf = (iso: string) => WD[new Date(iso + "T12:00:00Z").getUTCDay()];
const de1 = (n: number, d = 1) => Number(n).toLocaleString("de-DE", { minimumFractionDigits: d, maximumFractionDigits: d });
const euro = (n: number) => Number(n).toLocaleString("de-DE", { style: "currency", currency: "EUR" });
const ok = async (p: Promise<Any>) => { try { const r = await p; return r.error ? [] : (r.data || []); } catch { return []; } };

async function collectWeekly(admin: Any, userId: string, name: string, today: string) {
  const from = addDaysIso(today, -6), to = today;                 // Rückblick: 7 Tage bis heute
  const nFrom = addDaysIso(today, 1), nTo = addDaysIso(today, 7);  // Ausblick: die nächsten 7 Tage
  const fromTs = berlinMidnight(from).toISOString(), toTs = berlinMidnight(addDaysIso(today, 1)).toISOString();
  const { data: hm } = await admin.from("household_members").select("household_id").eq("user_id", userId);
  const hids: string[] = (hm || []).map((x: Any) => x.household_id);
  const H = hids.length ? hids : ["00000000-0000-0000-0000-000000000000"];

  // ✅ Aufgaben
  const doneTodos = (await ok(admin.from("todos").select("title, priority, is_private, created_by, done_at")
    .in("household_id", H).eq("is_done", true).gte("done_at", fromTs).lt("done_at", toTs)))
    .filter((t: Any) => !t.is_private || t.created_by === userId);
  const openTodos = (await ok(admin.from("todos").select("title, due_date, priority, is_private, created_by")
    .in("household_id", H).eq("is_done", false).lte("due_date", today)))
    .filter((t: Any) => !t.is_private || t.created_by === userId);
  const nextTodos = (await ok(admin.from("todos").select("title, due_date, due_time, priority, is_private, created_by")
    .in("household_id", H).eq("is_done", false).gte("due_date", nFrom).lte("due_date", nTo).order("due_date")))
    .filter((t: Any) => !t.is_private || t.created_by === userId);

  // 🏋️ Training (privat)
  const sessions = await ok(admin.from("fit_sessions").select("id, plan_name, started_at, finished_at")
    .eq("user_id", userId).gte("started_at", fromTs).lt("started_at", toTs).not("finished_at", "is", null));
  let training: Any = null;
  if (sessions.length) {
    const ids = sessions.map((s: Any) => s.id);
    const sets = await ok(admin.from("fit_sets").select("session_id, exercise_id, reps, weight").in("session_id", ids));
    const exIds = [...new Set(sets.map((s: Any) => s.exercise_id))];
    const exs = await ok(admin.from("fit_exercises").select("id, name").in("id", exIds.length ? exIds : ["00000000-0000-0000-0000-000000000000"]));
    const exName = new Map(exs.map((e: Any) => [e.id, e.name]));
    // Bestleistung = schwerer als alles vor dieser Woche
    const prs: string[] = [];
    for (const id of exIds) {
      const week = sets.filter((s: Any) => s.exercise_id === id && s.reps > 0);
      const top = Math.max(...week.map((s: Any) => +s.weight));
      const before = await ok(admin.from("fit_sets").select("weight").eq("user_id", userId).eq("exercise_id", id).gt("reps", 0)
        .lt("created_at", fromTs).order("weight", { ascending: false }).limit(1));
      if (before.length && top > +before[0].weight) prs.push(`${exName.get(id) || "Übung"} ${de1(top, top % 1 ? 1 : 0)} kg`);
    }
    const minutes = sessions.reduce((a: number, s: Any) => a + Math.max(0, (Date.parse(s.finished_at) - Date.parse(s.started_at)) / 60000), 0);
    training = { count: sessions.length, sets: sets.length, minutes: Math.round(minutes), prs,
      days: sessions.map((s: Any) => `${wdOf(berlinParts(new Date(s.started_at)).date)} ${s.plan_name || "Training"}`) };
  }

  // ❤️ Gesundheit (privat)
  const drinks = await ok(admin.from("health_drinks").select("day, water_ml").eq("user_id", userId).gte("day", from).lte("day", to));
  const { data: prof } = await admin.from("profiles").select("water_goal_ml").eq("id", userId).maybeSingle();
  const goal = Number(prof?.water_goal_ml) || 2000;
  let water: Any = null;
  if (drinks.length) {
    const perDay = new Map<string, number>();
    for (const d of drinks) perDay.set(d.day, (perDay.get(d.day) || 0) + (Number(d.water_ml) || 0));
    // nur Tage, an denen etwas eingetragen wurde
    const logged = [...perDay.entries()].filter(([, v]) => v > 0).sort();
    if (logged.length) water = { avg: logged.reduce((a, [, v]) => a + v, 0) / logged.length, goal, days: logged.length,
      hit: logged.filter(([, v]) => v >= goal).length, low: logged.filter(([, v]) => v < goal * 0.6).map(([d]) => wdOf(d)) };
  }
  const weights = await ok(admin.from("health_weight").select("day, kg").eq("user_id", userId).gte("day", addDaysIso(today, -13)).lte("day", to));
  let weight: Any = null;
  const wNow = weights.filter((w: Any) => w.day >= from), wPrev = weights.filter((w: Any) => w.day < from);
  if (wNow.length) {
    const avg = (l: Any[]) => l.reduce((a, w) => a + Number(w.kg), 0) / l.length;
    weight = { now: avg(wNow), prev: wPrev.length ? avg(wPrev) : null };
  }

  // 📚 Bücher (eigene „gelesen“-Markierungen)
  const reads = await ok(admin.from("book_reads").select("read_at, books(title, author)").eq("user_id", userId).gte("read_at", fromTs).lt("read_at", toTs));
  const books = reads.map((r: Any) => r.books).filter(Boolean);

  // 🚗 Tanken (sichtbare Autos)
  const cars = (await ok(admin.from("cars").select("id, name, is_private, created_by").in("household_id", H)))
    .filter((c: Any) => !c.is_private || c.created_by === userId);
  let fuel: Any = null;
  if (cars.length) {
    const f = await ok(admin.from("car_fuelings").select("car_id, liters, total, price_l").in("car_id", cars.map((c: Any) => c.id)).gte("day", from).lte("day", to));
    if (f.length) fuel = { count: f.length, liters: f.reduce((a: number, x: Any) => a + Number(x.liters), 0),
      cost: f.reduce((a: number, x: Any) => a + (x.total != null ? Number(x.total) : x.price_l != null ? Number(x.price_l) * Number(x.liters) : 0), 0) };
  }

  // 🗄️ Neu im Archiv
  const docs = (await ok(admin.from("archive_docs").select("title, category, is_private, created_by").in("household_id", H)
    .gte("created_at", fromTs).lt("created_at", toTs).order("created_at", { ascending: false })))
    .filter((d: Any) => !d.is_private || d.created_by === userId);

  // 🎧 Neue Musik dieser Woche (gefolgte Künstler)
  const music = await ok(admin.from("media_items").select("type, title, creator, release_date, url").in("household_id", H)
    .eq("note", MUSIC_NOTE).gte("created_at", fromTs).lt("created_at", toTs).order("release_date", { ascending: false }).limit(12));

  // ---- Ausblick ----
  let events: Any[] = [];
  try {
    const r = await actionEvents(admin, userId, { start: berlinMidnight(nFrom).toISOString(), end: berlinMidnight(addDaysIso(nTo, 1)).toISOString() });
    const seen = new Set<string>();
    events = (r.events || []).filter((e: Any) => { const k = `${e.uid}|${e.start}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a: Any, b: Any) => String(a.start).localeCompare(String(b.start)));
  } catch (err) { console.warn("Wochenrückblick Kalender:", err); }
  const meals = (await ok(admin.from("meal_plan").select("*, recipes(name)").in("household_id", H).gte("day", nFrom).lte("day", nTo).order("day")))
    .filter((x: Any) => !Array.isArray(x.eaters) || !x.eaters.length || x.eaters.includes(userId))
    .map((x: Any) => ({ day: x.day, name: (x.recipes && x.recipes.name) || x.title })).filter((x: Any) => x.name);
  const bdays = (await upcomingBirthdays(admin, userId, hids, nFrom, 6));
  const waste = await ok(admin.from("waste_dates").select("day, kind, title").in("household_id", H).gte("day", nFrom).lte("day", nTo).order("day"));
  const deadlines = (await ok(admin.from("archive_deadlines").select("kind, title, due_date, archive_docs(is_private, created_by)")
    .in("household_id", H).eq("done", false).gte("due_date", nFrom).lte("due_date", addDaysIso(today, 14)).order("due_date")))
    .filter((x: Any) => !x.archive_docs || !x.archive_docs.is_private || x.archive_docs.created_by === userId);

  return { name, today, from, to, nFrom, nTo, music, doneTodos, openTodos, nextTodos, training, water, weight, books, fuel, docs, events, meals, bdays, waste, deadlines };
}

// Kurze Zusammenfassung von der KI (optional, ca. 0,1 Cent)
async function weeklyAiIntro(w: Any) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return "";
  const facts = [
    `Aufgaben erledigt: ${w.doneTodos.length}, offen/überfällig: ${w.openTodos.length}`,
    w.training ? `Trainings: ${w.training.count} (${w.training.sets} Sätze)${w.training.prs.length ? ", Bestleistungen: " + w.training.prs.join(", ") : ""}` : "kein Training eingetragen",
    w.water ? `Wasser: Ø ${Math.round(w.water.avg)} ml/Tag, Ziel ${w.water.goal} ml an ${w.water.hit} von ${w.water.days} eingetragenen Tagen erreicht${w.water.low.length ? ", wenig getrunken: " + w.water.low.join(", ") : ""}` : "",
    w.weight ? `Gewicht Ø ${de1(w.weight.now)} kg${w.weight.prev ? ` (Vorwoche ${de1(w.weight.prev)} kg)` : ""}` : "",
    w.books.length ? `Bücher gelesen: ${w.books.map((b: Any) => b.title).join(", ")}` : "",
    w.fuel ? `getankt: ${w.fuel.count}× für ${euro(w.fuel.cost)}` : "",
    `nächste Woche: ${w.events.length} Termine${w.bdays.length ? ", Geburtstage: " + w.bdays.map((b: Any) => b.name).join(", ") : ""}${w.deadlines.length ? ", Fristen: " + w.deadlines.length : ""}`,
  ].filter(Boolean).join("\n");
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: ctrl.signal,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 200,
        system: "Du schreibst für eine private Familien-App den Einstieg eines Wochenrückblicks: 1–2 kurze, freundliche Sätze auf Deutsch, per Du, ohne Anrede, ohne Emojis am Anfang, keine Ratschläge zu Gesundheit oder Gewicht, nichts erfinden – nur aus den Fakten.",
        messages: [{ role: "user", content: `Fakten der Woche von ${w.name || "der Person"}:\n${facts}` }] }),
    });
    clearTimeout(t);
    if (!res.ok) return "";
    const j = await res.json();
    return String((j.content || []).map((c: Any) => c.text || "").join("")).trim().slice(0, 400);
  } catch { return ""; }
}

function renderWeekly(w: Any, intro: string, appUrl: string) {
  const range = `${shortDate(w.from)} – ${shortDate(w.to)}`;
  const subject = `Dein Wochenrückblick: ${range}`;
  const section = (icon: string, title: string, body: string) => `
    <tr><td style="padding:22px 0 8px;font:600 13px/1.2 -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B;text-transform:uppercase;letter-spacing:.05em">${icon} ${esc(title)}</td></tr>
    <tr><td style="background:#FFFDF9;border:1px solid #E2D9CA;border-radius:12px;padding:6px 16px">${body}</td></tr>`;
  const row = (left: string, main: string, sub = "", color = "#2F5D50") => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #EFE8DC"><tr>
      <td width="4" style="background:${esc(color)};border-radius:2px"></td>
      <td width="92" valign="top" style="padding:10px 8px 10px 10px;font:600 13px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B">${left}</td>
      <td valign="top" style="padding:10px 0;font:15px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#1F2A27">${main}${sub ? `<div style="font-size:13px;color:#6B706B;margin-top:2px">${sub}</div>` : ""}</td>
    </tr></table>`;
  const text: string[] = [`Hallo ${w.name}!`, `Dein Wochenrückblick ${range}`, ""];
  if (intro) text.push(intro, "");
  const parts: string[] = [];

  // Rückblick
  const back: string[] = [];
  if (w.doneTodos.length || w.openTodos.length) {
    const top = w.doneTodos.sort((a: Any, b: Any) => (b.priority || 0) - (a.priority || 0)).slice(0, 5).map((t: Any) => esc(t.title)).join(" · ");
    back.push(row("Aufgaben", `<strong>${w.doneTodos.length} erledigt</strong>${w.openTodos.length ? ` · ${w.openTodos.length} offen/überfällig` : ""}`, top, "#2F5D50"));
    text.push(`AUFGABEN: ${w.doneTodos.length} erledigt, ${w.openTodos.length} offen/überfällig`);
  }
  if (w.training) {
    back.push(row("Training", `<strong>${w.training.count}× trainiert</strong> · ${w.training.sets} Sätze · ${w.training.minutes} Min.`,
      esc(w.training.days.join(" · ")) + (w.training.prs.length ? `<br>🏆 Neue Bestleistung: ${w.training.prs.map(esc).join(", ")}` : ""), "#DC2626"));
    text.push(`TRAINING: ${w.training.count}x, ${w.training.sets} Sätze${w.training.prs.length ? ", Bestleistungen: " + w.training.prs.join(", ") : ""}`);
  }
  if (w.water) {
    back.push(row("Wasser", `<strong>Ø ${de1(w.water.avg / 1000)} l</strong> pro Tag`, `Ziel (${de1(w.water.goal / 1000)} l) an ${w.water.hit} von ${w.water.days} Tagen erreicht${w.water.low.length ? ` · wenig: ${w.water.low.join(", ")}` : ""}`, "#0284C7"));
    text.push(`WASSER: Ø ${de1(w.water.avg / 1000)} l/Tag, Ziel an ${w.water.hit}/${w.water.days} Tagen`);
  }
  if (w.weight) {
    const diff = w.weight.prev != null ? w.weight.now - w.weight.prev : null;
    back.push(row("Gewicht", `<strong>Ø ${de1(w.weight.now)} kg</strong>${diff != null ? ` (${diff > 0 ? "+" : ""}${de1(diff)} kg zur Vorwoche)` : ""}`,
      "", "#0284C7"));
    text.push(`GEWICHT: Ø ${de1(w.weight.now)} kg${diff != null ? ` (${diff > 0 ? "+" : ""}${de1(diff)} kg)` : ""}`);
  }
  if (w.books.length) {
    back.push(row("Bücher", `<strong>${w.books.length === 1 ? "1 Buch" : w.books.length + " Bücher"} gelesen</strong>`, w.books.map((b: Any) => esc(b.title) + (b.author ? ` (${esc(b.author)})` : "")).join(" · "), "#7C3AED"));
    text.push(`BÜCHER: ${w.books.map((b: Any) => b.title).join(", ")}`);
  }
  if (w.fuel) {
    back.push(row("Tanken", `<strong>${w.fuel.count}× getankt</strong> · ${de1(w.fuel.liters)} l · ${euro(w.fuel.cost)}`, "", "#475569"));
    text.push(`TANKEN: ${w.fuel.count}x, ${de1(w.fuel.liters)} l, ${euro(w.fuel.cost)}`);
  }
  if (w.docs.length) {
    back.push(row("Archiv", `<strong>${w.docs.length} neue${w.docs.length === 1 ? "s Dokument" : " Dokumente"}</strong>`, w.docs.slice(0, 5).map((d: Any) => esc(d.title)).join(" · ") + (w.docs.length > 5 ? " …" : ""), "#B7791F"));
    text.push(`ARCHIV: ${w.docs.length === 1 ? "1 neues Dokument" : w.docs.length + " neue Dokumente"}`);
  }
  if (back.length) parts.push(section("📊", "Deine Woche", back.join("")));
  if (w.music && w.music.length) {
    parts.push(section("🎧", "Neue Musik", w.music.map((m: Any) => row(m.release_date ? shortDate(m.release_date) : "",
      `${m.url ? `<a href="${esc(m.url)}" style="color:#1F2A27;text-decoration:none">` : ""}<strong>${esc(m.title)}</strong>${m.url ? "</a>" : ""}`,
      `${esc(m.creator)}${m.type === "song" ? " · Single" : ""}`, "#DB2777")).join("")));
    text.push("", "NEUE MUSIK", ...w.music.map((m: Any) => `- ${m.creator} – ${m.title}${m.url ? " " + m.url : ""}`));
  }

  // Ausblick
  const ahead: string[] = [];
  text.push("", "NÄCHSTE WOCHE");
  const days = [...Array(7)].map((_, i) => addDaysIso(w.nFrom, i));
  for (const day of days) {
    const ev = w.events.filter((e: Any) => (e.all_day ? String(e.start).slice(0, 10) : berlinParts(new Date(e.start)).date) === day);
    const td = w.nextTodos.filter((t: Any) => t.due_date === day);
    const ml = w.meals.filter((m: Any) => m.day === day);
    const bd = w.bdays.filter((b: Any) => b.date === day);
    const ws = w.waste.filter((x: Any) => x.day === day);
    const dl = w.deadlines.filter((x: Any) => x.due_date === day);
    const lines: string[] = [];
    for (const e of ev.slice(0, 6)) lines.push(`${e.all_day ? "" : clock(new Date(e.start)) + " "}${esc(e.title)}`);
    if (ev.length > 6) lines.push(`… und ${ev.length - 6} weitere`);
    for (const b of bd) lines.push(`🎂 ${esc(b.name)}${b.age ? ` wird ${b.age}` : ""}`);
    for (const t of td.slice(0, 4)) lines.push(`✅ ${esc(t.title)}`);
    for (const x of dl) lines.push(`⏰ ${esc(x.title)}`);
    if (ws.length) lines.push(`🗑️ ${ws.map((x: Any) => esc(wasteName(x))).join(", ")}`);
    if (ml.length) lines.push(`🍽️ ${ml.map((m: Any) => esc(m.name)).join(", ")}`);
    if (!lines.length) continue;
    ahead.push(row(`${wdOf(day)} ${shortDate(day)}`, lines.join("<br>"), "", "#2F5D50"));
    text.push(`- ${wdOf(day)} ${shortDate(day)}: ${lines.join(" | ").replace(/<[^>]+>/g, "")}`);
  }
  parts.push(section("📅", "Nächste Woche", ahead.length ? ahead.join("") : row("", "Noch nichts eingetragen – eine ruhige Woche.")));
  const later = w.deadlines.filter((x: Any) => x.due_date > w.nTo);
  if (later.length) {
    parts.push(section("⏰", "Fristen danach", later.map((x: Any) => row(shortDate(x.due_date), `<strong>${esc(x.title)}</strong>`, "", "#B5402B")).join("")));
    text.push("", "FRISTEN DANACH", ...later.map((x: Any) => `- ${shortDate(x.due_date)}: ${x.title}`));
  }

  const html = `<!doctype html><html><body style="margin:0;background:#F4EFE6">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4EFE6"><tr><td align="center" style="padding:24px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
    <tr><td style="font:700 24px/1.2 Georgia,serif;color:#1F2A27">Hallo ${esc(w.name)}!</td></tr>
    <tr><td style="padding-top:4px;font:15px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#6B706B">Dein Wochenrückblick · ${esc(range)}</td></tr>
    ${intro ? `<tr><td style="padding-top:14px;font:16px/1.5 -apple-system,Segoe UI,Arial,sans-serif;color:#1F2A27">${esc(intro)}</td></tr>` : ""}
    ${parts.join("")}
    ${appUrl ? `<tr><td style="padding:24px 0 8px" align="center"><a href="${esc(appUrl)}" style="display:inline-block;background:#2F5D50;color:#fff;text-decoration:none;font:600 15px -apple-system,Segoe UI,Arial,sans-serif;padding:12px 22px;border-radius:99px">Planner öffnen</a></td></tr>` : ""}
    <tr><td style="padding-top:12px;font:12px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#8A8F88" align="center">Abbestellen: In Pichis Planner unter Einstellungen → Wochenrückblick.</td></tr>
  </table></td></tr></table></body></html>`;
  return { subject, html, text: text.join("\n") };
}

async function sendWeeklyFor(admin: Any, profile: Any, today: string) {
  const { data: u, error } = await admin.auth.admin.getUserById(profile.id);
  if (error || !u?.user?.email) throw new UserError("Keine E-Mail-Adresse gefunden.", 500);
  const w = await collectWeekly(admin, profile.id, profile.display_name || "", today);
  const intro = profile.weekly_ai === false ? "" : await weeklyAiIntro(w);
  const mail = renderWeekly(w, intro, Deno.env.get("APP_URL") || "");
  await sendMail(u.user.email, mail.subject, mail.html, mail.text);
  return { sent: true, to: u.user.email };
}

async function weeklyRun(admin: Any, now: { date: string; time: string }) {
  const result = { checked: 0, sent: 0, failed: 0 };
  const { data: users, error } = await admin.from("profiles")
    .select("id, display_name, weekly_day, weekly_time, weekly_ai, weekly_last_sent").eq("weekly_enabled", true);
  if (error) { if (/weekly_/.test(error.message || "")) return result; throw error; }
  const dow = new Date(now.date + "T12:00:00Z").getUTCDay();
  for (const p of users || []) {
    if (Number(p.weekly_day) !== dow || p.weekly_last_sent === now.date) continue;
    if (String(p.weekly_time || "18:00").slice(0, 5) > now.time) continue;
    result.checked++;
    await admin.from("profiles").update({ weekly_last_sent: now.date }).eq("id", p.id);
    try { await sendWeeklyFor(admin, p, now.date); result.sent++; }
    catch (err) { result.failed++; console.error("Wochenrückblick für", p.id, err); }
  }
  return result;
}

// ---------------------------------------------------------------------
// Neue Musik (Schritt 54): gefolgte Künstler bei Apple Music prüfen
// Neue Singles/Alben → „Neue Medien“ (ganze Familie) + Push an die Folgenden
// ---------------------------------------------------------------------
const MUSIC_NOTE = "🎧 Gefolgter Künstler";

async function itunes(path: string, params: Record<string, string>) {
  const url = new URL("https://itunes.apple.com/" + path);
  for (const [k, v] of Object.entries({ country: "DE", lang: "de_de", ...params })) url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "PichisPlanner/1.0" } });
  if (!res.ok) throw new Error("Apple Music antwortet nicht (" + res.status + ")");
  return (await res.json()).results || [];
}

async function artistSearch(q: string) {
  q = String(q || "").trim().slice(0, 100);
  if (q.length < 2) return [];
  const list = await itunes("search", { term: q, entity: "musicArtist", limit: "10" });
  return list.filter((a: Any) => a.artistId).map((a: Any) => ({
    id: a.artistId, name: a.artistName, genre: a.primaryGenreName || "", url: String(a.artistLinkUrl || "").split("?")[0] }));
}

function releaseOf(c: Any) {
  let title = String(c.collectionName || "").trim();
  let type = "album", kind = "Album";
  if (/ - Single$/i.test(title)) { title = title.replace(/ - Single$/i, ""); type = "song"; kind = "Single"; }
  else if (/ - EP$/i.test(title)) { title = title.replace(/ - EP$/i, ""); kind = "EP"; }
  return {
    id: String(c.collectionId), title, type, kind, artist: c.artistName || "",
    date: String(c.releaseDate || "").slice(0, 10), genre: c.primaryGenreName || "",
    image: String(c.artworkUrl100 || "").replace(/100x100bb/, "600x600bb"),
    url: String(c.collectionViewUrl || "").split("?")[0], tracks: c.trackCount || 0,
  };
}

async function artistReleases(appleId: number, limit = 25) {
  const list = await itunes("lookup", { id: String(appleId), entity: "album", limit: String(limit), sort: "recent" });
  return list.filter((c: Any) => c.wrapperType === "collection" && c.collectionId && c.releaseDate)
    .map(releaseOf).sort((a: Any, b: Any) => b.date.localeCompare(a.date));
}

// Prüft Künstler; neue Erscheinungen der letzten 30 Tage (bzw. ab 14 Tage vor dem Folgen) + Vorbestellungen
async function musicRun(admin: Any, now: { date: string; time: string }, onlyUser?: string) {
  const result = { checked: 0, added: 0, pushed: 0 };
  let q = admin.from("music_artists").select("*");
  if (onlyUser) q = q.eq("user_id", onlyUser);
  else q = q.or(`last_checked.is.null,last_checked.lt.${new Date(Date.now() - 20 * 3600000).toISOString()}`)
    .order("last_checked", { ascending: true, nullsFirst: true }).limit(15);
  const { data: rows, error } = await q;
  if (error) { if (/music_artists/.test(error.message || "")) return result; throw error; }
  const done = new Set<string>();   // Künstler × Haushalt nur einmal abfragen
  const newFor = new Map<string, string[]>();   // user_id → Zeilen für den Push
  for (const a of rows || []) {
    const k = `${a.apple_id}|${a.household_id}`;
    await admin.from("music_artists").update({ last_checked: new Date().toISOString() }).eq("id", a.id);
    if (done.has(k)) continue;
    done.add(k);
    result.checked++;
    let rel: Any[] = [];
    try { rel = await artistReleases(a.apple_id); } catch (err) { console.warn("Apple Music", a.name, err); continue; }
    // Wer im Haushalt folgt diesem Künstler? Ab wann zählt „neu“?
    const { data: fans } = await admin.from("music_artists").select("user_id, push, created_at")
      .eq("household_id", a.household_id).eq("apple_id", a.apple_id);
    const firstFollow = (fans || []).map((f: Any) => String(f.created_at).slice(0, 10)).sort()[0] || now.date;
    const from = [addDaysIso(firstFollow, -14), addDaysIso(now.date, -30)].sort()[1];
    const fresh = rel.filter((r: Any) => r.date >= from && r.date <= addDaysIso(now.date, 180));
    if (!fresh.length) continue;
    const { data: have } = await admin.from("media_items").select("source_id")
      .eq("household_id", a.household_id).eq("source", "apple").in("source_id", fresh.map((r: Any) => r.id));
    const known = new Set((have || []).map((h: Any) => h.source_id));
    // gleicher Titel schon da (z. B. Single → später als Album-Track)? Dann nicht doppelt
    const { data: same } = await admin.from("media_items").select("title, creator").eq("household_id", a.household_id)
      .in("title", fresh.map((r: Any) => r.title));
    const sameKey = new Set((same || []).map((x: Any) => `${x.title}|${x.creator}`.toLowerCase()));
    const add = fresh.filter((r: Any) => !known.has(r.id) && !sameKey.has(`${r.title}|${r.artist}`.toLowerCase()));
    if (!add.length) continue;
    const { error: insErr } = await admin.from("media_items").insert(add.map((r: Any) => ({
      household_id: a.household_id, type: r.type, title: r.title.slice(0, 300), creator: r.artist.slice(0, 300),
      release_date: r.date, genre: r.genre.slice(0, 80), image_url: r.image.slice(0, 1000), url: r.url.slice(0, 2000),
      description: r.kind === "Single" ? "Single" : `${r.kind}${r.tracks ? ` · ${r.tracks} Titel` : ""}`,
      note: MUSIC_NOTE, source: "apple", source_id: r.id, added_by: a.user_id })));
    if (insErr) { console.warn("Neue Musik speichern:", insErr.message); continue; }
    result.added += add.length;
    const lines = add.map((r: Any) => `${r.artist} – ${r.title}${r.kind !== "Album" ? ` (${r.kind})` : ""}${r.date > now.date ? ` · ab ${shortDate(r.date)}` : ""}`);
    for (const f of fans || []) if (f.push) newFor.set(f.user_id, [...(newFor.get(f.user_id) || []), ...lines]);
  }
  if (newFor.size) {
    const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
    const keys = keyRow?.value;
    if (keys) for (const [uid, lines] of newFor) {
      const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", uid);
      const gone: string[] = [];
      for (const s of subs || []) {
        try {
          const status = await sendPush(s, { title: lines.length === 1 ? "🎧 Neue Musik" : `🎧 ${lines.length}× neue Musik`,
            body: lines.slice(0, 4).join("\n") + (lines.length > 4 ? `\n… und ${lines.length - 4} weitere` : ""),
            url: "/#/medien", tag: "music-" + now.date }, keys, pushSubject());
          if (status === 404 || status === 410) gone.push(s.id);
          else if (status >= 200 && status < 300) result.pushed++;
        } catch (err) { console.warn("Musik-Push fehlgeschlagen", err); }
      }
      if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
    }
  }
  return result;
}

// ---------------------------------------------------------------------
// Dokumente aus dem Mail-Archiv (Schritt 53)
// Läuft mit dem Zeitplan: neue Mails mit Anhang auf Rechnungen, Verträge,
// Bescheide … prüfen (Regeln, kostenlos) und für Treffer einen KI-Vorschlag
// (Titel, Datum, Kategorie, Fristen) speichern. Die App legt dann mit einem
// Klick ab; die Tageszusammenfassung erwähnt neue Funde.
// ---------------------------------------------------------------------
const MAIL_DOC_KINDS: [string, RegExp][] = [
  ["Mahnung", /mahnung|zahlungserinnerung|payment reminder|overdue/i],
  ["Kündigung", /kündigung|kuendigung|kündigungsbestätigung/i],
  ["Rechnung", /rechnung|invoice|receipt|quittung|zahlungsbeleg|kaufbeleg|beleg\b|gutschrift|rechnungs-?nr|bill\b/i],
  ["Vertrag", /vertrag|vertragsunterlagen|vertragsbestätigung|police|versicherungsschein|nachtrag|auftragsbestätigung|vertragsänderung|mietvertrag/i],
  ["Bescheid", /bescheid|finanzamt|steuer-?id|steuerbescheid|behörde|stadtverwaltung|kreisverwaltung|bußgeld|amtsgericht|rentenversicherung|krankenkasse/i],
  ["Abrechnung", /abrechnung|kontoauszug|jahresabrechnung|nebenkosten|lohn|gehalt|entgelt|depotauszug|beitragsrechnung|verbrauchsabrechnung/i],
  ["Bestätigung", /bestätigung|bestaetigung|confirmation|zusage|buchungsbestätigung|anmeldebestätigung/i],
];
// PDFs, Word-Dateien und Fotos/Scans – aber keine Logos, Signaturen, eingebettete Bildchen
const MAIL_DOC_FILE = /\.(pdf|docx?|odt|jpe?g|png|heic|heif|tiff?)$/i;
const MAIL_DOC_JUNK = /^(image\d*|img_?\d{0,3}|logo|signatur|signature|unnamed|outlook-|icon|banner|facebook|instagram|twitter|linkedin|xing|youtube|spacer|pixel)/i;
const mailDocFiles = (names: Any) => (Array.isArray(names) ? names : []).filter((n: string) => MAIL_DOC_FILE.test(String(n)) && !MAIL_DOC_JUNK.test(String(n)));

const MAILDOC_TOOL = {
  name: "ablage",
  description: "Vorschlag für die Ablage des Dokuments aus dem Mail-Anhang im Familienarchiv.",
  input_schema: {
    type: "object",
    properties: {
      is_document: { type: "boolean", description: "false, wenn der Anhang kein ablagewürdiges Dokument ist (Werbung, Newsletter, Ticket-Logo, Foto ohne Belegcharakter)." },
      file: { type: "string", description: "Dateiname des Anhangs, der abgelegt werden soll – exakt wie in der Liste." },
      title: { type: "string", description: "Kurzer Titel nach dem Schema „Absender – Worum es geht – Zeitraum“, höchstens 80 Zeichen, ohne Datum und ohne Personennamen, z. B. „Stadtwerke Mainz – Jahresabrechnung Strom – 2025“." },
      doc_date: { type: "string", description: "Ausstellungsdatum des Dokuments als JJJJ-MM-TT; wenn nicht erkennbar, das Datum der Mail." },
      category: { type: "string", description: "Genau eine Kategorie. Bevorzugt eine aus der vorgegebenen Liste, nur wenn wirklich keine passt, eine neue kurze (1–3 Wörter)." },
      notes: { type: "string", description: "Höchstens 2 kurze Hinweise (Betrag, Frist, Garantie bis). Keine Konto-, Kunden-, Vertrags- oder Steuernummern, keine IBAN. Leer, wenn nichts Wichtiges." },
      deadlines: {
        type: "array",
        description: "Fristen NUR wenn sie im Dokument stehen oder sich eindeutig daraus berechnen lassen (Kündigung, Vertragsende, Garantie, Ablauf, Widerspruch). Sonst leer. Keine Zahlungsfristen.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["kuendigung", "vertragsende", "garantie", "ablauf", "frist"] },
            title: { type: "string" },
            due_date: { type: "string", description: "JJJJ-MM-TT" },
            renew_months: { type: "integer" },
            note: { type: "string" },
          },
          required: ["kind", "title", "due_date"],
        },
      },
    },
    required: ["is_document", "file", "title", "doc_date", "category", "notes", "deadlines"],
  },
};

const clipS = (s: Any, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const isoDay = (s: Any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(Date.parse(s + "T12:00:00Z")) ? String(s) : "";

async function mailDocSuggest(m: Any, cats: string[], key: string) {
  const files = mailDocFiles(m.attachment_names);
  const att = String(m.attachment_text || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const excerpt = att.length > 9000 ? att.slice(0, 7500) + "\n[…]\n" + att.slice(-1500) : att;
  const body = clipS(m.body_text, 1500);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: ctrl.signal,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-haiku-5-5", max_tokens: 900,
        system: `Du sortierst Dokumente aus Mail-Anhängen (Rechnungen, Verträge, Bescheide, Abrechnungen) für das private Familienarchiv einer Familie in Deutschland ein. Heute ist ${today}.
Halte dich an das, was in Mail und Anhang steht – erfinde nichts. Ist kein Anhangtext vorhanden (z. B. Foto oder Scan), schließe aus Betreff, Absender, Dateiname und Mailtext.
Kategorien zur Auswahl: ${cats.length ? cats.join(", ") : "(keine – schlage eine kurze vor)"}
Antworte ausschließlich über das Werkzeug "ablage".`,
        tools: [MAILDOC_TOOL],
        tool_choice: { type: "tool", name: "ablage" },
        messages: [{ role: "user", content: `Betreff: ${clipS(m.subject, 300)}\nVon: ${clipS(m.from_addr, 200)}\nMail-Datum: ${String(m.sent_at || "").slice(0, 10)}\nVermutete Art: ${m.doc_kind || "?"}\nAnhänge: ${files.join(" | ") || "(keine Liste)"}\n\nMailtext (Auszug):\n${body || "(leer)"}\n\nText der PDF-/Word-Anhänge:\n${excerpt || "(kein lesbarer Text)"}` }],
      }),
    });
    if (!res.ok) throw new Error(`KI-Fehler ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const data = await res.json();
    const r = ((data.content || []).find((c: Any) => c.type === "tool_use") || {}).input || {};
    const catHit = cats.find((c) => c.toLowerCase() === String(r.category || "").trim().toLowerCase());
    const kinds = ["kuendigung", "vertragsende", "garantie", "ablauf", "frist"];
    return {
      is_document: r.is_document !== false,
      file: files.find((f: string) => f === r.file) || files[0] || "",
      title: clipS(r.title, 120),
      doc_date: isoDay(r.doc_date) || String(m.sent_at || "").slice(0, 10),
      category: catHit || clipS(r.category, 60) || "Sonstiges",
      notes: clipS(r.notes, 300),
      deadlines: (Array.isArray(r.deadlines) ? r.deadlines : []).map((d: Any) => ({
        kind: kinds.includes(d?.kind) ? d.kind : "frist", title: clipS(d?.title, 160), due_date: isoDay(d?.due_date),
        renew_months: Math.max(0, Math.min(120, Math.round(Number(d?.renew_months) || 0))), note: clipS(d?.note, 300),
      })).filter((d: Any) => d.title && d.due_date && d.due_date >= today).slice(0, 5),
      at: new Date().toISOString(),
      usage: data.usage || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function mailDocsRun(admin: Any) {
  const out = { checked: 0, found: 0, suggested: 0, failed: 0 };
  // Ältere Mails (über 90 Tage) nicht nachträglich vorschlagen, Mails ohne Anhang brauchen keine Prüfung
  const cut = new Date(Date.now() - 90 * 864e5).toISOString();
  const first = await admin.from("mail_archive").update({ doc_checked: true }).eq("doc_checked", false).lt("sent_at", cut);
  if (first.error) {
    if (/mail_archive|doc_checked|does not exist/.test(first.error.message || "")) return { skipped: "Mail-Archiv fehlt" };
    throw first.error;
  }
  await admin.from("mail_archive").update({ doc_checked: true }).eq("doc_checked", false).eq("has_attachments", false);

  // 1. Erkennen (Regeln)
  const { data: fresh } = await admin.from("mail_archive").select("id, subject, attachment_names, attachment_text")
    .eq("doc_checked", false).eq("has_attachments", true).order("sent_at", { ascending: false }).limit(300);
  const now = new Date().toISOString();
  const hits = new Map<string, string>();
  for (const m of fresh || []) {
    out.checked++;
    const names = mailDocFiles(m.attachment_names);
    if (!names.length) continue;
    const hay = `${m.subject || ""} ${names.join(" ")} ${String(m.attachment_text || "").slice(0, 4000)}`;
    const kind = (MAIL_DOC_KINDS.find(([, rx]) => rx.test(hay)) || [])[0];
    if (kind) hits.set(m.id, kind);
  }
  for (const [kind] of MAIL_DOC_KINDS) {
    const ids = [...hits].filter(([, k]) => k === kind).map(([id]) => id);
    if (!ids.length) continue;
    const { error } = await admin.from("mail_archive").update({ doc_state: "offen", doc_kind: kind, doc_checked: true, doc_found_at: now }).in("id", ids);
    if (error && /doc_found_at/.test(error.message || "")) {
      await admin.from("mail_archive").update({ doc_state: "offen", doc_kind: kind, doc_checked: true }).in("id", ids);
    }
    out.found += ids.length;
  }
  const rest = (fresh || []).map((m: Any) => m.id).filter((id: string) => !hits.has(id));
  if (rest.length) await admin.from("mail_archive").update({ doc_checked: true }).in("id", rest);

  // 2. KI-Vorschläge für offene Funde (ein paar je Lauf, neueste zuerst)
  const key = (Deno.env.get("ANTHROPIC_API_KEY") || "").trim();
  if (!key) return out;
  const { data: open, error: oErr } = await admin.from("mail_archive")
    .select("id, subject, from_addr, sent_at, attachment_names, attachment_text, body_text, doc_kind")
    .eq("doc_state", "offen").is("doc_suggestion", null).order("sent_at", { ascending: false }).limit(4);
  if (oErr || !open || !open.length) return out;

  // Kategorien = vorhandene Archiv-Kategorien (ein Haushalt)
  const { data: acc } = await admin.from("hidrive_accounts").select("household_id").limit(1);
  const hid = acc && acc[0] ? acc[0].household_id : null;
  let cats: string[] = [];
  if (hid) {
    const { data: cs } = await admin.from("archive_docs").select("category").eq("household_id", hid).limit(5000);
    cats = [...new Set((cs || []).map((c: Any) => String(c.category || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "de")).slice(0, 60) as string[];
  }
  for (const m of open) {
    let sug: Any;
    try {
      sug = await mailDocSuggest(m, cats, key);
      out.suggested++;
    } catch (err) {
      out.failed++;
      console.warn("Mail-Dokument-Vorschlag", m.id, err);
      sug = { error: String((err as Error).message || err).slice(0, 200), at: new Date().toISOString() };
    }
    const usage = sug.usage; delete sug.usage;
    // „kein Dokument“ (is_document false) bleibt offen – die App zeigt es unten mit Hinweis
    await admin.from("mail_archive").update({ doc_suggestion: sug }).eq("id", m.id);
    if (usage && hid) {
      try {
        await admin.from("ai_usage").insert({ household_id: hid, user_id: null, action: "docmeta", model: "claude-haiku-5-5",
          input_tokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0), output_tokens: usage.output_tokens || 0 });
      } catch { /* Protokoll ist egal */ }
    }
  }
  return out;
}

async function runCron(admin: Any) {
  const now = berlinParts(new Date());
  let tv: Any = null;   // zuerst, weil es hier auf Minuten ankommt
  try { tv = await tvReminders(admin); } catch (err) { console.error("TV-Erinnerung:", err); }
  let journal: Any = null;
  try { journal = await journalReminders(admin, now); } catch (err) { console.error("Tagebuch-Erinnerung:", err); }
  let backup: Any = null;
  try { backup = await backupRun(admin, now); } catch (err) { console.error("Sicherung:", err); }
  let commute: Any = null;
  try { commute = await commuteReminders(admin, now); } catch (err) { console.error("Fahrtzeit:", err); }
  let todos: Any = null;
  try { todos = await todoReminders(admin); } catch (err) { console.error("Aufgaben-Erinnerung:", err); }
  let myday: Any = null;
  try { myday = await mydayReminders(admin, now); } catch (err) { console.error("Mein-Tag-Erinnerung:", err); }
  let birthdays: Any = null;
  try { birthdays = await birthdayReminders(admin, now); } catch (err) { console.error("Geburtstags-Erinnerung:", err); }
  let waste: Any = null;
  try { waste = await wasteReminders(admin, now); } catch (err) { console.error("Müll-Erinnerung:", err); }
  let water: Any = null;
  try { water = await waterReminders(admin, now); } catch (err) { console.error("Wasser-Erinnerung:", err); }
  let routines: Any = null;
  try { routines = await routineReminders(admin, now); } catch (err) { console.error("Routinen-Erinnerung:", err); }
  let deadlines: Any = null;
  try { deadlines = await deadlineReminders(admin, now); } catch (err) { console.error("Fristen-Erinnerung:", err); }
  let maildocs: Any = null;
  try { maildocs = await mailDocsRun(admin); } catch (err) { console.error("Mail-Dokumente:", err); }
  let weekly: Any = null;
  try { weekly = await weeklyRun(admin, now); } catch (err) { console.error("Wochenrückblick:", err); }
  let music: Any = null;
  try { music = await musicRun(admin, now); } catch (err) { console.error("Neue Musik:", err); }
  let { data: users, error } = await admin.from("profiles")
    .select("id, display_name, digest_time, digest_skip_empty, digest_last_sent, digest_time2, digest_mode2, digest_last_sent2")
    .eq("digest_enabled", true);
  if (error && /digest_(time2|mode2|last_sent2)/.test(error.message || "")) {
    // Schritt 34 noch nicht eingespielt → nur eine Mail am Tag
    ({ data: users, error } = await admin.from("profiles")
      .select("id, display_name, digest_time, digest_skip_empty, digest_last_sent")
      .eq("digest_enabled", true));
  }
  if (error) throw error;

  const result = { checked: 0, sent: 0, skipped: 0, failed: 0 };
  for (const p of users || []) {
    result.checked++;
    const slots = [{ time: p.digest_time, last: p.digest_last_sent, col: "digest_last_sent", mode: "today" as const }];
    if (p.digest_time2) {
      slots.push({ time: p.digest_time2, last: p.digest_last_sent2, col: "digest_last_sent2",
        mode: p.digest_mode2 === "today" ? "today" as const : "tomorrow" as const });
    }
    for (const s of slots) {
      if (!s.time || s.last === now.date) continue;
      if (String(s.time).slice(0, 5) > now.time) continue;
      try {
        const r = await sendDigestFor(admin, p, now.date, false, s.mode);
        await admin.from("profiles").update({ [s.col]: now.date }).eq("id", p.id);
        r.sent ? result.sent++ : result.skipped++;
      } catch (err) {
        result.failed++;
        console.error("Zusammenfassung für", p.id, err);
      }
    }
  }
  return { ...result, journal, birthdays, myday, todos, commute, backup, waste, water, routines, deadlines, weekly, music, maildocs, tv };
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);

  try {
    const admin = adminClient();

    // Aufruf durch den Zeitplan
    const secret = Deno.env.get("DIGEST_CRON_SECRET");
    const given = req.headers.get("x-digest-secret");
    if (given) {
      if (!secret || given !== secret) return json({ error: "Nicht erlaubt." }, 403);
      return json(await runCron(admin));
    }

    // Aufruf aus der App (Testmail)
    const user = await currentUser(req);
    const body = await req.json().catch(() => ({}));
    if (body.action === "test") {
      const { data: profile } = await admin.from("profiles")
        .select("id, display_name, digest_skip_empty").eq("id", user.id).single();
      const today = berlinParts(new Date()).date;
      return json(await sendDigestFor(admin, profile, today, true, body.mode === "tomorrow" ? "tomorrow" : "today"));
    }
    if (body.action === "artist_search") return json({ artists: await artistSearch(body.q) });
    if (body.action === "artist_releases") return json({ releases: (await artistReleases(Number(body.id), 12)).slice(0, 8) });
    if (body.action === "music_check") return json(await musicRun(admin, berlinParts(new Date()), user.id));
    if (body.action === "places") {
      return json({ places: await tomtomPlaces(body.q, body.lat, body.lon) });
    }
    if (body.action === "weekly_test") {
      const { data: profile } = await admin.from("profiles").select("*").eq("id", user.id).single();
      return json(await sendWeeklyFor(admin, profile, berlinParts(new Date()).date));
    }
    if (body.action === "backup_send") {
      const { data: prof } = await admin.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
      return json(await sendBackup(admin, user.id, prof?.display_name || ""));
    }
    if (body.action === "backup_download") {
      return json(await buildBackup(admin, user.id));
    }
    if (body.action === "kindle_send") {
      return json(await kindleSend(admin, user.id, String(body.book_id || "")));
    }
    if (body.action === "commute_check") {
      // Fahrtzeit jetzt prüfen (aus den Einstellungen) – optional als Test-Mitteilung
      const r = await tomtomRoute(body.from, body.to);
      const nowT = berlinParts(new Date()).time;
      const msg = commuteMessage(r, nowT, String(body.to_name || ""));
      let pushed = 0;
      if (body.push) {
        const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
        const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", user.id);
        for (const s of subs || []) {
          try { const st = await sendPush(s, { ...msg, url: "/#/", tag: "commute-test" }, keyRow?.value, pushSubject()); if (st >= 200 && st < 300) pushed++; } catch { /* egal */ }
        }
      }
      return json({ ...r, ...msg, pushed });
    }
    throw new UserError("Unbekannte Aktion.");
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});