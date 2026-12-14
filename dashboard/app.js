// Dashboard for status.json (written by build-status.sh). No build step, no framework.
const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("es-ES");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const icon = (name) => `<i data-lucide="${name}"></i>`;

const KINDS = {
  ok:       { label: "Migrado",     icon: "circle-check",  c: "var(--ok)" },
  warn:     { label: "Atención",    icon: "triangle-alert", c: "var(--warn)" },
  run:      { label: "En curso",    icon: "loader",        c: "var(--run)" },
  progress: { label: "A medias",    icon: "hourglass",     c: "var(--run)" },
  pending:  { label: "Pendiente",   icon: "circle-dashed", c: "var(--idle)" },
};

// Mirrors list-years.sh, plus the Immich comparison when sync data exists.
function yearStatus(y, curYear) {
  const failed = y.days.failed.length;
  const processed = y.days.done + y.days.empty + failed;
  const syncMissing = y.sync ? y.sync.missing.length : 0;
  if (y.year < 1975) return { kind: "warn", info: "fecha sospechosa" };
  if (y.year > curYear) return { kind: "warn", info: "fecha futura" };
  if (y.running) return { kind: "run", info: processed < y.days.expected ? `${y.days.expected - processed} días por procesar` : "repasando días ya hechos" };
  if (!y.started) return { kind: "pending", info: "sin empezar" };
  if (failed) return { kind: "warn", info: `${failed} día(s) fallidos` };
  if (y.missing.length) return { kind: "warn", info: `${y.missing.length} sin descargar de iCloud` };
  if (processed < y.days.expected) return { kind: "progress", info: `${y.days.expected - processed} días por procesar` };
  if (syncMissing) return { kind: "warn", info: `${syncMissing} faltan en Immich` };
  return { kind: "ok", info: "completo" };
}

// photos known to be on Immich: verified by sync-check if available, else whole finished years
const migratedPhotos = (y, st) =>
  y.sync ? Math.min(y.sync.matched, y.photos) : st.kind === "ok" ? y.photos : 0;

{ // self-check
  const base = { year: 2020, photos: 10, started: true, running: false, missing: [], sync: null,
                 days: { expected: 366, done: 100, empty: 266, failed: [] } };
  console.assert(yearStatus(base, 2026).kind === "ok");
  console.assert(yearStatus({ ...base, days: { ...base.days, failed: ["2020-01-01"] } }, 2026).kind === "warn");
  console.assert(yearStatus({ ...base, days: { ...base.days, empty: 200 } }, 2026).kind === "progress");
  console.assert(yearStatus({ ...base, started: false }, 2026).kind === "pending");
  console.assert(yearStatus({ ...base, year: 1970 }, 2026).kind === "warn");
  console.assert(migratedPhotos({ ...base, sync: { matched: 7, missing: [] } }, { kind: "warn" }) === 7);
}

