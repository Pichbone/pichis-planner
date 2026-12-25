// @ts-nocheck
// =====================================================================
// Pichis Planner – Server-Funktion "mailin"
// Aufgaben, Einkäufe und Notizen per E-Mail.
//
// Prüft alle 5 Minuten (Zeitplan) das eigene Postfach per IMAP:
//   - Absender muss die Registrierungs-Adresse eines Familienmitglieds sein
//     oder eine weitere eigene Adresse aus der Liste (Tabelle mail_senders)
//   - auf Wunsch kurze Feedback-Mail an genau diese Adresse (profiles.mail_feedback)
//   - Betreff = Aufgabe (mit Schnelleingabe: morgen, 15 Uhr, #Tag, @Name, !)
//   - Text = Notiz der Aufgabe, Anhänge = Anlagen
//   - "Einkauf: …" bzw. Adresse mit "+einkauf" → Einkaufsliste
//   - "Notiz: …"   bzw. Adresse mit "+notiz"   → Notiz
//   - "Link", "Link: Titel" bzw. "+link"       → Linksammlung (Adressen aus dem Text)
// Verarbeitete Mails → Ordner "Pichis-Erledigt", fremde → "Pichis-Abgelehnt".
//
// Außerdem: Import aus Apple-Erinnerungen per Kurzbefehl (Header x-pp-token,
// JSON { title, notes, due, created }) – für "Hey Siri, erinnere mich …".
//
// Secrets: IMAP_HOST, IMAP_PORT (993), IMAP_USER, IMAP_PASS,
//          DIGEST_CRON_SECRET, optional MAILIN_ADDRESS
// "Verify JWT" bei dieser Funktion AUSSCHALTEN (der Zeitplan hat kein Login).
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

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


// ---------------------------------------------------------------------
// IMAP-Abruf (TLS, Port 993) – eigene kleine Umsetzung ohne Bibliothek
// ---------------------------------------------------------------------

const latin1 = new TextDecoder("latin1");

function bytesToBin(u8: Uint8Array) {
  let s = "";
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode(...u8.subarray(i, i + 8192));
  return s;
}
function binToBytes(s: string) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

class Imap {
  conn: any;
  buf = new Uint8Array(0);
  n = 0;
  deadline = Date.now() + 90_000;
  caps = "";

  static async open(host: string, port: number, connect: (o: any) => Promise<any>) {
    const im = new Imap();
    im.conn = await connect({ hostname: host, port });
    const greet = await im.readLine();
    if (!/^\* (OK|PREAUTH)/i.test(greet.text)) throw new Error("IMAP-Server: " + greet.text);
    return im;
  }

  async fill() {
    if (Date.now() > this.deadline) throw new Error("IMAP-Server antwortet nicht rechtzeitig.");
    const chunk = new Uint8Array(65536);
    const n = await this.conn.read(chunk);
    if (n === null) throw new Error("Verbindung zum IMAP-Server wurde getrennt.");
    const next = new Uint8Array(this.buf.length + n);
    next.set(this.buf);
    next.set(chunk.subarray(0, n), this.buf.length);
    this.buf = next;
  }

  async readLine() {
    while (true) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const line = this.buf.subarray(0, i);
          this.buf = this.buf.slice(i + 2);
          return { text: latin1.decode(line) };
        }
      }
      await this.fill();
    }
  }

  async readExact(len: number) {
    while (this.buf.length < len) await this.fill();
    const out = this.buf.slice(0, len);
    this.buf = this.buf.slice(len);
    return out;
  }

  // Liest Antwortzeilen bis zur Statuszeile des Befehls; Literale {n} werden mitgelesen
  async response(tag: string) {
    const items: { text: string; literals: Uint8Array[] }[] = [];
    while (true) {
      let { text } = await this.readLine();
      const item = { text, literals: [] as Uint8Array[] };
      let m;
      while ((m = item.text.match(/\{(\d+)\}$/))) {
        item.literals.push(await this.readExact(+m[1]));
        const rest = await this.readLine();
        item.text += "\u0000" + rest.text;
      }
      if (item.text.startsWith(tag + " ")) {
        const ok = /^\S+ OK/i.test(item.text);
        return { ok, status: item.text.slice(tag.length + 1), items };
      }
      items.push(item);
    }
  }

  async write(s: string | Uint8Array) {
    let data = typeof s === "string" ? new TextEncoder().encode(s) : s;
    while (data.length) {
      const n = await this.conn.write(data);
      data = data.subarray(n);
    }
  }

  async cmd(command: string, allowNo = false) {
    const tag = "P" + (++this.n);
    await this.write(`${tag} ${command}\r\n`);
    const r = await this.response(tag);
    if (!r.ok && !allowNo) throw new Error(`IMAP ${command.split(" ")[0]}: ${r.status}`);
    return r;
  }

  async login(user: string, pass: string) {
    // deno-lint-ignore no-control-regex
    if (/^[\x20-\x7e]*$/.test(user + pass)) {
      const q = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
      const tag = "P" + (++this.n);
      await this.write(`${tag} LOGIN ${q(user)} ${q(pass)}\r\n`);
      const r = await this.response(tag);
      if (!r.ok) throw new Error("Anmeldung am Postfach fehlgeschlagen – bitte IMAP_USER und IMAP_PASS prüfen.");
      return;
    }
    // Sonderzeichen im Passwort: AUTHENTICATE PLAIN
    const tag = "P" + (++this.n);
    await this.write(`${tag} AUTHENTICATE PLAIN\r\n`);
    const cont = await this.readLine();
    if (!cont.text.startsWith("+")) throw new Error("Anmeldung am Postfach fehlgeschlagen.");
    const raw = new TextEncoder().encode(`\u0000${user}\u0000${pass}`);
    await this.write(btoa(bytesToBin(raw)) + "\r\n");
    const r = await this.response(tag);
    if (!r.ok) throw new Error("Anmeldung am Postfach fehlgeschlagen – bitte IMAP_USER und IMAP_PASS prüfen.");
  }

  async capabilities() {
    const r = await this.cmd("CAPABILITY", true);
    this.caps = r.items.map((i) => i.text).join(" ").toUpperCase();
    return this.caps;
  }

  async namespacePrefix() {
    if (!/NAMESPACE/.test(this.caps)) return "";
    const r = await this.cmd("NAMESPACE", true);
    const line = r.items.find((i) => /^\* NAMESPACE/i.test(i.text));
    const m = line && line.text.match(/^\* NAMESPACE \(\("([^"]*)"/i);
    return m ? m[1] : "";
  }

  async searchUids(criteria: string) {
    const r = await this.cmd(`UID SEARCH ${criteria}`);
    const line = r.items.find((i) => /^\* SEARCH/i.test(i.text));
    return line ? line.text.replace(/^\* SEARCH/i, "").trim().split(/\s+/).filter(Boolean).map(Number) : [];
  }

  async size(uid: number) {
    const r = await this.cmd(`UID FETCH ${uid} (RFC822.SIZE)`);
    const m = r.items.map((i) => i.text).join(" ").match(/RFC822\.SIZE (\d+)/i);
    return m ? +m[1] : 0;
  }

  async fetchRaw(uid: number) {
    const r = await this.cmd(`UID FETCH ${uid} (BODY.PEEK[])`);
    const item = r.items.find((i) => i.literals.length);
    if (!item) throw new Error("Mail konnte nicht gelesen werden.");
    return item.literals[0];
  }

  async moveTo(uid: number, folder: string) {
    const q = `"${folder}"`;
    if (/\bMOVE\b/.test(this.caps)) {
      const r = await this.cmd(`UID MOVE ${uid} ${q}`, true);
      if (r.ok) return true;
    }
    const c = await this.cmd(`UID COPY ${uid} ${q}`, true);
    await this.cmd(`UID STORE ${uid} +FLAGS.SILENT (\\Seen \\Deleted)`, true);
    if (c.ok) {
      if (/UIDPLUS/.test(this.caps)) await this.cmd(`UID EXPUNGE ${uid}`, true);
      else await this.cmd("EXPUNGE", true);
    }
    return c.ok;
  }

  async logout() {
    try { await this.cmd("LOGOUT", true); } catch { /* egal */ }
    try { this.conn.close(); } catch { /* bereits zu */ }
  }
}

// ---------------------------------------------------------------------
// Mails zerlegen (MIME): Betreff, Absender, Text, Anhänge
// ---------------------------------------------------------------------

