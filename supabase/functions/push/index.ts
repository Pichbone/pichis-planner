// =====================================================================
// Pichis Planner – Server-Funktion "push"
// Push-Mitteilungen aufs Handy (Web Push, ohne fremden Dienst).
// Die Schlüssel werden beim ersten Aufruf selbst erzeugt.
//
// Aktionen (POST, JSON { action, ... }):
//   public_key  – öffentlicher Schlüssel für die App
//   test        – Test-Mitteilung an die eigenen Geräte
//   message     – { message_id } neue Nachricht melden
//   task        – { todo_id } zugewiesene Aufgabe melden
// "Verify JWT" bleibt bei dieser Funktion EINGESCHALTET.
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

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


// ---------------------------------------------------------------------
// Server-Funktion "push"
// ---------------------------------------------------------------------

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

function adminClient() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
}

async function currentUser(admin: Any, req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

// VAPID-Schlüssel beim ersten Mal erzeugen und in app_secrets ablegen
let cachedKeys: VapidKeys | null = null;
async function vapidKeys(admin: Any): Promise<VapidKeys> {
  if (cachedKeys) return cachedKeys;
  const { data } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  if (data?.value?.publicKey) {
    cachedKeys = data.value as VapidKeys;
    return cachedKeys;
  }
  const keys = await generateVapidKeys();
  const { error } = await admin.from("app_secrets").insert({ key: "vapid", value: keys });
  if (error) {
    // Gleichzeitig von anderer Stelle angelegt? Dann diese verwenden.
    const again = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
    if (again.data?.value?.publicKey) { cachedKeys = again.data.value; return cachedKeys!; }
    throw error;
  }
  cachedKeys = keys;
  return keys;
}

function subject() {
  const s = Deno.env.get("PUSH_CONTACT") || Deno.env.get("SMTP_USER") || "";
  return s.startsWith("mailto:") || s.startsWith("https:") ? s : `mailto:${s || "admin@example.com"}`;
}

// An alle Geräte der genannten Personen senden; abgelaufene Geräte entfernen
async function pushToUsers(admin: Any, userIds: string[], data: Any) {
  if (!userIds.length) return { sent: 0, devices: 0 };
  const keys = await vapidKeys(admin);
  const { data: subs } = await admin.from("push_subscriptions")
    .select("id, endpoint, p256dh, auth").in("user_id", userIds);

  let sent = 0;
  const gone: string[] = [];
  await Promise.all((subs || []).map(async (s: Any) => {
    try {
      const status = await sendPush(s, data, keys, subject());
      if (status === 404 || status === 410) gone.push(s.id);
      else if (status >= 200 && status < 300) sent++;
      else console.warn("Push-Dienst antwortet", status, s.endpoint.slice(0, 60));
    } catch (err) {
      console.warn("Push fehlgeschlagen", err);
    }
  }));
  if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
  return { sent, devices: (subs || []).length };
}

async function wantsPush(admin: Any, userIds: string[], column: "push_messages" | "push_tasks") {
  if (!userIds.length) return [];
  const { data } = await admin.from("profiles").select(`id, ${column}`).in("id", userIds);
  return (data || []).filter((p: Any) => p[column] !== false).map((p: Any) => p.id);
}

async function nameOf(admin: Any, userId: string) {
  const { data } = await admin.from("profiles").select("display_name").eq("id", userId).maybeSingle();
  return data?.display_name || "Jemand";
}

function shorten(s: string, n: number) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

// ---------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------

async function actionMessage(admin: Any, userId: string, messageId: string) {
  const { data: msg } = await admin.from("messages")
    .select("id, household_id, sender_id, recipient_id, body").eq("id", messageId).maybeSingle();
  if (!msg || msg.sender_id !== userId) throw new UserError("Nachricht nicht gefunden.", 404);

  let recipients: string[];
  if (msg.recipient_id) {
    recipients = [msg.recipient_id];
  } else {
    const { data: mem } = await admin.from("household_members").select("user_id").eq("household_id", msg.household_id);
    recipients = (mem || []).map((m: Any) => m.user_id).filter((id: string) => id !== userId);
  }
  recipients = await wantsPush(admin, recipients, "push_messages");

  const sender = await nameOf(admin, userId);
  return pushToUsers(admin, recipients, {
    title: msg.recipient_id ? `💬 ${sender}` : `💬 ${sender} an die Familie`,
    body: shorten(msg.body, 180),
    url: "/#/nachrichten",
    tag: "msg-" + (msg.recipient_id ? userId : "family"),
  });
}

async function actionTask(admin: Any, userId: string, todoId: string) {
  const { data: t } = await admin.from("todos")
    .select("id, household_id, title, assigned_to, due_date, due_time, is_private, created_by").eq("id", todoId).maybeSingle();
  if (!t) throw new UserError("Aufgabe nicht gefunden.", 404);

  // Nur Mitglieder desselben Haushalts dürfen benachrichtigen
  const { data: mem } = await admin.from("household_members").select("user_id")
    .eq("household_id", t.household_id).eq("user_id", userId).maybeSingle();
  if (!mem) throw new UserError("Nicht erlaubt.", 403);
  if (!t.assigned_to || t.assigned_to === userId || t.is_private) return { sent: 0, devices: 0 };

  const recipients = await wantsPush(admin, [t.assigned_to], "push_tasks");
  const who = await nameOf(admin, userId);
  let when = "";
  if (t.due_date) {
    const [y, m, d] = t.due_date.split("-");
    when = ` (fällig ${+d}.${+m}.${t.due_time ? " um " + String(t.due_time).slice(0, 5) : ""})`;
  }
  return pushToUsers(admin, recipients, {
    title: `✅ Neue Aufgabe von ${who}`,
    body: shorten(t.title, 150) + when,
    url: "/#/aufgaben",
    tag: "task-" + t.id,
  });
}

// Neuer eigener Wunsch auf der Wunschliste → alle anderen im Haushalt (Schritt 47)
async function actionWish(admin: Any, userId: string, wishId: string) {
  const { data: w } = await admin.from("gift_wishes")
    .select("id, household_id, for_user, created_by, title, price").eq("id", wishId).maybeSingle();
  if (!w) throw new UserError("Wunsch nicht gefunden.", 404);
  // Nur eigene Wünsche lösen eine Mitteilung aus – geheime Ideen für andere nie
  if (w.created_by !== userId || w.for_user !== userId) return { sent: 0, devices: 0 };
  const { data: mem } = await admin.from("household_members").select("user_id").eq("household_id", w.household_id);
  const others = (mem || []).map((m: Any) => m.user_id).filter((id: string) => id !== userId);
  const recipients = await wantsPush(admin, others, "push_messages");
  const who = await nameOf(admin, userId);
  return pushToUsers(admin, recipients, {
    title: `🎁 ${who} hat etwas auf die Wunschliste geschrieben`,
    body: shorten(w.title, 150),
    url: "/#/wuensche",
    tag: "wish-" + userId,
  });
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);

  try {
    const admin = adminClient();
    const user = await currentUser(admin, req);
    const body = await req.json().catch(() => ({}));

    switch (body.action) {
      case "public_key":
        return json({ publicKey: (await vapidKeys(admin)).publicKey });
      case "test":
        return json(await pushToUsers(admin, [user.id], {
          title: "🔔 Pichis Planner",
          body: "Mitteilungen funktionieren auf diesem Gerät!",
          url: "/",
          tag: "test",
        }));
      case "message":
        return json(await actionMessage(admin, user.id, String(body.message_id || "")));
      case "task":
        return json(await actionTask(admin, user.id, String(body.todo_id || "")));
      case "wish":
        return json(await actionWish(admin, user.id, String(body.wish_id || "")));
      default:
        throw new UserError("Unbekannte Aktion.");
    }
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err as Error).message || "Unbekannter Fehler" }, status);
  }
});