function countUp(el, to) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return (el.textContent = nf.format(to));
  const t0 = performance.now();
  const tick = (t) => {
    const p = Math.min(1, (t - t0) / 900);
    el.textContent = nf.format(Math.round(to * (1 - (1 - p) ** 3)));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const ago = (iso) => {
  if (!iso) return "nunca";
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "ahora mismo";
  if (m < 60) return `hace ${m} min`;
  if (m < 1440) return `hace ${Math.round(m / 60)} h`;
  return `hace ${Math.round(m / 1440)} días`;
};

const cmd = (text) =>
  `<div class="cmd"><code>${esc(text)}</code><button class="copy" type="button" aria-label="Copiar comando" data-copy="${esc(text)}">${icon("copy")}</button></div>`;

let state = { data: null, filter: "all", sets: [], view: null, dates: {} };

// photo objects for the viewer: { thumb, title, sub, href }
const photoMissing = (m, why) => ({ thumb: m.thumb, title: m.filename, sub: `${m.date} · ${why}` });
const photoExtra = (a, web) => ({ thumb: a.thumb, title: a.filename, sub: `${a.date} · en Immich, no en Photos`,
  href: web && `${web}/photos/${a.id}` });

function render() {
  const d = state.data;
  const years = d.years.map((y) => ({ ...y, st: yearStatus(y, d.current_year) }));
  const total = years.reduce((s, y) => s + y.photos, 0);
  const migrated = years.reduce((s, y) => s + migratedPhotos(y, y.st), 0);
  const pct = total ? Math.floor((migrated / total) * 1000) / 10 : 0;
  const byKind = (k) => years.filter((y) => y.st.kind === k);
  const extra = years.reduce((s, y) => s + (y.sync ? y.sync.extra.length : 0), 0);

  $("meta").innerHTML =
    `Generado ${ago(d.generated_at)} · Immich comprobado ${d.sync_generated_at ? ago(d.sync_generated_at) : "nunca"}` +
    ` · <code>${esc(d.library)}</code>`;

  // hero
  $("ring").style.setProperty("--pct", pct);
  $("ring").setAttribute("aria-label", `Progreso global: ${pct}%`);
  $("ring-pct").textContent = `${nf.format(pct)}%`;

  // issues (built first so the KPI can count them)
  const issues = [];
  const steps = [];
  for (const y of years) {
    if (y.st.info.startsWith("fecha")) {
      issues.push({ c: "var(--warn)", icon: "calendar-x", title: `${y.year}: ${nf.format(y.photos)} fotos con ${y.st.info}`,
        note: d.date_fixes?.length ? "Corrígelas en «Fechas por corregir»." : undefined, cmds: ["./migrate.sh review"] });
    }
    if (y.days.failed.length) {
      issues.push({ c: "var(--bad)", icon: "circle-x", title: `${y.year}: ${y.days.failed.length} día(s) fallidos`,
        items: y.days.failed, cmds: [`nohup ./migrate-year.sh ${y.year} > year-${y.year}.log 2>&1 &`] });
    }
    if (y.missing.length) {
      issues.push({ c: "var(--bad)", icon: "cloud-off", title: `${y.year}: ${y.missing.length} fotos que no se pudieron bajar de iCloud`,
        items: y.missing.map((m) => `${m.date}  ${m.filename}`), cmds: [`./migrate.sh retry-missing --year ${y.year}`],
        photos: y.missing.map((m) => photoMissing(m, "no se pudo bajar de iCloud")) });
    }
    if (y.sync?.missing.length) {
      const dates = [...new Set(y.sync.missing.map((m) => m.date))];
      const cloud = y.sync.missing.some((m) => m.cloud_only);
      issues.push({ c: "var(--bad)", icon: "image-off", title: `${y.year}: ${y.sync.missing.length} fotos de Photos no están en Immich`,
        items: y.sync.missing.map((m) => `${m.date}  ${m.filename}${m.cloud_only ? "  (solo iCloud)" : ""}`),
        photos: y.sync.missing.map((m) => photoMissing(m, m.cloud_only ? "falta en Immich (solo en iCloud)" : "falta en Immich")),
        cmds: [
          ...(cloud ? [`./migrate.sh retry-missing --year ${y.year}`] : []),
          ...dates.slice(0, 3).map((dt) => `./migrate.sh export --date ${dt} && ./migrate.sh upload --path $EXPORT_ROOT/${dt} --live`),
        ] });
    }
    if (y.sync?.extra.length) {
      issues.push({ c: "var(--warn)", icon: "copy-plus", title: `${y.year}: ${y.sync.extra.length} fotos en Immich que no están en Photos`,
        items: y.sync.extra.map((a) => `${a.date}  ${a.filename}`), photos: y.sync.extra.map((a) => photoExtra(a, d.immich_web)), note: "Copias de seguridad del móvil o duplicados: revísalas en Immich." });
    }
  }
  if (d.nodate) issues.push({ c: "var(--warn)", icon: "calendar-off", title: `${d.nodate} fotos sin fecha utilizable`, cmds: ["./migrate.sh review"] });
  if (!d.sync_generated_at) {
    issues.push({ c: "var(--idle)", icon: "server-off", title: "Aún no se ha comparado con Immich",
      note: "Sin esto solo se sabe qué días se exportaron, no qué hay realmente en Immich.", cmds: ["dashboard/build-status.sh --sync"] });
  }

  // KPIs
  const kpis = [
    { label: "Fotos en la biblioteca", icon: "library", c: "var(--run)", value: total, sub: `${years.length} años` },
    { label: "Migradas", icon: "cloud-upload", c: "var(--ok)", value: migrated, sub: d.sync_generated_at ? "verificado en Immich" : "años completos (sin verificar)" },
    { label: "Por migrar", icon: "hourglass", c: "var(--idle)", value: total - migrated, sub: `${byKind("pending").length + byKind("progress").length + byKind("run").length} años pendientes` },
    { label: "Años completos", icon: "circle-check", c: "var(--ok)", value: byKind("ok").length, sub: `de ${years.length}` },
    { label: "Problemas", icon: "triangle-alert", c: issues.some((i) => i.c === "var(--bad)") ? "var(--bad)" : "var(--warn)", value: issues.length, sub: `${byKind("warn").length} años con atención` },
    { label: "Extra en Immich", icon: "copy-plus", c: "var(--warn)", value: extra, sub: d.sync_generated_at ? "no están en Photos" : "requiere --sync" },
  ];
  $("kpis").innerHTML = kpis.map((k, i) =>
    `<div class="kpi" style="--c:${k.c};--i:${i}"><div class="label">${icon(k.icon)} ${k.label}</div>
     <div class="value" data-count="${k.value}">0</div><div class="sub">${esc(k.sub)}</div></div>`).join("");
  $("kpis").querySelectorAll("[data-count]").forEach((el) => countUp(el, +el.dataset.count));

  // filters
  const filters = [["all", "Todos", years.length], ...Object.entries(KINDS).map(([k, v]) => [k, v.label, byKind(k).length])]
    .filter(([k, , n]) => k === "all" || n);
  $("filters").innerHTML = filters.map(([k, label, n]) =>
    `<button class="btn" type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${label} · ${n}</button>`).join("");

  // year cards, newest first (migrate-year.sh goes backward too)
  const shown = years.filter((y) => state.filter === "all" || y.st.kind === state.filter).reverse();
  $("years").innerHTML = shown.map((y, i) => {
    const k = KINDS[y.st.kind];
    const processed = y.days.done + y.days.empty + y.days.failed.length;
    const dayPct = y.days.expected ? Math.min(100, (processed / y.days.expected) * 100) : 0;
    const chips = [
      y.days.done && `<span class="chip ok">${icon("calendar-check")} ${y.days.done} días con fotos</span>`,
      y.days.failed.length && `<span class="chip bad">${icon("circle-x")} ${y.days.failed.length} fallidos</span>`,
      y.missing.length && `<span class="chip bad">${icon("cloud-off")} ${y.missing.length} sin bajar</span>`,
      y.sync && y.started && `<span class="chip ${y.sync.missing.length ? "bad" : "ok"}">${icon("server")} ${nf.format(y.sync.matched)}/${nf.format(y.sync.photos)} en Immich</span>`,
      y.sync?.extra.length && `<span class="chip warn">${icon("copy-plus")} ${y.sync.extra.length} extra</span>`,
    ].filter(Boolean).join("");
    return `<article class="year ${y.st.kind === "run" ? "running" : ""}" style="--c:${k.c};--i:${i}">
      <div class="year-head"><strong>${y.year}</strong>
        <span class="badge ${y.st.kind === "run" ? "live" : ""}">${icon(k.icon)} ${k.label}</span></div>
      <div class="photos">${nf.format(y.photos)} fotos · ${esc(y.st.info)}</div>
      <div class="bar" role="progressbar" aria-label="Días procesados ${y.year}" aria-valuenow="${Math.round(dayPct)}" aria-valuemin="0" aria-valuemax="100"><span data-w="${dayPct}"></span></div>
      <div class="bar-label"><span>${processed}/${y.days.expected} días</span><span>${y.last_activity ? ago(y.last_activity) : ""}</span></div>
      ${chips ? `<div class="chips">${chips}</div>` : ""}
    </article>`;
  }).join("");
  requestAnimationFrame(() => requestAnimationFrame(() =>
    $("years").querySelectorAll("[data-w]").forEach((el) => (el.style.width = `${el.dataset.w}%`))));

  state.sets = issues.map((it) => ({ title: it.title, photos: it.photos || [] }));
  $("issues").innerHTML = issues.length
    ? issues.map((it, i) => `<li style="--c:${it.c};--i:${i}"><details>
        <summary>${icon(it.icon)} <span>${esc(it.title)}</span> <span class="chev">${icon("chevron-right")}</span></summary>
        ${it.photos?.length ? `<button class="btn view-btn" type="button" data-view="${i}">${icon("gallery-horizontal")} Ver fotos (${it.photos.length})</button>` : ""}
        ${it.note ? `<p class="detail">${esc(it.note)}</p>` : ""}
        ${it.items ? `<div class="detail">${it.items.map((x) => `<div>${esc(x)}</div>`).join("")}</div>` : ""}
        ${(it.cmds || []).map(cmd).join("")}
      </details></li>`).join("")
    : `<li class="empty">${icon("party-popper")} Sin problemas detectados</li>`;

  // next steps
  for (const y of byKind("run")) steps.push({ t: `Migración de ${y.year} en curso: sigue el progreso`, c: `tail -f ${d.export_root}/year-${y.year}/progress.log` });
  for (const y of byKind("progress")) steps.push({ t: `Termina ${y.year} (se reanuda donde se quedó)`, c: `nohup ./migrate-year.sh ${y.year} > year-${y.year}.log 2>&1 &` });
  if (issues.some((i) => i.cmds && i.c !== "var(--idle)")) steps.push({ t: "Resuelve los problemas de la lista (cada uno trae su comando)" });
  const next = byKind("pending").at(-1);
  if (next && !byKind("run").length) steps.push({ t: `Siguiente año: ${next.year} (${nf.format(next.photos)} fotos)`, c: `nohup ./migrate-year.sh ${next.year} > year-${next.year}.log 2>&1 &` });
  steps.push({ t: "Actualiza este dashboard (con --sync compara contra Immich)", c: "dashboard/build-status.sh --sync" });
  if (byKind("ok").length === years.length) steps.unshift({ t: "¡Todo migrado! Último paso: los álbumes", c: "./migrate.sh upload --path <export-de-albumes> --albums --live" });
  $("steps").innerHTML = steps.map((s, i) => `<li style="--i:${i}"><span>${esc(s.t)}</span>${s.c ? cmd(s.c) : ""}</li>`).join("");

  renderFixes();
  window.lucide?.createIcons();
}

// ---- placeholder-date photos: pick a real date, saved by serve.py into dates.json
// Dates stay wall-clock strings ("YYYY-MM-DDTHH:MM"), as <input type=datetime-local> gives them.
const wall = (s) => String(s ?? "").slice(0, 16).replace("T", " ");
const fixPhotos = () => (state.data.date_fixes || []).map((f) =>
  ({ thumb: f.thumb, title: f.filename, sub: state.dates[f.uuid] ? `nueva fecha: ${wall(state.dates[f.uuid])}` : "sin fecha real" }));

function renderFixes() {
  const fixes = state.data.date_fixes || [];
  $("dates-section").hidden = !fixes.length;
  if (!fixes.length) return;
  const set = Object.keys(state.dates).filter((u) => fixes.some((f) => f.uuid === u)).length;
  $("dates-count").textContent = `${set} de ${fixes.length} con fecha nueva`;
  const max = `${state.data.current_year}-12-31T23:59`;
  $("fixes").innerHTML = fixes.map((f, i) => {
    const id = `date-${f.uuid}`;
    const val = (state.dates[f.uuid] || "").slice(0, 16);
    return `<form class="fix ${val ? "has-date" : ""}" data-uuid="${esc(f.uuid)}" style="--i:${i}">
      <button class="fix-thumb" type="button" data-fix-view="${i}" aria-label="Ver ${esc(f.filename)} en grande">${f.thumb
        ? `<img src="${esc(f.thumb)}" alt="" loading="lazy">` : icon("image-off")}</button>
      <div class="fix-body">
        <strong>${esc(f.filename)}</strong>
        <span class="meta">Ahora: ${esc(wall(f.date))}</span>
        <label for="${id}">Fecha real</label>
        <input type="datetime-local" id="${id}" name="date" value="${esc(val)}" min="1900-01-01T00:00" max="${max}" required>
        ${f.collage ? collageBlock(f, i) : ""}
        ${f.hints.length ? `<div class="hints" role="group" aria-label="Pistas de fecha">${f.hints.map((h) =>
          `<button class="chip" type="button" data-hint="${esc(h.date)}">${esc(h.filename)} · ${esc(wall(h.date))}</button>`).join("")}</div>` : ""}
        <div class="fix-actions">
          <button class="btn" type="submit">${icon("save")} Guardar fecha</button>
          ${val ? `<button class="btn" type="button" data-clear>${icon("undo-2")} Quitar</button>` : ""}
        </div>
        <p class="fix-status" role="status"></p>
      </div>
    </form>`;
  }).join("");
  $("dates-cmd").innerHTML = set ? cmd("./fix-dates.sh") + cmd("./fix-dates.sh --live") : "";
}

// photos recognised inside a collage: confirmed (>= 30 matching points) and possible (15-29)
const collageSources = (f) => [
  ...f.collage.matches.map((m) => ({ ...m, sure: true })),
  ...(f.collage.maybe || []).map((m) => ({ ...m, sure: false })),
];
const days = (list) => [...new Set(list.map((m) => m.date.slice(0, 10)))].sort();

function collageBlock(f, i) {
  const c = f.collage;
  const maybeDays = days((c.maybe || []).filter((m) => !c.date || m.date.slice(0, 10) !== c.date.slice(0, 10)));
  return `<div class="collage" role="group" aria-label="Fotos reconocidas en el collage">
    ${c.date ? `<button class="chip ok" type="button" data-hint="${esc(c.date)}">${icon("puzzle")} Fecha probable: ${esc(wall(c.date))}
      · ${c.matches.length}/${c.pieces} piezas</button>` : `<span class="meta">${icon("puzzle")} Ninguna pieza confirmada</span>`}
    ${maybeDays.length ? `<div class="hints"><span class="meta">${c.date ? "Otras fechas posibles:" : "Fechas posibles:"}</span>${maybeDays.map((d) =>
      `<button class="chip warn" type="button" data-hint="${esc(d)}T12:00">${esc(d)}</button>`).join("")}</div>` : ""}
    <ul class="sources">${collageSources(f).map((m, j) => `<li class="${m.sure ? "sure" : "maybe"}">
      <button class="src-thumb" type="button" data-src-view="${i}:${j}" aria-label="Ver ${esc(m.filename)} junto al collage">${m.thumb
        ? `<img src="${esc(m.thumb)}" alt="" loading="lazy">` : icon("image-off")}</button>
      <button class="src-date" type="button" data-hint="${esc(m.date)}" title="Usar esta fecha · ${esc(m.filename)} · ${m.inliers} puntos${m.sure ? "" : " (posible)"}">${esc(m.date.slice(0, 10))}<br>${esc(m.date.slice(11, 16))}</button>
    </li>`).join("")}</ul>
  </div>`;
}

// viewer: the collage first, then the photos found in it, to compare by eye
function openSources(i, j) {
  const f = state.data.date_fixes[i];
  const photos = [{ thumb: f.thumb, title: f.filename, sub: "el collage" },
    ...collageSources(f).map((m) => ({ thumb: m.thumb, title: m.filename,
      sub: `${wall(m.date)} · ${m.inliers} puntos · ${m.sure ? "pieza reconocida" : "posible"}` }))];
  openViewer({ title: `${f.filename}: fotos del collage`, photos });
  showPhoto(j + 1);
}

async function saveDate(form, date) {
  const status = form.querySelector(".fix-status");
  const btn = form.querySelector("[type=submit]");
  btn.disabled = true;
  try {
    const res = await fetch("api/dates", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uuid: form.dataset.uuid, date }) });
    if (res.status === 405 || res.status === 501) throw new Error("abre el dashboard con: python3 dashboard/serve.py");
    const out = await res.json();
    if (!out.ok) throw new Error(out.message);
    if (out.date) state.dates[form.dataset.uuid] = out.date; else delete state.dates[form.dataset.uuid];
    renderFixes();
    window.lucide?.createIcons();
    const again = $("fixes").querySelector(`[data-uuid="${form.dataset.uuid}"]`);
    again.querySelector(".fix-status").textContent = out.date ? `Guardada: ${wall(out.date)}` : "Fecha quitada";
    again.querySelector("input").focus();
  } catch (e) {
    status.textContent = `No se pudo guardar: ${e.message}`;
    btn.disabled = false;
  }
}