function decodeCharset(bin: string, charset = "utf-8") {
  const cs = (charset || "utf-8").toLowerCase().replace(/^"|"$/g, "");
  try {
    return new TextDecoder(cs === "utf8" ? "utf-8" : cs).decode(binToBytes(bin));
  } catch {
    try { return new TextDecoder("windows-1252").decode(binToBytes(bin)); } catch { return bin; }
  }
}

// Kopfzeilen: rohes UTF-8 erlaubt, sonst Latin-1; dann =?…?= dekodieren
function decodeHeader(raw: string) {
  let s = raw;
  // deno-lint-ignore no-control-regex
  if (/[\x80-\xff]/.test(s)) {
    try { s = new TextDecoder("utf-8", { fatal: true }).decode(binToBytes(s)); } catch { /* Latin-1 bleibt */ }
  }
  s = s.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, "$1");
  return s.replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bBqQ])\?([^?]*)\?=/g, (_m, cs, enc, data) => {
    let bin;
    if (enc.toUpperCase() === "B") {
      try { bin = atob(data.replace(/[^A-Za-z0-9+/=]/g, "")); } catch { return data; }
    } else {
      bin = data.replace(/_/g, " ").replace(/=([0-9a-fA-F]{2})/g, (_x: string, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    return decodeCharset(bin, cs);
  }).replace(/\s+/g, " ").trim();
}

function parseHeaders(head: string) {
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  const map = new Map<string, string[]>();
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!map.has(name)) map.set(name, []);
    map.get(name)!.push(line.slice(i + 1).trim());
  }
  return map;
}

// "text/plain; charset=utf-8; name*=UTF-8''Rechnung%20M%C3%A4rz.pdf"
function parseValue(v: string) {
  const parts: string[] = [];
  let cur = "", q = false;
  for (const ch of v || "") {
    if (ch === '"') q = !q;
    if (ch === ";" && !q) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  const value = (parts.shift() || "").trim().toLowerCase();
  const params: Record<string, string> = {};
  const continued: Record<string, { i: number; v: string; enc: boolean }[]> = {};
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    let key = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim().replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
    const m = key.match(/^([^*]+)\*(\d+)(\*?)$/);
    if (m) {
      (continued[m[1]] = continued[m[1]] || []).push({ i: +m[2], v: val, enc: m[3] === "*" });
      continue;
    }
    if (key.endsWith("*")) {
      key = key.slice(0, -1);
      params[key] = rfc2231(val, true);
    } else {
      params[key] = val;
    }
  }
  for (const [k, list] of Object.entries(continued)) {
    list.sort((a, b) => a.i - b.i);
    const anyEnc = list.some((x) => x.enc);
    params[k] = anyEnc ? rfc2231(list.map((x) => x.v).join(""), true) : list.map((x) => x.v).join("");
  }
  return { value, params };
}

