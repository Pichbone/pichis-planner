// =====================================================================
// Pichis Planner – Server-Funktion "videos" (Kachel Musikvideos)
//
// Holt über den HiDrive-Freigabelink des Ordners „Musikvideos“ einen
// Lesezugang (gilt 4 Stunden, nur für diesen Ordner) und die Dateiliste.
// Die Videos selbst lädt der Player direkt bei HiDrive – sie laufen weder
// über Vercel noch über Supabase.
//
// Aktionen (JSON { action, ... }):
//   list                → { videos: [{ id, name, size }], token, expires_in }
//   url   { id, token } → { url } direkte Adresse eines Videos (6 Stunden gültig), zweiter Abspielweg
//   check { id, token } → { lines } Diagnose, falls ein Video nicht läuft (ohne Zugangsdaten)
//
// Secrets: HIDRIVE_VIDEO_SHARE (Freigabelink des Ordners),
//          HIDRIVE_VIDEO_PASS  (nur falls die Freigabe ein Passwort hat).
// "Verify JWT" bleibt EINGESCHALTET.
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const API = "https://api.hidrive.strato.com/2.1";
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
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// Nur wer zu einem Haushalt mit verbundenem HiDrive gehört
async function checkAccess(req: Request) {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data, error } = jwt ? await admin.auth.getUser(jwt) : { data: null, error: true } as Any;
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  const { data: m } = await admin.from("household_members").select("household_id").eq("user_id", data.user.id);
  const ids = (m || []).map((x: Any) => x.household_id);
  const { data: acc } = ids.length ? await admin.from("hidrive_accounts").select("household_id").in("household_id", ids).limit(1) : { data: [] };
  if (!acc?.length) throw new UserError("Musikvideos gibt es nur für den Haushalt mit verbundenem HiDrive.", 403);
}

// „https://my.hidrive.com/share/abc123“ → „abc123“
function shareId() {
  const raw = (Deno.env.get("HIDRIVE_VIDEO_SHARE") || "").trim();
  if (!raw) throw new UserError("Es fehlt noch der Freigabelink: bitte in Supabase das Secret HIDRIVE_VIDEO_SHARE anlegen.", 503);
  if (/\/lnk\//.test(raw)) throw new UserError("Das ist der Link zu einer einzelnen Datei. Bitte in HiDrive den Ordner „Musikvideos“ freigeben.", 409);
  const id = (raw.match(/\/share\/([A-Za-z0-9._-]+)/) || raw.match(/^([A-Za-z0-9._-]+)$/) || [])[1];
  if (!id) throw new UserError("Der Freigabelink in HIDRIVE_VIDEO_SHARE ist ungültig (erwartet: https://my.hidrive.com/share/…).", 409);
  return id;
}

async function shareToken() {
  const form = new URLSearchParams({ id: shareId() });
  const pass = Deno.env.get("HIDRIVE_VIDEO_PASS") || "";
  if (pass) form.set("password", pass);
  const res = await fetch(`${API}/share/token`, { method: "POST", body: form });
  const d: Any = await res.json().catch(() => ({}));
  if (res.ok && d.access_token) return { token: btoa(d.access_token), expires_in: Number(d.expires_in) || 14400 };
  console.error("share/token", res.status, d.msg || "");
  if (res.status === 401 || res.status === 403) throw new UserError("Die HiDrive-Freigabe hat ein Passwort: bitte das Secret HIDRIVE_VIDEO_PASS prüfen.", 409);
  if (res.status === 404 || res.status === 410) throw new UserError("Die HiDrive-Freigabe gibt es nicht mehr oder sie ist abgelaufen. Bitte neu freigeben und HIDRIVE_VIDEO_SHARE ändern.", 409);
  throw new UserError(`HiDrive gibt keinen Zugang zur Freigabe (${res.status}).`, 502);
}

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

async function listVideos() {
  const access = await shareToken();
  const q = new URLSearchParams({ path: "/", members: "file", fields: "members.id,members.name,members.size" });
  const res = await fetch(`${API}/dir?${q}`, { headers: { Authorization: `Bearer ${access.token}` } });
  const d: Any = await res.json().catch(() => ({}));
  if (!res.ok) { console.error("dir", res.status, d.msg || ""); throw new UserError(`HiDrive zeigt den Ordnerinhalt nicht an (${res.status}).`, 502); }
  const videos = (d.members || [])
    .map((x: Any) => ({ id: String(x.id || ""), name: decode(String(x.name || "")), size: Number(x.size) || 0 }))
    .filter((x: Any) => x.id && !x.name.startsWith(".") && /\.(mp4|m4v|mov)$/i.test(x.name));
  return { videos, ...access };
}

// Angaben aus der App prüfen, bevor sie an HiDrive gehen
function target(body: Any) {
  const id = String(body.id || ""), token = String(body.token || "");
  if (!/^[\w.:-]{1,200}$/.test(id) || !/^[\w+\/=-]{1,500}$/.test(token)) throw new UserError("Ungültige Anfrage.");
  return { id, token };
}

async function fileUrl(id: string, token: string) {
  const res = await fetch(`${API}/file/url?${new URLSearchParams({ pid: id })}`, { headers: { Authorization: `Bearer ${token}` } });
  const d: Any = await res.json().catch(() => ({}));
  const url = Object.values(d || {}).find((v) => typeof v === "string" && /^https:\/\//.test(v)) as string | undefined;
  return { status: res.status, url: url || "", msg: String(d?.msg || ""), fields: Object.keys(d || {}).join(",") };
}

// Die ersten Bytes auf verschiedenen Wegen anfordern und beschreiben, was HiDrive antwortet
async function probe(label: string, url: string, headers: Record<string, string> = {}) {
  try {
    const res = await fetch(url, { headers: { ...headers, Range: "bytes=0-63" } });
    const reader = res.body?.getReader();
    const first = reader ? (await reader.read()).value || new Uint8Array() : new Uint8Array();
    await reader?.cancel();
    const text = new TextDecoder("latin1").decode(first.slice(0, 64));
    const kind = text.slice(4, 8) === "ftyp" ? `MP4 (${text.slice(8, 12)})` : res.ok ? "kein MP4" : text.replace(/[^\x20-\x7e]/g, "").slice(0, 60);
    const h = (n: string) => res.headers.get(n) || "-";
    return `${label}: ${res.status} · ${h("content-type")} · Range ${h("content-range")} · CORP ${h("cross-origin-resource-policy")} · ${kind}`;
  } catch (err) { return `${label}: ${(err as Error).name}`; }
}

async function check(id: string, token: string) {
  const file = `${API}/file?${new URLSearchParams({ pid: id })}`;
  const u = await fileUrl(id, token);
  return { lines: [
    await probe("Kopfzeile", file, { Authorization: `Bearer ${token}` }),
    await probe("Adresse", `${file}&${new URLSearchParams({ access_token: token })}`),
    u.url ? await probe("Direktadresse", u.url) : `Direktadresse: ${u.status} · ${u.msg || u.fields || "leer"}`,
  ] };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);
  try {
    await checkAccess(req);
    const body = await req.json().catch(() => ({}));
    if (body.action === "list") return json(await listVideos());
    if (body.action === "check") { const t = target(body); return json(await check(t.id, t.token)); }
    if (body.action === "url") {
      const t = target(body), u = await fileUrl(t.id, t.token);
      if (!u.url) throw new UserError(`HiDrive gibt keine Direktadresse heraus (${u.status}).`, 502);
      return json({ url: u.url });
    }
    throw new UserError("Unbekannte Aktion.");
  } catch (err) {
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, err instanceof UserError ? err.status : 500);
  }
});
