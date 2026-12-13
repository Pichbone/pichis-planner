// =========================================================
// Pichis Planner – Siri-Kurzbefehle
// Persönliche Schlüssel für die Supabase-Funktion „shortcut“.
// Gespeichert wird nur der SHA-256-Hash; der Schlüssel selbst wird
// genau einmal angezeigt.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, toast, escapeHtml, translateError } = PP;
  const ENDPOINT = `${window.PP_CONFIG.SUPABASE_URL}/functions/v1/shortcut`;

  async function sha256(s) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  function newKey() {
    const b = crypto.getRandomValues(new Uint8Array(24));
    return "pp_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  const sqlHint = err => /shortcut_tokens|does not exist|schema cache/.test((err && err.message) || "")
    ? "Bitte zuerst das SQL für shortcut_tokens in Supabase ausführen." : translateError(err);
  const fmt = iso => new Date(iso).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" });

  async function load() {
    const box = $("#sc-list");
    if (!box || !state.session) return;
    const { data, error } = await sb.from("shortcut_tokens").select("id, label, created_at, last_used_at").order("created_at");
    if (error) { box.innerHTML = `<li class="muted small">${escapeHtml(sqlHint(error))}</li>`; return; }
    box.innerHTML = data.map(t => `<li class="sc-item"><span><strong>🔑 ${escapeHtml(t.label || "Schlüssel")}</strong>
      <span class="muted small">erstellt ${fmt(t.created_at)}${t.last_used_at ? ` · zuletzt benutzt ${fmt(t.last_used_at)}` : " · noch nicht benutzt"}</span></span>
      <button type="button" class="link danger-link small" data-sc-del="${t.id}">Löschen</button></li>`).join("");
  }

  function showKey(key) {
    $("#sc-new").innerHTML = `<div class="sc-key card">
      <p class="small"><strong>Dein Schlüssel</strong> – nur jetzt sichtbar. Kopiere ihn in deine Kurzbefehle:</p>
      <code class="sc-code">${escapeHtml(key)}</code>
      <div class="btn-row"><button type="button" class="btn btn-small" data-sc-copy="${escapeHtml(key)}">📋 Schlüssel kopieren</button>
      <button type="button" class="btn btn-small" data-sc-copy="${escapeHtml(ENDPOINT)}">📋 Adresse kopieren</button></div>
      <p class="muted small">Wer den Schlüssel hat, kann in deinem Namen Einträge anlegen. Gib ihn nicht weiter – bei Verlust einfach löschen und neu erstellen.</p>
    </div>`;
  }

  $("#sc-settings").addEventListener("click", async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "btn-sc-create") {
      const label = (prompt("Name für den Schlüssel, z. B. „iPhone“:", "iPhone") || "").trim().slice(0, 40);
      if (!label) return;
      b.disabled = true;
      try {
        const key = newKey();
        const { error } = await sb.from("shortcut_tokens").insert({ household_id: state.household.id, token_hash: await sha256(key), label });
        if (error) throw error;
        showKey(key);
        load();
      } catch (err) {
        toast(sqlHint(err), true);
      } finally { b.disabled = false; }
      return;
    }
    if (b.dataset.scCopy) {
      try { await navigator.clipboard.writeText(b.dataset.scCopy); toast("Kopiert."); }
      catch { toast("Kopieren ging nicht – bitte markieren und kopieren.", true); }
      return;
    }
    if (b.dataset.scDel) {
      if (!confirm("Diesen Schlüssel löschen? Kurzbefehle, die ihn nutzen, funktionieren dann nicht mehr.")) return;
      const { error } = await sb.from("shortcut_tokens").delete().eq("id", b.dataset.scDel);
      if (error) { toast(sqlHint(error), true); return; }
      $("#sc-new").innerHTML = "";
      load();
    }
  });

  document.querySelectorAll(".sc-endpoint").forEach(el => { el.textContent = ENDPOINT; });
  $("#btn-open-settings").addEventListener("click", () => { $("#sc-new").innerHTML = ""; load(); });
})();