document.addEventListener("submit", (e) => {
  const form = e.target.closest("form.fix");
  if (!form) return;
  e.preventDefault();
  saveDate(form, form.elements.date.value);
});

async function load() {
  $("reload").classList.remove("spin"); void $("reload").offsetWidth; $("reload").classList.add("spin");
  try {
    const res = await fetch(`status.json?t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    // dates.json only exists once a date was saved (served by serve.py from the same folder)
    const dr = await fetch(`dates.json?t=${Date.now()}`);
    state.dates = dr.ok ? await dr.json() : {};
    $("error").hidden = true;
    render();
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = `No se pudo leer status.json (${e.message}). Genera el fichero con dashboard/build-status.sh ` +
      `y sirve la carpeta: python3 -m http.server -d dashboard 8000`;
    $("meta").textContent = "Sin datos";
  }
}

// ---- photo viewer: big image + filmstrip, ←/→ to move, Esc closes (native <dialog>)
function openViewer(set) {
  state.view = { set, i: 0 };
  $("viewer-title").textContent = set.title;
  $("strip").innerHTML = set.photos.map((p, i) =>
    `<button type="button" data-goto="${i}" aria-label="${esc(p.title)}">${p.thumb
      ? `<img src="${esc(p.thumb)}" alt="" loading="lazy">` : icon("image-off")}</button>`).join("");
  showPhoto(0);
  $("viewer").showModal();
  window.lucide?.createIcons();
}

function showPhoto(i) {
  const { set } = state.view;
  i = (i + set.photos.length) % set.photos.length;
  state.view.i = i;
  const p = set.photos[i];
  $("stage").innerHTML = p.thumb
    ? `<img src="${esc(p.thumb)}" alt="${esc(p.title)}">`
    : `<div class="no-thumb">${icon("image-off")}<span>Sin miniatura</span></div>`;
  $("caption").innerHTML = `<strong>${esc(p.title)}</strong><span>${esc(p.sub)}</span>
    <span class="count">${i + 1} / ${set.photos.length}</span>
    ${p.href ? `<a class="btn" href="${esc(p.href)}" target="_blank" rel="noopener">${icon("external-link")} Abrir en Immich</a>` : ""}`;
  $("strip").querySelectorAll("button").forEach((b, j) => b.toggleAttribute("aria-current", j === i));
  $("strip").children[i]?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
  window.lucide?.createIcons();
}

$("viewer").addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") showPhoto(state.view.i + 1);
  if (e.key === "ArrowLeft") showPhoto(state.view.i - 1);
});
$("viewer").addEventListener("click", (e) => {
  if (e.target === $("viewer")) $("viewer").close(); // click on backdrop
  const g = e.target.closest("[data-goto]");
  if (g) showPhoto(+g.dataset.goto);
  if (e.target.closest("#prev")) showPhoto(state.view.i - 1);
  if (e.target.closest("#next")) showPhoto(state.view.i + 1);
});

document.addEventListener("click", (e) => {
  const h = e.target.closest("[data-hint]");
  if (h) { const input = h.closest("form").elements.date; input.value = h.dataset.hint.slice(0, 16); input.focus(); }
  const fv = e.target.closest("[data-fix-view]");
  if (fv) { openViewer({ title: "Fechas por corregir", photos: fixPhotos() }); showPhoto(+fv.dataset.fixView); }
  const sv = e.target.closest("[data-src-view]");
  if (sv) { const [i, j] = sv.dataset.srcView.split(":").map(Number); openSources(i, j); }
  const cl = e.target.closest("[data-clear]");
  if (cl) saveDate(cl.closest("form"), null);
  const v = e.target.closest("[data-view]");
  if (v) openViewer(state.sets[+v.dataset.view]);
  const f = e.target.closest("[data-filter]");
  if (f) { state.filter = f.dataset.filter; render(); }
  const c = e.target.closest("[data-copy]");
  if (c) navigator.clipboard.writeText(c.dataset.copy).then(() => {
    c.classList.add("done"); setTimeout(() => c.classList.remove("done"), 1200);
  });
});
$("reload").addEventListener("click", load);
load();