function rfc2231(val: string, encoded: boolean) {
  if (!encoded) return val;
  const m = val.match(/^([^']*)'[^']*'(.*)$/);
  const cs = m ? m[1] || "utf-8" : "utf-8";
  const data = m ? m[2] : val;
  const bin = data.replace(/%([0-9a-fA-F]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
  return decodeCharset(bin, cs);
}

function decodeTransfer(bin: string, cte: string) {
  const enc = (cte || "").toLowerCase();
  if (enc === "base64") {
    try { return atob(bin.replace(/[^A-Za-z0-9+/=]/g, "")); } catch { return ""; }
  }
  if (enc === "quoted-printable") {
    return bin.replace(/=\r?\n/g, "").replace(/=([0-9a-fA-F]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return bin;
}

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", auml: "ä", ouml: "ö", uuml: "ü",
  Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", euro: "€", ndash: "–", mdash: "—", hellip: "…",
  bdquo: "„", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", sbquo: "‚", bull: "•", middot: "·", copy: "©",
};

function htmlToText(html: string) {
  return html
    .replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? m)
    .replace(/[ \t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type Attachment = { name: string; type: string; bytes: Uint8Array };
type ParsedMail = {
  from: string; fromName: string; recipients: string[]; subject: string;
  date: string; text: string; attachments: Attachment[];
};

function addresses(v: string) {
  return [...(v || "").matchAll(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((m) => m[0].toLowerCase());
}

function splitHead(bin: string) {
  let i = bin.indexOf("\r\n\r\n"), len = 4;
  const j = bin.indexOf("\n\n");
  if (i < 0 || (j >= 0 && j < i)) { i = j; len = 2; }
  if (i < 0) return { head: bin, body: "" };
  return { head: bin.slice(0, i), body: bin.slice(i + len) };
}

function walk(bin: string, out: { plain: string[]; html: string[]; attachments: Attachment[] }, depth = 0) {
  if (depth > 8) return;
  const { head, body } = splitHead(bin);
  const h = parseHeaders(head);
  const ct = parseValue((h.get("content-type") || ["text/plain"])[0]);
  const cd = parseValue((h.get("content-disposition") || [""])[0]);
  const cte = ((h.get("content-transfer-encoding") || [""])[0] || "").trim();
  const type = ct.value || "text/plain";

  if (type.startsWith("multipart/") && ct.params.boundary) {
    const sep = "--" + ct.params.boundary;
    const pieces = body.split(sep);
    for (let k = 1; k < pieces.length; k++) {
      let p = pieces[k];
      if (p.startsWith("--")) break;            // Abschluss
      p = p.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      walk(p, out, depth + 1);
    }
    return;
  }

  const rawName = cd.params.filename || ct.params.name || "";
  const name = rawName ? decodeHeader(rawName) : "";
  const data = decodeTransfer(body, cte);

  if (type === "message/rfc822") {
    const inner = parseHeaders(splitHead(data).head);
    const subj = decodeHeader((inner.get("subject") || ["Weitergeleitete Mail"])[0]);
    out.attachments.push({ name: (name || subj).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80) + ".eml", type: "message/rfc822", bytes: binToBytes(data) });
    return;
  }

  const isAttachment = cd.value === "attachment" || (!!name && !type.startsWith("text/")) || (!type.startsWith("text/"));
  if (isAttachment) {
    // Kleine eingebettete Bilder (Logos in Signaturen) überspringen
    if (h.has("content-id") && cd.value !== "attachment" && data.length < 30000) return;
    if (!data.length) return;
    out.attachments.push({ name: name || `anhang-${out.attachments.length + 1}`, type, bytes: binToBytes(data) });
    return;
  }

  const text = decodeCharset(data, ct.params.charset || "utf-8");
  if (type === "text/html") out.html.push(text);
  else out.plain.push(text);
}

function parseMail(raw: Uint8Array): ParsedMail {
  const bin = bytesToBin(raw);
  const { head } = splitHead(bin);
  const h = parseHeaders(head);
  const fromRaw = decodeHeader((h.get("from") || [""])[0]);
  const from = addresses(fromRaw)[0] || "";
  const fromName = fromRaw.replace(/<[^>]*>/, "").replace(/"/g, "").trim();
  const recipients = [
    ...(h.get("to") || []), ...(h.get("cc") || []), ...(h.get("delivered-to") || []),
    ...(h.get("x-original-to") || []), ...(h.get("envelope-to") || []),
  ].flatMap((v) => addresses(decodeHeader(v)));

  const out = { plain: [] as string[], html: [] as string[], attachments: [] as Attachment[] };
  walk(bin, out);
  let text = out.plain.length ? out.plain.join("\n\n") : htmlToText(out.html.join("\n"));
  text = text.replace(/\r\n?/g, "\n");
  // Signatur ("-- ") abschneiden
  const sig = text.search(/\n-- ?\n/);
  if (sig >= 0) text = text.slice(0, sig);
  text = text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

  return {
    from, fromName, recipients: [...new Set(recipients)],
    subject: decodeHeader((h.get("subject") || [""])[0]),
    date: (h.get("date") || [""])[0],
    text,
    attachments: out.attachments,
    // Verlinkte Adressen aus HTML-Mails (im reinen Text fehlen sie)
    hrefs: out.html.flatMap((x) => [...x.matchAll(/<a\b[^>]*\bhref\s*=\s*["'](https?:[^"']+)["']/gi)].map((m) => m[1].replace(/&amp;/g, "&"))),
    messageId: ((h.get("message-id") || [""])[0].match(/<[^<>\s]{3,250}>/) || [""])[0],
    auto: isAutomatic(h),
  };
}

// ---------------------------------------------------------------------
// Aus der App übernommen: Schnelleingabe für Aufgaben und Einkäufe
// (Datum in deutscher Zeit; die Server-Uhr läuft in UTC)
// ---------------------------------------------------------------------

const WEEKDAYS = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"];
function berlinDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function addDays(base, n) { const d = new Date(base); d.setDate(d.getDate() + n); return d; }
function startOfToday() { const [y, m, d] = berlinDate().split("-").map(Number); return new Date(y, m - 1, d); }
const B = "(?:^|\\s)";        // Wortanfang
const E = "(?=$|[\\s.,!?])";  // Wortende

function normTag(s) { return String(s).toLowerCase().replace(/[^a-z0-9äöüß]/g, ""); }

function parseTodo(raw, members, tags = []) {
  let text = " " + raw.trim().replace(/\s+/g, " ") + " ";
  const out = { title: "", due_date: null, due_time: null, duration_minutes: null, priority: 0, repeat: "none", is_private: false, assigned_to: null, tag_ids: [], new_tags: [] };
  const today = startOfToday();

  function take(re) {
    const m = text.match(re);
    if (m) text = text.slice(0, m.index) + " " + text.slice(m.index + m[0].length);
    return m;
  }

  if (take(new RegExp(B + "#privat" + E, "i"))) out.is_private = true;

  // Tags: "#DJ", "#Arbeit" (Anfang des Namens reicht), unbekannte werden neu angelegt
  let hm;
  while ((hm = take(/(?:^|\s)#([a-zäöüß0-9][\wäöüß-]*)/i))) {
    const q = normTag(hm[1]);
    if (!q) continue;
    const tag = tags.find(t => normTag(t.name) === q) || tags.find(t => normTag(t.name).startsWith(q));
    if (tag) { if (!out.tag_ids.includes(tag.id)) out.tag_ids.push(tag.id); }
    else if (!out.new_tags.some(n => normTag(n) === q)) out.new_tags.push(hm[1].replace(/-/g, " "));
  }
  if (take(/(?:^|\s)!+(?=\s|$)/) || take(/!+\s*$/)) out.priority = 1;

  const at = take(/(?:^|\s)@([a-zäöüß][\wäöüß-]*)/i);
  if (at) {
    const q = at[1].toLowerCase();
    const m = members.find(x => x.name.toLowerCase().startsWith(q));
    if (m) out.assigned_to = m.id;
  }

  // Wiederholung
  let m;
  // „alle 2 Wochen“, „alle drei Tage“ …
  const NUMW = { zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwölf: 12 };
  let rpm;
  if ((rpm = take(new RegExp(B + "alle (\\d{1,3}|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf) (tage?|wochen?|monate?|jahre?)" + E, "i")))) {
    const n = NUMW[rpm[1].toLowerCase()] || parseInt(rpm[1], 10);
    out.repeat = { t: "daily", w: "weekly", m: "monthly", j: "yearly" }[rpm[2][0].toLowerCase()];
    if (n > 1) out.repeat_interval = Math.min(999, n);
  }
  else if (take(new RegExp(B + "(?:jeden werktag|werktags|an werktagen|mo(?:ntags?)?\\s*(?:-|–|bis)\\s*fr(?:eitags?)?)" + E, "i"))) out.repeat = "weekdays";
  else if (take(new RegExp(B + "(?:jeden tag|täglich)" + E, "i"))) out.repeat = "daily";
  else if ((m = take(new RegExp(B + "jeden (" + WEEKDAYS.join("|") + ")" + E, "i")))) {
    out.repeat = "weekly";
    out.due_date = isoDate(nextWeekday(m[1].toLowerCase(), true));
  }
  else if (take(new RegExp(B + "(?:jede woche|wöchentlich)" + E, "i"))) out.repeat = "weekly";
  else if (take(new RegExp(B + "(?:jeden monat|monatlich)" + E, "i"))) out.repeat = "monthly";
  else if (take(new RegExp(B + "(?:jedes jahr|jährlich)" + E, "i"))) out.repeat = "yearly";

  // Datum
  if (!out.due_date) {
    if (take(new RegExp(B + "(?:bis |am )?übermorgen" + E, "i"))) out.due_date = isoDate(addDays(today, 2));
    else if (take(new RegExp(B + "(?:bis |am )?heute" + E, "i"))) out.due_date = isoDate(today);
    else if (take(new RegExp(B + "(?:bis |am )?morgen" + E, "i"))) out.due_date = isoDate(addDays(today, 1));
    else if (take(new RegExp(B + "nächste woche" + E, "i"))) out.due_date = isoDate(nextWeekday("montag", false));
    else if ((m = take(new RegExp(B + "in (\\d{1,3}) tag(?:en)?" + E, "i")))) out.due_date = isoDate(addDays(today, +m[1]));
    else if ((m = take(new RegExp(B + "in (\\d{1,2}|einer) woche(?:n)?" + E, "i")))) {
      const n = m[1].toLowerCase() === "einer" ? 1 : +m[1];
      out.due_date = isoDate(addDays(today, 7 * n));
    }
    else if ((m = take(new RegExp(B + "(?:bis |am )?(" + WEEKDAYS.join("|") + ")" + E, "i")))) {
      out.due_date = isoDate(nextWeekday(m[1].toLowerCase(), false));
    }
    else if ((m = take(new RegExp(B + "(?:bis |am )?(\\d{1,2})\\.(\\d{1,2})\\.(\\d{2,4})?" + E, "i")))) {
      const day = +m[1], mon = +m[2];
      let year = m[3] ? +m[3] : today.getFullYear();
      if (year < 100) year += 2000;
      let d = new Date(year, mon - 1, day);
      if (!m[3] && d < today) d = new Date(year + 1, mon - 1, day);
      if (d.getMonth() === mon - 1) out.due_date = isoDate(d);
    }
  }
  // Dauer: "für 2 Std", "1,5 h", "30 min", "90 Minuten"
  if ((m = take(new RegExp(B + "(?:für\\s+)?(\\d+(?:[.,]\\d+)?)\\s*(std\\.?|stunden?|h|min\\.?|minuten?)" + E, "i")))) {
    const n = parseFloat(m[1].replace(",", "."));
    const mins = /^m/i.test(m[2]) ? Math.round(n) : Math.round(n * 60);
    if (mins > 0 && mins <= 10080) out.duration_minutes = mins;
  }

  // Uhrzeit: "um 15 Uhr", "15:30", "um 9.15", "18 Uhr"
  if ((m = take(new RegExp(B + "(?:um\\s+)?(\\d{1,2})[:.](\\d{2})(?:\\s*uhr)?" + E, "i"))) ||
      (m = take(new RegExp(B + "(?:um\\s+)?(\\d{1,2})\\s*uhr" + E, "i"))) ||
      (m = take(new RegExp(B + "um\\s+(\\d{1,2})" + E, "i")))) {
    const h = +m[1], min = m[2] ? +m[2] : 0;
    if (h < 24 && min < 60) out.due_time = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }
  if (out.due_time && !out.due_date) out.due_date = isoDate(today);

  if (out.repeat !== "none" && !out.due_date) out.due_date = isoDate(today);

  const title = text.replace(/\s+/g, " ").trim().replace(/^[,.\-–]+|[,.\-–]+$/g, "").trim();
  out.title = title.charAt(0).toUpperCase() + title.slice(1);
  return out;
}

// Nächster Wochentag; includeToday = heute zählt mit (für "jeden Dienstag")
function nextWeekday(name, includeToday) {
  const target = WEEKDAYS.indexOf(name);
  const today = startOfToday();
  let diff = (target - today.getDay() + 7) % 7;
  if (diff === 0 && !includeToday) diff = 7;
  return addDays(today, diff);
}


let SHOP_HISTORY = new Map();

const CATEGORIES = [
  { id: "obst", name: "Obst & Gemüse", icon: "🥦", words: [
    "obst", "gemüse", "apfel", "äpfel", "banane", "birne", "orange", "mandarine", "clementine", "zitrone", "limette",
    "traube", "erdbeer", "himbeer", "heidelbeer", "blaubeer", "beeren", "kiwi", "mango", "ananas", "melone", "pfirsich",
    "nektarine", "pflaume", "kirsche", "avocado", "tomate", "gurke", "salat", "paprika", "zwiebel", "knoblauch",
    "kartoffel", "karotte", "möhre", "zucchini", "aubergine", "brokkoli", "blumenkohl", "kohl", "spinat", "lauch",
    "porree", "sellerie", "champignon", "pilze", "ingwer", "kräuter", "petersilie", "schnittlauch", "basilikum",
    "radieschen", "rucola", "kürbis", "süßkartoffel", "fenchel", "spargel", "rote bete", "feldsalat"
  ]},
  { id: "backwaren", name: "Brot & Backwaren", icon: "🥖", words: [
    "brot", "brötchen", "toast", "baguette", "croissant", "laugen", "brezel", "breze", "kuchen", "semmel",
    "wraps", "tortilla", "knäckebrot", "zwieback", "ciabatta", "berliner"
  ]},
  { id: "kuehl", name: "Milch, Käse & Eier", icon: "🧀", words: [
    "milch", "joghurt", "jogurt", "quark", "sahne", "butter", "käse", "gouda", "mozzarella", "feta", "parmesan",
    "frischkäse", "schmand", "creme fraiche", "crème fraîche", "eier", "ei", "margarine", "skyr", "kefir",
    "buttermilch", "pudding", "hafermilch", "sojamilch", "hefe"
  ]},
  { id: "fleisch", name: "Fleisch, Wurst & Fisch", icon: "🥩", words: [
    "fleisch", "hack", "hähnchen", "hühnchen", "huhn", "pute", "rind", "schwein", "wurst", "salami", "schinken",
    "speck", "bacon", "würstchen", "steak", "schnitzel", "lachs", "fisch", "garnelen", "aufschnitt", "filet",
    "frikadelle", "bratwurst", "leberkäse", "gyros", "lamm"
  ]},
  { id: "tiefkuehl", name: "Tiefkühl", icon: "🧊", words: [
    "tiefkühl", "tk", "pizza", "eis", "pommes", "fischstäbchen", "eiswürfel", "kroketten", "gefroren"
  ]},
  { id: "vorrat", name: "Vorrat & Konserven", icon: "🥫", words: [
    "nudeln", "spaghetti", "pasta", "penne", "fusilli", "lasagne", "reis", "mehl", "zucker", "salz", "pfeffer", "öl",
    "olivenöl", "essig", "müsli", "cornflakes", "haferflocken", "linsen", "kichererbsen", "bohnen", "brühe",
    "gewürz", "honig", "marmelade", "konfitüre", "dose", "konserve", "passierte", "soße", "sauce", "ketchup",
    "senf", "mayo", "mayonnaise", "pesto", "backpulver", "vanillezucker", "puderzucker", "mais", "thunfisch",
    "brotaufstrich", "erdnussbutter", "tomatenmark", "suppe"
  ]},
  { id: "suesses", name: "Süßes & Snacks", icon: "🍫", words: [
    "schokolade", "schoko", "chips", "gummibärchen", "kekse", "keks", "bonbons", "süßigkeiten", "popcorn",
    "nüsse", "erdnüsse", "salzstangen", "riegel", "nutella", "pralinen", "lakritz", "cracker", "flips", "waffeln"
  ]},
  { id: "getraenke", name: "Getränke", icon: "🥤", words: [
    "wasser", "sprudel", "saft", "cola", "limo", "limonade", "bier", "wein", "sekt", "schorle", "eistee",
    "kaffee", "tee", "kakao", "mineralwasser", "fanta", "sprite", "energy", "smoothie", "espresso", "kaffeepads",
    "kapseln", "radler", "prosecco", "gin", "whisky", "rum", "aperol"
  ]},
  { id: "drogerie", name: "Drogerie", icon: "🧴", words: [
    "shampoo", "duschgel", "seife", "zahnpasta", "zahncreme", "zahnbürste", "zahnseide", "deo", "creme",
    "windeln", "taschentücher", "rasierer", "rasierklingen", "rasierschaum", "tampons", "binden", "watte",
    "wattepads", "pflaster", "sonnencreme", "bodylotion", "lotion", "haarspray", "spülung", "haargel",
    "mundspülung", "feuchttücher", "abschminktücher"
  ]},
  { id: "haushalt", name: "Haushalt", icon: "🧽", words: [
    "spülmittel", "spüli", "waschmittel", "weichspüler", "müllbeutel", "müllsäcke", "alufolie",
    "frischhaltefolie", "backpapier", "küchenrolle", "küchentücher", "schwamm", "schwämme", "reiniger",
    "putzmittel", "batterien", "glühbirne", "kerzen", "spülmaschinentabs", "tabs", "entkalker",
    "toilettenpapier", "klopapier", "gefrierbeutel", "servietten", "streichhölzer", "feuerzeug"
  ]},
  { id: "sonstiges", name: "Sonstiges", icon: "🛍️", words: [] }
];
const CAT_BY_ID = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));


// ---------- Eingabe verstehen ----------
const UNIT = "(?:x|×|g|gr|kg|l|ml|cl|stk\\.?|stück|pck\\.?|packung(?:en)?|pkg|dose(?:n)?|flasche(?:n)?|becher|bund|netz|kiste(?:n)?|beutel|glas|gläser|tüte(?:n)?|rolle(?:n)?|kasten|kästen)";
const QTY = `\\d+(?:[.,]\\d+)?\\s*${UNIT}?`;
const RE_LEAD = new RegExp(`^(${QTY})\\s+(.+)$`, "i");
const RE_TRAIL = new RegExp(`^(.+?)\\s+(${QTY})$`, "i");

function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function parseEntry(raw) {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return null;
  let m = text.match(RE_LEAD);
  if (m) return { quantity: m[1].trim(), name: capitalize(m[2].trim()) };
  m = text.match(RE_TRAIL);
  if (m) return { quantity: m[2].trim(), name: capitalize(m[1].trim()) };
  return { quantity: "", name: capitalize(text) };
}

// Mehrere Artikel auf einmal: "Milch, Eier, 1,5 l Cola" oder zeilenweise
function splitEntries(text) {
  // Dezimal-Kommas ("1,5 l") vorübergehend schützen, dann an Komma/Semikolon/Zeile trennen
  return text
    .replace(/(\d),(\d)/g, "$1\u0001$2")
    .split(/[,;\n]/)
    .map(s => s.replace(/\u0001/g, ","))
    .map(parseEntry)
    .filter(Boolean);
}

// Kategorie erraten: zuerst aus früheren Einkäufen, sonst nach Stichworten.
// Bei zusammengesetzten Wörtern zählt der hintere Teil ("Orangensaft" → Getränke).
function guessCategory(name) {
  const key = name.toLowerCase().trim();
  const known = SHOP_HISTORY.get(key);
  if (known) return known.category;

  const words = [...key.matchAll(/[a-zäöüß]+/g)];
  let best = "sonstiges", bestEnd = -1, bestLen = 0;

  for (const cat of CATEGORIES) {
    for (const kw of cat.words) {
      let end = -1;
      if (kw.length <= 3) {
        for (const w of words) if (w[0] === kw) end = Math.max(end, w.index + w[0].length);
      } else {
        const idx = key.lastIndexOf(kw);
        if (idx >= 0) end = idx + kw.length;
      }
      if (end < 0) continue;
      if (end > bestEnd || (end === bestEnd && kw.length > bestLen)) {
        best = cat.id; bestEnd = end; bestLen = kw.length;
      }
    }
  }
  return best;
}


// ---------------------------------------------------------------------
// Mails in Aufgaben, Einkäufe oder Notizen umwandeln
// ---------------------------------------------------------------------

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const MAX_PER_RUN = 20;
const MAX_MAIL_BYTES = 30 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FOLDER_DONE = "Pichis-Erledigt";
const FOLDER_REJECTED = "Pichis-Abgelehnt";
const TAG_COLORS = ["#E0703F", "#2F5D50", "#3B6EA5", "#8E5BB5", "#B7791F", "#0F766E", "#BE185D", "#4B5563", "#C2410C"];

function adminClient() {
  return createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
}

function safeName(name) {
  return (name || "datei").normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_").slice(-80) || "datei";
}

// "AW: WG: Fwd: Betreff" → "Betreff"
function cleanSubject(s) {
  let t = String(s || "").trim(), prev;
  do { prev = t; t = t.replace(/^\s*(re|aw|wg|fw|fwd|tr|antw|weitergeleitet)\s*(\[\d+\])?\s*:\s*/i, ""); } while (t !== prev);
  return t.trim();
}

// „Link“, „Links“, „Link: Titel“ oder „Link https://…“ → Rest; sonst null („Link zur Bank suchen“ bleibt eine Aufgabe)
function linkRest(s) {
  const m = String(s || "").match(/^links?\s*(?::\s*(.*)|((?:https?:\/\/|www\.).*))?$/i);
  return m ? (m[1] || m[2] || "").trim() : null;
}

// Art der Mail: über "+einkauf"/"+notiz" in der Adresse oder "Einkauf:"/"Notiz:" im Betreff
function detectKind(mail, inbox) {
  const local = (inbox.split("@")[0] || "").toLowerCase();
  const subjAll = cleanSubject(mail.subject);
  const afterColon = (s, re) => { const m = s.match(re); return m ? m[m.length - 1] : s; };
  for (const r of mail.recipients) {
    const m = r.match(/^([^+@]+)\+([^@]+)@/);
    if (!m || m[1] !== local) continue;
    const tag = m[2].toLowerCase();
    if (/^(einkauf|einkaufen|einkaufsliste|shop|liste)/.test(tag)) return {
      kind: "shopping",
      list: tag.replace(/^(einkaufsliste|einkaufen|einkauf|shop|liste)-?/, ""),
      rest: afterColon(subjAll, /^(einkaufsliste|einkaufen|einkauf)\b[^:]*:\s*(.*)$/i),
    };
    if (/^(notiz|note|notizen)/.test(tag)) return { kind: "note", rest: afterColon(subjAll, /^notiz\s*:\s*(.*)$/i) };
    if (/^links?$/.test(tag)) return { kind: "link", rest: linkRest(subjAll) ?? subjAll };
    if (/^(aufgabe|todo|aufgaben)/.test(tag)) return { kind: "todo", rest: afterColon(subjAll, /^(aufgabe|todo)\s*:\s*(.*)$/i) };
  }
  const subj = cleanSubject(mail.subject);
  let m;
  const lk = linkRest(subj);
  if (lk !== null) return { kind: "link", rest: lk };
  if ((m = subj.match(/^(einkaufsliste|einkaufen|einkauf)\b\s*([^:]*):\s*(.*)$/i))) return { kind: "shopping", list: m[2].trim(), rest: m[3] };
  if ((m = subj.match(/^(notiz)\s*:\s*(.*)$/i))) return { kind: "note", rest: m[2] };
  if ((m = subj.match(/^(aufgabe|todo)\s*:\s*(.*)$/i))) return { kind: "todo", rest: m[2] };
  return { kind: "todo" };
}

async function loadUsers(admin) {
  const map = new Map();
  for (let page = 1; page < 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    for (const u of data.users || []) if (u.email) map.set(u.email.toLowerCase(), u.id);
    if (!data.users || data.users.length < 1000) break;
  }
  // Weitere eigene Adressen – eine Registrierungs-Adresse hat immer Vorrang
  const { data: extra, error: exErr } = await admin.from("mail_senders").select("address, user_id");
  if (exErr) console.warn("Absender-Liste:", exErr.message);
  for (const x of extra || []) if (!map.has(x.address)) map.set(x.address, x.user_id);
  return map;
}

async function householdOf(admin, userId) {
  const { data } = await admin.from("household_members").select("household_id, joined_at")
    .eq("user_id", userId).order("joined_at", { ascending: true }).limit(1);
  return data && data[0] ? data[0].household_id : null;
}

async function membersOf(admin, hid) {
  const { data: mem } = await admin.from("household_members").select("user_id").eq("household_id", hid);
  const ids = (mem || []).map((m) => m.user_id);
  const { data: profs } = await admin.from("profiles").select("id, display_name").in("id", ids);
  return (profs || []).map((p) => ({ id: p.id, name: p.display_name || "" }));
}

async function ensureTags(admin, hid, names, existing) {
  const ids = [];
  for (const name of names) {
    const clean = String(name).trim().slice(0, 40);
    if (!clean) continue;
    let tag = existing.find((t) => t.name.toLowerCase() === clean.toLowerCase());
    if (!tag) {
      const { data, error } = await admin.from("event_tags").insert({
        household_id: hid, name: clean, color: TAG_COLORS[existing.length % TAG_COLORS.length],
      }).select("id, name, color").single();
      if (error) continue;
      tag = data;
      existing.push(tag);
    }
    ids.push(tag.id);
  }
  return ids;
}

function trimText(text, max) {
  const t = String(text || "").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// ---------- Aufgabe ----------
async function makeTodo(admin, ctx, mail, subject) {
  const { hid, userId } = ctx;
  const members = await membersOf(admin, hid);
  const { data: tags } = await admin.from("event_tags").select("id, name, color").eq("household_id", hid);
  const tagList = tags || [];

  const firstLine = mail.text.split("\n").find((l) => l.trim()) || "";
  const p = parseTodo(subject || firstLine || "Aufgabe per Mail", members, tagList);
  if (!p.title) p.title = trimText(firstLine, 200) || "Aufgabe per Mail";
  if (!p.due_date && mail.due) { p.due_date = mail.due.date; if (!p.due_time) p.due_time = mail.due.time; }
  const newTagIds = await ensureTags(admin, hid, p.new_tags, tagList);
  const tagIds = [...new Set([...p.tag_ids, ...newTagIds])];

  const row = {
    household_id: hid,
    title: trimText(p.title, 200),
    notes: trimText(mail.text, 2000),
    due_date: p.due_date,
    due_time: p.due_time,
    duration_minutes: p.duration_minutes,
    priority: p.priority,
    repeat: p.repeat,
    is_private: p.is_private,
    assigned_to: p.assigned_to || userId,
    created_by: userId,
  };
  if (tagIds.length) row.tag_ids = tagIds;
  if (p.repeat_interval > 1) row.repeat_interval = p.repeat_interval;

  let { data: todo, error } = await admin.from("todos").insert(row).select().single();
  if (error && /tag_ids/.test(error.message || "")) {          // Schritt 12 noch nicht eingespielt
    delete row.tag_ids;
    ({ data: todo, error } = await admin.from("todos").insert(row).select().single());
  }
  if (error) throw error;

  // Anhänge
  let saved = 0;
  for (const a of mail.attachments.slice(0, 10)) {
    if (a.bytes.length > MAX_FILE_BYTES) continue;
    const path = `${hid}/${todo.id}/${crypto.randomUUID()}-${safeName(a.name)}`;
    const up = await admin.storage.from("todo-files").upload(path, new Blob([a.bytes], { type: a.type || "application/octet-stream" }), {
      contentType: a.type || "application/octet-stream", upsert: false,
    });
    if (up.error) { console.warn("Anhang:", up.error.message); continue; }
    const ins = await admin.from("todo_attachments").insert({
      todo_id: todo.id, household_id: hid, path, name: a.name.slice(0, 255), size: a.bytes.length, mime: a.type || "", uploaded_by: userId,
    });
    if (ins.error) { await admin.storage.from("todo-files").remove([path]); continue; }
    saved++;
  }

  const extras = [];
  if (todo.due_date) {
    const [, mm, dd] = todo.due_date.split("-");
    extras.push(`fällig ${+dd}.${+mm}.${todo.due_time ? " " + String(todo.due_time).slice(0, 5) : ""}`);
  }
  if (saved) extras.push(`📎 ${saved}`);

  const who = todo.assigned_to === userId ? "du" : (members.find((m) => m.id === todo.assigned_to) || {}).name || "?";
  const lost = mail.attachments.length - saved;
  const tagNames = tagIds.map((id) => (tagList.find((t) => t.id === id) || {}).name).filter(Boolean);
  const lines = [
    `✅ ${todo.title}`, "",
    `Fällig: ${todo.due_date ? dateText(todo.due_date) + (todo.due_time ? `, ${String(todo.due_time).slice(0, 5)} Uhr` : "") : "kein Datum erkannt"}`,
    `Zuständig: ${who}`,
    todo.duration_minutes ? `Dauer: ${todo.duration_minutes} Min.` : "",
    REPEAT_TEXT[todo.repeat] ? `Wiederholung: ${todo.repeat_interval > 1 ? `alle ${todo.repeat_interval} ${{ daily: "Tage", weekly: "Wochen", monthly: "Monate", yearly: "Jahre" }[todo.repeat] || "Mal"}` : REPEAT_TEXT[todo.repeat]}` : "",
    todo.priority ? "Als wichtig markiert" : "",
    todo.is_private ? "Privat" : "",
    tagNames.length ? `Tags: ${tagNames.join(", ")}` : "",
    saved ? `Anlagen: ${saved}` : "",
    lost > 0 ? `⚠️ ${lost} Anlage${lost === 1 ? "" : "n"} nicht übernommen (zu groß, zu viele oder Fehler beim Speichern)` : "",
  ].filter((l, i) => l || i === 1);
  return { feedback: { subject: `✅ Aufgabe angelegt: ${todo.title}`, lines }, id: todo.id, title: todo.title, assigned: todo.assigned_to, private: todo.is_private, summary: extras.join(" · ") };
}

// ---------- Einkauf ----------
const STOP_LINE = /^(viele|liebe|beste|herzliche|schöne|freundliche)?\s*(grüße|grüsse|gruß|gruss)|^(lg|vg|mfg|gruß|danke|thx|cheers|bis\s+später|mit freundlichen)\b|^gesendet von|^von meinem|^sent from|^-----/i;

async function makeShopping(admin, ctx, mail, detected) {
  const { hid, userId } = ctx;
  const { data: lists } = await admin.from("shopping_lists").select("id, name, sort_order").eq("household_id", hid).order("sort_order");
  if (!lists || !lists.length) throw new UserError("Keine Einkaufsliste vorhanden.");
  const want = (detected.list || "").toLowerCase().replace(/[-_]/g, " ").trim();
  const list = (want && (lists.find((l) => l.name.toLowerCase() === want) || lists.find((l) => l.name.toLowerCase().startsWith(want)))) || lists[0];

  // Artikel: aus dem Betreff (nach "Einkauf:") und Zeile für Zeile aus dem Text
  const sources = [];
  if (detected.rest) sources.push(detected.rest);
  for (const line of mail.text.split("\n")) {
    const l = line.replace(/^[\s>*•·\-–]+|\s+$/g, "").replace(/^\d+[.)]\s+/, "");
    if (!l) continue;
    if (STOP_LINE.test(l)) break;
    if (l.length > 60) continue;              // Fließtext überspringen
    sources.push(l);
  }
  const entries = sources.flatMap((s) => splitEntries(s.replace(/\s+(?:und|&|\+)\s+/gi, ", "))).slice(0, 50);
  if (!entries.length) throw new UserError("Keine Artikel in der Mail gefunden.");

  const { data: hist } = await admin.from("shopping_history").select("name_key, name, category").eq("household_id", hid);
  SHOP_HISTORY = new Map((hist || []).map((h) => [h.name_key, h]));
  const { data: existing } = await admin.from("shopping_items").select("id, name, is_done").eq("list_id", list.id);

  let added = 0, reopened = 0;
  const onList = [], already = [];
  for (const e of entries) {
    const ex = (existing || []).find((x) => x.name.toLowerCase() === e.name.toLowerCase());
    if (ex && !ex.is_done) { already.push(e.name); continue; }
    if (ex && ex.is_done) {
      await admin.from("shopping_items").update({ is_done: false, quantity: e.quantity }).eq("id", ex.id);
      reopened++;
      onList.push(e);
      continue;
    }
    const { error } = await admin.from("shopping_items").insert({
      list_id: list.id, household_id: hid, name: e.name, quantity: e.quantity, category: guessCategory(e.name), created_by: userId,
    });
    if (!error) { added++; onList.push(e); }
  }
  const lines = [
    `🛒 Liste „${list.name}“`, "",
    ...onList.map((e) => `• ${e.quantity ? e.quantity + " " : ""}${e.name}`),
    ...(already.length ? [...(onList.length ? [""] : []), `Stand schon drauf: ${already.join(", ")}`] : []),
  ];
  return { feedback: { subject: `🛒 ${added + reopened} Artikel auf „${list.name}“`, lines }, id: null, title: `${added + reopened} Artikel auf „${list.name}“`, summary: entries.map((e) => e.name).slice(0, 8).join(", ") };
}

// ---------- Notiz ----------
async function makeNote(admin, ctx, mail, subject) {
  const { hid, userId } = ctx;
  const title = trimText(subject, 200);
  let body = trimText(mail.text, 19500);
  if (mail.attachments.length) body += `\n\n(${mail.attachments.length} Anhang/Anhänge nicht übernommen – Notizen haben keine Anlagen.)`;
  if (!title && !body.trim()) throw new UserError("Leere Mail.");
  const { data, error } = await admin.from("notes").insert({
    household_id: hid, title: title || "Notiz per Mail", body, created_by: userId, updated_by: userId,
    ...(mail.due ? { note_date: mail.due.date, note_time: mail.due.time } : {}),
  }).select("id, title").single();
  if (error) throw error;
  const lines = [`📝 ${data.title}`, ...(mail.attachments.length ? ["", "⚠️ Anhänge wurden nicht übernommen, Notizen haben keine Anlagen."] : [])];
  return { feedback: { subject: `📝 Notiz angelegt: ${data.title}`, lines }, id: data.id, title: data.title, summary: "" };
}

// ---------- Link ----------
// Gleiche Regeln wie cleanUrl in js/links.js
function cleanUrl(raw) {
  try {
    const u = new URL(String(raw).replace(/[).,;!?'”“]+$/, ""));
    if (!/^https?:$/.test(u.protocol)) return "";
    for (const k of [...u.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|igshid|mc_cid|mc_eid)$/i.test(k)) u.searchParams.delete(k);
    return u.href.length <= 2000 ? u.href : "";
  } catch { return ""; }
}

async function makeLink(admin, ctx, mail, subject) {
  const { hid, userId } = ctx;
  const RE = /https?:\/\/[^\s<>"]+/gi;
  // Signatur nicht mitlesen
  const lines0 = String(mail.text || "").split("\n");
  const stop = lines0.findIndex((l) => STOP_LINE.test(l.trim()));
  const text = (stop >= 0 ? lines0.slice(0, stop) : lines0).join("\n");
  // Auch ohne https:// („www.heise.de/news“, „heise.de/news“), aber keine Mailadressen
  const BARE = /(?<![\w@.\/-])(?:www\.)?(?:[a-z0-9-]+\.)+(?:de|com|net|org|eu|app|io|info|tv|me|shop|online|at|ch|uk|fr|it|nl|news|blog|dev|ai|be)(?![\w@.-]*@)(?![a-z0-9-])(?:[\/?#][^\s<>"]*)?/gi;
  let found = [...(subject.match(RE) || []), ...(text.match(RE) || [])];
  if (!found.length) found = [...(subject.match(BARE) || []), ...(text.match(BARE) || [])].map((x) => "https://" + x);
  if (!found.length) found = (mail.hrefs || []).slice(0, 1);
  const urls = [...new Set(found.map(cleanUrl).filter(Boolean))].slice(0, 10);
  if (!urls.length) throw new UserError("In der Mail steht keine Internetadresse.");
  const title = urls.length === 1 ? trimText(subject.replace(RE, "").replace(BARE, "").trim(), 300) : "";
  const site = (u) => new URL(u).hostname.replace(/^www\./, "");

  const { data: have, error: e0 } = await admin.from("links").select("id, url").eq("user_id", userId).in("url", urls);
  if (e0) throw e0;
  if (have.length) {
    const { error } = await admin.from("links").update({ is_read: false }).in("id", have.map((x) => x.id));
    if (error) throw error;
  }
  const fresh = urls.filter((u) => !have.some((x) => x.url === u));
  if (fresh.length) {
    const { error } = await admin.from("links").insert(fresh.map((url) => ({ household_id: hid, user_id: userId, url, title, site: site(url), source: "mail" })));
    if (error) throw error;
  }
  const name = title || (urls.length === 1 ? site(urls[0]) : `${urls.length} Links`);
  // In der Antwort nur der Name der Seite ohne Endung: Adressen blockiert der Spamfilter
  const plain = title || (urls.length === 1 ? site(urls[0]).split(".").slice(0, -1).join(" ") : name);
  return { feedback: { subject: `🔖 Link gespeichert: ${plain}`, lines: [`🔖 ${plain}`, "", fresh.length ? "Steht jetzt in der App unter „Links“ bei „Ungelesen“." : "War schon vorhanden und steht wieder unter „Links“ bei „Ungelesen“."] }, id: null, title: name, summary: "" };
}

// ---------------------------------------------------------------------
// Feedback-Mail: kurze Antwort, was aus einer Mail geworden ist
// (Mailversand wie in der Funktion "digest": SMTP über TLS, Port 465)
// Secrets: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, optional DIGEST_FROM
// ---------------------------------------------------------------------

function b64Utf8(s: string) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function wrap76(b64: string) {
  return b64.replace(/.{1,76}/g, "$&\r\n");
}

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

// Links weglassen: Stratos Spamfilter lehnt Mails mit bestimmten Adressen ab
const LINK_TEXT_RE = /(?:https?|webcals?):\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|(?:[\w.+-]+@)?\b(?:[a-z0-9-]+\.)+(?:de|com|net|org|eu|app|io|info|tv|me|shop|online|at|ch)\b(?:\/[^\s<>"]*)?/gi;
function stripLinksText(s: string) {
  return s.replace(LINK_TEXT_RE, "[Link siehe App]");
}

// Automatische Mails (Abwesenheit, Newsletter, Unzustellbar) nie beantworten
function isAutomatic(h) {
  const v = (n) => (h.get(n) || [""])[0].toLowerCase();
  return (v("auto-submitted") && v("auto-submitted") !== "no") || /bulk|junk|list|auto_reply/.test(v("precedence")) ||
    h.has("list-id") || h.has("x-autoreply") || /^<>$/.test(v("return-path"));
}

// Geht nur an die Absender-Adresse, die vorher als eigene erkannt wurde
async function sendFeedback(admin, userId, mail, subject, lines) {
  try {
    if (mail.auto) return;
    const { data: prof } = await admin.from("profiles").select("mail_feedback").eq("id", userId).maybeSingle();
    if (!prof || !prof.mail_feedback) return;
    const host = Deno.env.get("SMTP_HOST"), user = Deno.env.get("SMTP_USER"), pass = Deno.env.get("SMTP_PASS");
    const port = Number(Deno.env.get("SMTP_PORT") || "465");
    if (!host || !user || !pass) { console.warn("Feedback-Mail: SMTP-Secrets fehlen."); return; }
    const from = Deno.env.get("DIGEST_FROM") || user;
    const f = parseAddress(from);
    // Nie an das eigene Postfach antworten, sonst schreibt sich die App selbst
    const own = [f.email, user, Deno.env.get("IMAP_USER") || "", Deno.env.get("MAILIN_ADDRESS") || ""].map((a) => a.trim().toLowerCase());
    if (own.includes(mail.from)) return;
    const body = stripLinksText(lines.join("\n")) + "\n\n--\nAutomatische Antwort von Pichis Planner. Abschalten: in der App unter „Eingang“.";
    const message = [
      `From: ${encodeHeaderWord(f.name || "Pichis Planner")} <${f.email}>`,
      `To: <${mail.from}>`,
      `Subject: ${encodeHeaderWord(stripLinksText(subject).slice(0, 160))}`,
      `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
      `Message-ID: <${crypto.randomUUID()}@${f.email.split("@")[1]}>`,
      ...(mail.messageId ? [`In-Reply-To: ${mail.messageId}`, `References: ${mail.messageId}`] : []),
      "Auto-Submitted: auto-replied",
      "X-Auto-Response-Suppress: All",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      wrap76(b64Utf8(body)),
    ].join("\r\n");
    await smtpSend(host.trim(), port, user.trim(), pass, from, mail.from, message);
  } catch (err) {
    console.error("Feedback-Mail:", err);      // die Aufgabe ist trotzdem angelegt
  }
}

const REPEAT_TEXT = { daily: "täglich", weekdays: "werktags", weekly: "wöchentlich", monthly: "monatlich", yearly: "jährlich" };
function dateText(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"][new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}., ${d}.${m}.${y}`;
}

// ---------- Push ----------
async function notify(admin, userIds, payload) {
  if (!userIds.length) return;
  const { data: keyRow } = await admin.from("app_secrets").select("value").eq("key", "vapid").maybeSingle();
  const keys = keyRow && keyRow.value;
  if (!keys || !keys.publicKey) return;
  const { data: subs } = await admin.from("push_subscriptions").select("id, endpoint, p256dh, auth").in("user_id", userIds);
  const s0 = Deno.env.get("PUSH_CONTACT") || Deno.env.get("IMAP_USER") || "";
  const subject = s0.startsWith("mailto:") ? s0 : `mailto:${s0 || "admin@example.com"}`;
  const gone = [];
  for (const s of subs || []) {
    try {
      const st = await sendPush(s, payload, keys, subject);
      if (st === 404 || st === 410) gone.push(s.id);
    } catch (err) { console.warn("Push:", err); }
  }
  if (gone.length) await admin.from("push_subscriptions").delete().in("id", gone);
}

// ---------------------------------------------------------------------
// Ablauf: Postfach abrufen und abarbeiten
// ---------------------------------------------------------------------

async function processOne(admin, users, inbox, raw) {
  const mail = parseMail(raw);
  const userId = users.get(mail.from);
  if (!userId) return { status: "rejected", reason: `Unbekannter Absender ${mail.from || "?"}` };
  const hid = await householdOf(admin, userId);
  if (!hid) return { status: "rejected", reason: "Absender gehört zu keinem Haushalt" };

  const detected = detectKind(mail, inbox);
  const subject = cleanSubject(detected.rest !== undefined ? detected.rest : mail.subject);
  if (detected.kind === "shopping" && detected.rest !== undefined) detected.rest = cleanSubject(detected.rest);
  try {
    const r = await createItem(admin, { hid, userId }, mail, detected, subject, "mail");
    return { ...r, reply: () => sendFeedback(admin, userId, mail, r.feedback.subject, r.feedback.lines) };
  } catch (err) {
    // Mit dem Inhalt ist nichts anzufangen: nicht endlos neu versuchen, sondern Bescheid geben
    if (!(err instanceof UserError)) throw err;
    return { status: "rejected", reason: err.message, reply: () => sendFeedback(admin, userId, mail,
      `⚠️ Nicht angelegt: ${trimText(mail.subject, 120) || "Mail ohne Betreff"}`,
      [`Aus deiner Mail konnte nichts angelegt werden.`, "", `Grund: ${err.message}`, `Die Mail liegt im Postfach-Ordner „${FOLDER_REJECTED}“.`]) };
  }
}

// Anlegen + Protokoll + Mitteilungen – gemeinsam für Mail und Siri
async function createItem(admin, ctx, mail, detected, subject, source) {
  const { hid, userId } = ctx;
  let res;
  if (detected.kind === "shopping") res = await makeShopping(admin, ctx, mail, detected);
  else if (detected.kind === "link") res = await makeLink(admin, ctx, mail, subject);
  else if (detected.kind === "note") res = await makeNote(admin, ctx, mail, subject);
  else res = await makeTodo(admin, ctx, mail, subject);

  const logRow = {
    household_id: hid, user_id: userId, kind: detected.kind, subject: trimText(mail.subject, 300),
    result: trimText([res.title, res.summary].filter(Boolean).join(" · "), 300), target_id: res.id, source,
  };
  const lg = await admin.from("mail_log").insert(logRow);
  if (lg.error && /source/.test(lg.error.message || "")) { delete logRow.source; await admin.from("mail_log").insert(logRow); }

  const icon = { todo: "✅", shopping: "🛒", note: "📝", link: "🔖" }[detected.kind];
  const url = { todo: "/#/aufgaben", shopping: "/#/einkauf", note: "/#/notizen", link: "/#/links" }[detected.kind];
  if (source === "mail") {
    await notify(admin, [userId], { title: `${icon} Per Mail angelegt`, body: trimText(res.title + (res.summary ? " · " + res.summary : ""), 180), url, tag: "mailin-" + (res.id || Date.now()) });
  }
  if (detected.kind === "todo" && res.assigned && res.assigned !== userId && !res.private) {
    const { data: me } = await admin.from("profiles").select("display_name").eq("id", userId).maybeSingle();
    await notify(admin, [res.assigned], { title: `✅ Neue Aufgabe von ${(me && me.display_name) || "jemandem"}`, body: trimText(res.title, 180), url: "/#/aufgaben", tag: "task-" + res.id });
  }
  return { status: "done", kind: detected.kind, title: res.title, feedback: res.feedback };
}

async function runMailbox(admin) {
  const host = Deno.env.get("IMAP_HOST");
  const port = Number(Deno.env.get("IMAP_PORT") || "993");
  const user = Deno.env.get("IMAP_USER");
  const pass = Deno.env.get("IMAP_PASS");
  if (!host || !user || !pass) throw new UserError("Secrets IMAP_HOST, IMAP_USER und IMAP_PASS müssen gesetzt sein.", 500);

  const result = { checked: 0, done: 0, rejected: 0, failed: 0, details: [] };
  const im = await Imap.open(host.trim(), port, Deno.connectTls);
  try {
    await im.login(user.trim(), pass);
    await im.capabilities();
    const prefix = await im.namespacePrefix();
    const done = prefix + FOLDER_DONE, rejected = prefix + FOLDER_REJECTED;
    await im.cmd(`CREATE "${done}"`, true);
    await im.cmd(`CREATE "${rejected}"`, true);
    await im.cmd("SELECT INBOX");

    const uids = (await im.searchUids("UNDELETED")).slice(0, MAX_PER_RUN);
    if (!uids.length) return result;
    const users = await loadUsers(admin);
    const inbox = user.trim().toLowerCase();

    for (const uid of uids) {
      result.checked++;
      try {
        if ((await im.size(uid)) > MAX_MAIL_BYTES) {
          await im.moveTo(uid, rejected);
          result.rejected++;
          result.details.push({ uid, status: "rejected", reason: "zu groß" });
          continue;
        }
        const raw = await im.fetchRaw(uid);
        const { reply, feedback: _f, ...r } = await processOne(admin, users, inbox, raw);
        if (r.status === "rejected") {
          await im.moveTo(uid, rejected);
          result.rejected++;
        } else {
          await im.moveTo(uid, done);
          result.done++;
        }
        result.details.push({ uid, ...r });
        if (reply) await reply();               // erst nach dem Verschieben, damit nichts doppelt kommt
      } catch (err) {
        // Bei Fehlern bleibt die Mail im Posteingang und wird beim nächsten Lauf erneut versucht
        result.failed++;
        result.details.push({ uid, status: "error", reason: String(err && err.message || err).slice(0, 200) });
        console.error("Mail", uid, err);
      }
    }
  } finally {
    await im.logout();
  }
  return result;
}

// ---------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------

async function currentUser(admin, req) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new UserError("Nicht angemeldet.", 401);
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data || !data.user) throw new UserError("Nicht angemeldet.", 401);
  return data.user;
}

// ---------------------------------------------------------------------
// Siri & Apple-Erinnerungen (Kurzbefehl schickt jede Erinnerung einzeln)
// ---------------------------------------------------------------------

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MONTH_NAMES = { jan: 1, feb: 2, mär: 3, mar: 3, märz: 3, apr: 4, mai: 5, jun: 6, juni: 6, jul: 7, juli: 7, aug: 8, sep: 9, sept: 9, okt: 10, oct: 10, nov: 11, dez: 12, dec: 12 };

function berlinOf(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
}

// Kurzbefehle liefern Datumsangaben je nach Einstellung unterschiedlich:
// ISO ("2026-11-12T10:00:00+01:00"), "12.11.26, 10:00", "12. Nov. 2026 um 10:00" …
function parseShortcutDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const pad = (n) => String(n).padStart(2, "0");
  let date = null, time = null, m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/))) {
    if (m[4] && /(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
      const d = new Date(s);
      if (!isNaN(+d)) { const b = berlinOf(d); date = b.date; time = b.time; }
    } else {
      date = `${m[1]}-${m[2]}-${m[3]}`;
      if (m[4]) time = `${m[4]}:${m[5]}`;
    }
  } else if ((m = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:,?\s*(?:um\s*)?(\d{1,2}):(\d{2}))?/))) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    date = `${y}-${pad(m[2])}-${pad(m[1])}`;
    if (m[4]) time = `${pad(m[4])}:${m[5]}`;
  } else if ((m = s.match(/(\d{1,2})\.\s*([A-Za-zÄäöüÖÜ]+)\.?\s*(\d{4})(?:,?\s*(?:um\s*)?(\d{1,2}):(\d{2}))?/))) {
    const mon = MONTH_NAMES[m[2].toLowerCase()] || MONTH_NAMES[m[2].toLowerCase().slice(0, 3)];
    if (mon) {
      date = `${m[3]}-${pad(mon)}-${pad(m[1])}`;
      if (m[4]) time = `${pad(m[4])}:${m[5]}`;
    }
  } else {
    const d = new Date(s);
    if (!isNaN(+d)) { const b = berlinOf(d); date = b.date; time = b.time; }
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (time === "00:00") time = null;            // nur ein Tag, keine Uhrzeit
  return { date, time };
}

// Was ist gemeint? "Einkauf: …", "Notiz: …", "Milch kaufen" → Einkauf, sonst Aufgabe
function detectKindText(title) {
  const t = cleanSubject(title);
  let m;
  const lk = linkRest(t);
  if (lk !== null) return { kind: "link", rest: lk };
  if ((m = t.match(/^(einkaufsliste|einkaufen|einkauf)\b\s*([^:]*):\s*(.*)$/i))) return { kind: "shopping", list: m[2].trim(), rest: m[3] };
  if ((m = t.match(/^notiz\s*:\s*(.*)$/i))) return { kind: "note", rest: m[1] };
  if ((m = t.match(/^(aufgabe|todo)\s*:\s*(.*)$/i))) return { kind: "todo", rest: m[2] };
  if ((m = t.match(/^(.{1,80}?)\s+(kaufen|besorgen|einkaufen)$/i)) && !/[@#!]/.test(m[1])) return { kind: "shopping", list: "", rest: m[1] };
  return { kind: "todo" };
}

async function userFromToken(admin, token) {
  const t = String(token || "").trim();
  if (!/^pp_[A-Za-z0-9_-]{20,}$/.test(t)) return null;
  const hash = await sha256Hex(t);
  const { data } = await admin.from("api_tokens").select("id, user_id").eq("token_hash", hash).maybeSingle();
  if (!data) return null;
  await admin.from("api_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  return data.user_id;
}

async function importReminder(admin, userId, body) {
  const title = String(body.title || body.titel || "").replace(/\s+/g, " ").trim().slice(0, 500);
  const notes = String(body.notes || body.notizen || "").trim().slice(0, 5000);
  if (!title && !notes) throw new UserError("Leere Erinnerung.");

  const detected = detectKindText(title || notes.split("\n")[0]);
  // Doppelte vermeiden (z. B. wenn der Kurzbefehl zweimal läuft); Links prüfen das selbst
  const key = await sha256Hex(`${title}|${notes}|${String(body.created || body.erstellt || "")}`);
  const dup = detected.kind === "link" ? {} : await admin.from("inbox_imports").insert({ user_id: userId, external_key: key });
  if (dup.error) {
    if (/duplicate|unique/i.test(dup.error.message || "")) return { status: "duplicate" };
    if (!/inbox_imports/.test(dup.error.message || "")) throw dup.error;
  }

  const hid = await householdOf(admin, userId);
  if (!hid) throw new UserError("Kein Haushalt gefunden.");
  const subject = cleanSubject(detected.rest !== undefined ? detected.rest : title);
  if (detected.kind === "shopping" && detected.rest !== undefined) detected.rest = cleanSubject(detected.rest);

  const item = { subject: title, text: notes, attachments: [], recipients: [], due: parseShortcutDate(body.due || body.faellig || body.fällig) };
  const { feedback: _f, ...r } = await createItem(admin, { hid, userId }, item, detected, subject, "siri");
  return { ok: true, ...r };
}

let running = false;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Nur POST erlaubt." }, 405);
  try {
    const admin = adminClient();
    const given = req.headers.get("x-digest-secret");
    if (given) {
      const secret = Deno.env.get("DIGEST_CRON_SECRET");
      if (!secret || given !== secret) return json({ error: "Nicht erlaubt." }, 403);
      if (running) return json({ skipped: "läuft bereits" });
      running = true;
      try { return json(await runMailbox(admin)); } finally { running = false; }
    }

    // Aufruf vom Kurzbefehl (Siri / Erinnerungen) mit persönlichem Schlüssel
    const ppToken = req.headers.get("x-pp-token");
    if (ppToken) {
      const userId = await userFromToken(admin, ppToken);
      if (!userId) return json({ ok: false, ergebnis: "fehler", error: "Zugangsschlüssel ungültig." }, 401);
      const body = await req.json().catch(() => ({}));
      try {
        const r = await importReminder(admin, userId, body);
        return json({ ok: true, ergebnis: "ok", status: r.status, kind: r.kind, title: r.title });
      } catch (err) {
        console.error("Erinnerung:", err);
        return json({ ok: false, ergebnis: "fehler", error: (err && err.message) || "Fehler" }, err instanceof UserError ? err.status : 500);
      }
    }

    // Aufrufe aus der App
    const user = await currentUser(admin, req);
    const body = await req.json().catch(() => ({}));
    if (body.action === "info") {
      const address = (Deno.env.get("MAILIN_ADDRESS") || Deno.env.get("IMAP_USER") || "").trim();
      return json({ address, configured: !!(Deno.env.get("IMAP_HOST") && Deno.env.get("IMAP_USER") && Deno.env.get("IMAP_PASS")) });
    }
    if (body.action === "run") {
      if (running) return json({ skipped: "läuft bereits" });
      running = true;
      try {
        const r = await runMailbox(admin);
        // Nur eigene Details zurückgeben
        return json({ checked: r.checked, done: r.done, rejected: r.rejected, failed: r.failed });
      } finally { running = false; }
    }
    throw new UserError("Unbekannte Aktion.");
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    console.error(err);
    return json({ error: (err && err.message) || "Unbekannter Fehler" }, status);
  }
});