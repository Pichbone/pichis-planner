// Pichis Planner – Supabase Edge Function "invite"
// Verschickt Termin-Einladungen (.ics, METHOD:REQUEST) über das eigene SMTP-Postfach.
// Empfänger müssen E-Mail-Adressen aus den Kontakten des Haushalts sein.
//
// Benötigte Secrets (Supabase → Edge Functions → Secrets):
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM
// (SUPABASE_URL und SUPABASE_ANON_KEY setzt Supabase automatisch.)

import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Nur POST" }, 405);

  try {
    const auth = req.headers.get("Authorization") || "";
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } },
    });
    const { data: userData, error: userErr } = await sb.auth.getUser();
    if (userErr || !userData.user) return json({ error: "Nicht angemeldet." }, 401);

    const { to, subject, text, ics, reply_to, from_name } = await req.json();
    if (!Array.isArray(to) || !to.length || to.length > 50) return json({ error: "Ungültige Empfängerliste." }, 400);
    if (typeof ics !== "string" || !ics.includes("BEGIN:VCALENDAR") || ics.length > 100_000) return json({ error: "Ungültige Kalenderdatei." }, 400);

    // Nur Adressen aus den eigenen Kontakten zulassen (RLS sorgt für den Haushalt)
    const { data: contacts, error: cErr } = await sb.from("contacts").select("emails");
    if (cErr) throw cErr;
    const allowed = new Set<string>();
    for (const c of contacts || []) for (const e of (c.emails || [])) if (e && e.value) allowed.add(String(e.value).trim().toLowerCase());
    const recipients = to
      .map((a: { email?: string; name?: string }) => ({ email: String(a.email || "").trim(), name: String(a.name || "").slice(0, 120) }))
      .filter((a: { email: string }) => EMAIL_RE.test(a.email) && allowed.has(a.email.toLowerCase()));
    if (!recipients.length) return json({ error: "Keine gültigen Empfänger aus den Kontakten." }, 400);

    const port = Number(Deno.env.get("SMTP_PORT") || 465);
    const transport = nodemailer.createTransport({
      host: Deno.env.get("SMTP_HOST"),
      port,
      secure: port === 465,
      auth: { user: Deno.env.get("SMTP_USER"), pass: Deno.env.get("SMTP_PASS") },
    });
    const fromAddr = Deno.env.get("SMTP_FROM") || Deno.env.get("SMTP_USER")!;
    const replyTo = typeof reply_to === "string" && EMAIL_RE.test(reply_to) ? reply_to : undefined;
    const safeName = String(from_name || "Pichis Planner").replace(/["<>\r\n]/g, "").slice(0, 80);

    // Eine Mail pro Empfänger, damit niemand die anderen Adressen sieht
    const failed: string[] = [];
    for (const r of recipients) {
      try {
        await transport.sendMail({
          from: { name: `${safeName} (Pichis Planner)`, address: fromAddr },
          to: r.name ? { name: r.name, address: r.email } : r.email,
          replyTo,
          subject: String(subject || "Einladung").replace(/[\r\n]/g, " ").slice(0, 200),
          text: String(text || "").slice(0, 10_000),
          icalEvent: { method: "REQUEST", filename: "einladung.ics", content: ics },
        });
      } catch (e) {
        console.error("Versand an", r.email, "fehlgeschlagen:", e);
        failed.push(r.email);
      }
    }
    if (failed.length === recipients.length) return json({ error: "Versand fehlgeschlagen – SMTP-Zugangsdaten prüfen." }, 502);
    return json({ ok: true, sent: recipients.length - failed.length, failed });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
