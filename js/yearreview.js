// =========================================================
// Pichis Planner – Jahresrückblick
// Zählt nur vorhandene Einträge zusammen (ohne KI, ohne Speicherung).
// Enthält Tagebuch und Gesundheit: zeigt immer nur die eigenen Daten.
// =========================================================

(() => {
  "use strict";

  const PP = window.PP;
  const { sb, state, $, escapeHtml, translateError, storageGet, storageSet } = PP;

  const MON = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
  const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
  const MOODS = { 1: ["😞", "#B5402B"], 2: ["🙁", "#E0703F"], 3: ["😐", "#B7791F"], 4: ["🙂", "#6B9E4A"], 5: ["😄", "#2F5D50"] };
  const yr = { active: false, year: 0, run: 0 };
  const me = () => state.session.user.id;
  const hid = () => state.household.id;
  const n0 = v => Math.round(v).toLocaleString("de-DE");
  const eur = v => v.toLocaleString("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
  const plural = (n, one, many) => `${n0(n)} ${n === 1 ? one : many}`;
  const https = u => (/^https:\/\//i.test(u || "") ? u : "");
  const monthOf = iso => (String(iso).length > 10 ? new Date(iso).getMonth() : +String(iso).slice(5, 7) - 1);
  // Im Januar interessiert noch das alte Jahr
  const defaultYear = () => { const d = new Date(); return d.getFullYear() - (d.getMonth() === 0 ? 1 : 0); };

  function top(list) {
    const m = new Map();
    for (const x of list) if (x) m.set(x, (m.get(x) || 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }
  const best = byMonth => { const max = Math.max(...byMonth); return max > 0 ? MONTHS[byMonth.indexOf(max)] : ""; };

  // Alle Zeilen holen (Supabase liefert höchstens 1000 auf einmal)
  async function rows(make, order = "id") {
    const out = [];
    for (;;) {
      const { data, error } = await make().order(order).range(out.length, out.length + 999);
      if (error) throw error;
      out.push(...data);
      if (data.length < 1000) return out;
    }
  }

  async function collect(y) {
    const d0 = `${y}-01-01`, d1 = `${y}-12-31`;
    const now = new Date(), today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const t0 = new Date(y, 0, 1).toISOString(), t1 = new Date(y + 1, 0, 1).toISOString();
    const until = d1 < today ? d1 : today;
    const missing = [];
    const q = async (label, make, order) => { try { return await rows(make, order); } catch (err) { console.warn("Rückblick", label, err.message || err); missing.push(label); return []; } };
    const [todos, journal, myday, sessions, sets, exercises, reads, trips, cars, fuel, costs, drinks, meals] = await Promise.all([
      q("Aufgaben", () => sb.from("todos").select("id, done_at, created_by, assigned_to").eq("household_id", hid()).eq("is_done", true).gte("done_at", t0).lt("done_at", t1)),
      q("Tagebuch", () => sb.from("journal_entries").select("*").eq("user_id", me()).gte("entry_date", d0).lte("entry_date", d1)),
      q("Mein Tag", () => sb.from("my_day").select("id, day").eq("user_id", me()).gte("day", d0).lte("day", d1)),
      q("Training", () => sb.from("fit_sessions").select("id, started_at, finished_at").eq("user_id", me()).gte("started_at", t0).lt("started_at", t1).not("finished_at", "is", null)),
      q("Trainingssätze", () => sb.from("fit_sets").select("id, session_id, exercise_id, reps, weight").eq("user_id", me()).gte("created_at", t0)),
      q("Übungen", () => sb.from("fit_exercises").select("id, name").eq("user_id", me())),
      q("Bücher", () => sb.from("book_reads").select("book_id, read_at, books(title, author)").eq("user_id", me()).gte("read_at", t0).lt("read_at", t1), "book_id"),
      q("Reisen", () => sb.from("trips").select("id, title, start_date, end_date, is_template").eq("household_id", hid()).gte("start_date", d0).lte("start_date", until)),
      q("Autos", () => sb.from("cars").select("id, name").eq("household_id", hid())),
      q("Tankungen", () => sb.from("car_fuelings").select("id, car_id, day, odometer, liters, total, price_l").eq("household_id", hid()).lte("day", d1)),
      q("Autokosten", () => sb.from("car_costs").select("id, car_id, day, amount").eq("household_id", hid()).gte("day", d0).lte("day", d1)),
      q("Getränke", () => sb.from("health_drinks").select("id, water_ml").eq("user_id", me()).gte("day", d0).lte("day", d1)),
      q("Essensplan", () => sb.from("meal_plan").select("id, title, day, recipes(name)").eq("household_id", hid()).gte("day", d0).lte("day", until))
    ]);
    const r = { year: y, missing };

    // Aufgaben: mir zugewiesen, oder selbst angelegt und niemandem zugewiesen
    const mine = todos.filter(t => t.assigned_to ? t.assigned_to === me() : t.created_by === me());
    const tm = Array(12).fill(0); mine.forEach(t => tm[monthOf(t.done_at)]++);
    r.todos = { n: mine.length, best: best(tm) };

    // Stimmung je Monat
    const mood = [...Array(12)].map(() => []);
    journal.forEach(e => { if (e.mood) mood[monthOf(e.entry_date)].push(e.mood); });
    r.mood = mood.map(l => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null));
    r.moodN = mood.flat().length;
    r.happy = mood.flat().filter(v => v >= 4).length;
    const written = new Set([...journal.map(e => e.entry_date), ...myday.map(e => e.day)]);
    r.written = written.size;
    r.entries = journal.length;

    // Filme, Serien, Bücher
    const media = journal.flatMap(e => (Array.isArray(e.media) ? e.media : []).filter(m => m && m.title));
    const uniq = list => { const m = new Map(); for (const x of list) { const k = x.title.toLowerCase().trim(), o = m.get(k); if (!o || (x.rating || 0) > (o.rating || 0)) m.set(k, x); } return [...m.values()].sort((a, b) => (b.rating || 0) - (a.rating || 0)); };
    r.films = uniq(media.filter(m => m.type !== "buch"));
    r.nFilm = r.films.filter(m => m.type !== "serie").length;
    r.nSeries = r.films.length - r.nFilm;
    r.books = uniq([...media.filter(m => m.type === "buch"), ...reads.filter(x => x.books && x.books.title).map(x => ({ type: "buch", title: x.books.title, author: x.books.author || "" }))]);

    // Training
    const ids = new Set(sessions.map(s => s.id)), own = sets.filter(s => ids.has(s.session_id));
    const sm = Array(12).fill(0); sessions.forEach(s => sm[monthOf(s.started_at)]++);
    const exName = new Map(exercises.map(e => [e.id, e.name])), fav = top(own.map(s => exName.get(s.exercise_id)))[0];
    r.fit = { n: sessions.length, best: best(sm), sets: own.length, kg: own.reduce((a, s) => a + (s.reps || 0) * (s.weight || 0), 0), fav: fav && fav[0],
      // vergessene, erst Stunden später beendete Trainings nicht mitzählen
      hours: sessions.reduce((a, s) => { const h = (new Date(s.finished_at) - new Date(s.started_at)) / 36e5; return a + (h > 0 && h < 6 ? h : 0); }, 0) };

    r.trips = trips.filter(t => !t.is_template).sort((a, b) => a.start_date.localeCompare(b.start_date));

    // Auto: Kilometer seit dem letzten Stand vor dem Jahr (sonst seit der ersten Tankung im Jahr)
    r.cars = cars.map(c => {
      const f = fuel.filter(x => x.car_id === c.id).sort((a, b) => a.day.localeCompare(b.day) || a.odometer - b.odometer);
      const inY = f.filter(x => x.day >= d0), before = f.filter(x => x.day < d0).pop();
      const start = before || inY[0], end = inY[inY.length - 1];
      return { name: c.name, km: start && end ? Math.max(0, end.odometer - start.odometer) : 0, liters: inY.reduce((a, x) => a + +x.liters, 0),
        fuel: inY.reduce((a, x) => a + (x.total != null ? +x.total : x.price_l != null ? x.price_l * x.liters : 0), 0),
        other: costs.filter(x => x.car_id === c.id).reduce((a, x) => a + +x.amount, 0), n: inY.length };
    }).filter(c => c.n || c.other);

    r.water = drinks.reduce((a, x) => a + (x.water_ml || 0), 0) / 1000;
    r.dishes = top(meals.map(m => ((m.recipes && m.recipes.name) || m.title || "").trim())).slice(0, 3);
    r.nMeals = meals.length;
    return r;
  }

  // ---------- Darstellung ----------
  const card = (icon, title, body) => `<section class="card yr-card"><h3>${icon} ${title}</h3>${body}</section>`;
  const facts = list => `<div class="yr-facts">${list.filter(Boolean).map(([v, l]) => `<div><strong>${v}</strong><span>${l}</span></div>`).join("")}</div>`;
  const stars = n => (n ? `<span class="jm-stars" aria-label="${n} von 5 Sternen">${"★".repeat(n)}${"☆".repeat(5 - n)}</span>` : "");
  const covers = list => `<div class="yr-covers">${list.slice(0, 12).map(m => `<div class="yr-cover"><span class="jm-cover">${m.type === "serie" ? "📺" : m.type === "buch" ? "📖" : "🎬"}${https(m.image) ? `<img src="${escapeHtml(m.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}</span>
      <span class="yr-cover-t">${escapeHtml(m.title)}</span>${stars(m.rating)}</div>`).join("")}</div>${list.length > 12 ? `<p class="muted small">und ${n0(list.length - 12)} weitere</p>` : ""}`;

  function html(r) {
    const out = [];
    if (r.moodN) {
      const withMood = r.mood.map((v, i) => [v, i]).filter(([v]) => v !== null), b = withMood.slice().sort((x, y) => y[0] - x[0])[0];
      out.push(card("📔", "Deine Stimmung", `<div class="yr-mood" role="img" aria-label="Durchschnittliche Stimmung je Monat">${r.mood.map((v, i) => { const m = v === null ? null : MOODS[Math.round(v)];
        return `<div title="${MONTHS[i]}${m ? "" : ": kein Eintrag"}"><span class="yr-mood-e">${m ? m[0] : ""}</span><span class="yr-mood-col"><span style="height:${m ? v * 20 : 0}%;background:${m ? m[1] : "none"}"></span></span><span class="yr-mood-m">${MON[i][0]}</span></div>`; }).join("")}</div>
        <p>${r.happy ? `Bei ${n0(r.happy)} von ${plural(r.moodN, "Eintrag", "Einträgen")} ging es dir gut oder super.` : ""}${withMood.length > 1 ? ` Am besten ging es dir im <strong>${MONTHS[b[1]]}</strong>.` : ""}</p>`));
    }
    if (r.films.length) out.push(card("🎬", "Filme &amp; Serien", covers(r.films)));
    if (r.books.length) out.push(card("📚", "Bücher", covers(r.books)));
    if (r.fit.n) out.push(card("🏋️", "Training", facts([[n0(r.fit.n), r.fit.n === 1 ? "Training" : "Trainings"], r.fit.hours >= 1 && [n0(r.fit.hours), Math.round(r.fit.hours) === 1 ? "Stunde" : "Stunden"], r.fit.kg >= 1 && [r.fit.kg >= 10000 ? n0(r.fit.kg / 1000) + " t" : n0(r.fit.kg) + " kg", "bewegt"]]) +
      `<p>${[r.fit.fav && `Lieblingsübung: <strong>${escapeHtml(r.fit.fav)}</strong>.`, r.fit.n > 3 && r.fit.best && `Fleißigster Monat: <strong>${r.fit.best}</strong>.`].filter(Boolean).join(" ")}</p>`));
    if (r.trips.length) out.push(card("🧳", "Unterwegs", `<ul class="yr-list">${r.trips.map(t => { const f = x => new Date(x + "T12:00:00").toLocaleDateString("de-DE", { day: "numeric", month: "short" });
      return `<li><strong>${escapeHtml(t.title)}</strong><span class="muted small">${f(t.start_date)}${t.end_date && t.end_date !== t.start_date ? " – " + f(t.end_date) : ""}</span></li>`; }).join("")}</ul>`));
    for (const c of r.cars) out.push(card("🚗", escapeHtml(c.name), facts([c.km && [n0(c.km), "Kilometer"], c.fuel && [eur(c.fuel), "getankt"], c.liters && [n0(c.liters) + " l", "Kraftstoff"], c.other && [eur(c.other), "weitere Kosten"]])));
    if (r.dishes.length && r.dishes[0][1] > 1) out.push(card("🍽️", "Auf dem Tisch", `<ol class="yr-list">${r.dishes.filter(x => x[1] > 1).map(([t, n]) => `<li><strong>${escapeHtml(t)}</strong><span class="muted small">${n}×</span></li>`).join("")}</ol><p class="muted small">Eure häufigsten Gerichte aus ${plural(r.nMeals, "Eintrag", "Einträgen")} im Essensplan</p>`));

    const hero = [r.todos.n && [n0(r.todos.n), r.todos.n === 1 ? "Aufgabe erledigt" : "Aufgaben erledigt"], r.written && [n0(r.written), r.written === 1 ? "Tag festgehalten" : "Tage festgehalten"],
      r.nFilm && [n0(r.nFilm), r.nFilm === 1 ? "Film" : "Filme"], r.nSeries && [n0(r.nSeries), r.nSeries === 1 ? "Serie" : "Serien"], r.books.length && [n0(r.books.length), r.books.length === 1 ? "Buch" : "Bücher"],
      r.fit.n && [n0(r.fit.n), r.fit.n === 1 ? "Training" : "Trainings"], r.trips.length && [n0(r.trips.length), r.trips.length === 1 ? "Reise" : "Reisen"], r.water >= 1 && [n0(r.water) + " l", "getrunken"]].filter(Boolean);
    if (!hero.length && !out.length) return `<div class="empty"><div class="empty-icon">🎆</div><p><strong>Für ${r.year} gibt es noch nichts zu erzählen.</strong></p></div>`;
    return `<section class="yr-hero"><span class="yr-hero-l">Dein Jahr</span><span class="yr-hero-y">${r.year}</span>${hero.length ? facts(hero) : ""}
        ${r.todos.n > 9 && r.todos.best ? `<p>Die meisten Aufgaben hast du im ${r.todos.best} geschafft.</p>` : ""}</section>${out.join("")}
      <p class="muted small yr-foot">🔒 Nur für dich sichtbar. Gezählt wird, was in der App eingetragen ist.${r.missing.length ? ` Nicht geladen: ${escapeHtml(r.missing.join(", "))}.` : ""}</p>`;
  }

  async function show() {
    const run = ++yr.run, y = yr.year, box = $("#yr-body");
    $("#yr-year").textContent = y;
    $("#btn-yr-next").disabled = y >= new Date().getFullYear();
    $("#btn-yr-prev").disabled = y <= new Date().getFullYear() - 10;
    box.innerHTML = `<p class="muted cal-empty">Dein Jahr wird zusammengestellt …</p>`;
    try {
      const r = await collect(y);
      if (run === yr.run && yr.active) box.innerHTML = html(r);
    } catch (err) {
      console.error(err);
      if (run === yr.run) box.innerHTML = `<p class="muted cal-empty">${escapeHtml(translateError(err))}</p>`;
    }
  }
  $("#btn-yr-prev").addEventListener("click", () => { yr.year--; show(); });
  $("#btn-yr-next").addEventListener("click", () => { yr.year++; show(); });

  // ---------- Hinweis auf der Startseite: 15. Dezember bis 31. Januar ----------
  function banner() {
    const d = new Date(), season = (d.getMonth() === 11 && d.getDate() >= 15) || d.getMonth() === 0, y = defaultYear();
    $("#yr-banner").hidden = !season || storageGet("pp_yr_dismissed") === String(y);
    $("#yr-banner-text").textContent = `Dein Jahr ${y}`;
  }
  $("#btn-yr-dismiss").addEventListener("click", () => { storageSet("pp_yr_dismissed", String(defaultYear())); banner(); });

  PP.modules.yearreview = {
    enter() { yr.active = true; yr.year = defaultYear(); show(); },
    leave() { yr.active = false; yr.run++; },
    refreshTile: banner,
    reset() { yr.active = false; yr.run++; $("#yr-body").innerHTML = ""; }
  };
})();
