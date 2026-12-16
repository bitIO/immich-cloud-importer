// Dashboard for status.json (written by ../takeout.py scan). No build step, no framework.
const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("es-ES");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const icon = (name) => `<i data-lucide="${name}"></i>`;
const gb = (bytes) => `${nf.format(Math.round(bytes / 1e8) / 10)} GB`;
const mb = (bytes) => (bytes >= 1e9 ? gb(bytes) : `${nf.format(Math.round(bytes / 1e5) / 10)} MB`);
const sum = (list) => list.reduce((s, f) => s + f.size, 0);

const KINDS = {
  todo:     { label: "Por subir",           icon: "cloud-upload", c: "var(--run)" },
  ok:       { label: "En Immich",           icon: "circle-check", c: "var(--ok)" },
  probable: { label: "Probable en Immich",  icon: "circle-help",  c: "var(--warn)" },
  trashed:  { label: "En papelera Immich",  icon: "trash-2",      c: "var(--bad)" },
  unknown:  { label: "Immich sin comprobar", icon: "cloud-off",   c: "var(--idle)" },
};
// extra filters: item flags, not statuses
const FLAGS = {
  copies:  { label: "Con copias en el Takeout", test: (f) => f.copies > 0 },
  nometa:  { label: "Sin JSON de Google",        test: (f) => !("fav" in f) },
  nodate:  { label: "Sin fecha",                 test: (f) => !f.taken },
  arch:    { label: "Archivadas en Google",      test: (f) => f.arch },
  gtrash:  { label: "Papelera de Google",        test: (f) => f.trash },
  fav:     { label: "Favoritas",                 test: (f) => f.fav },
  other:   { label: "No es foto ni vídeo",       test: (f) => f.kind === "other" },
  discard: { label: "Descartadas (No subir)",    test: (f) => state.decisions[f.id] === "discard" },
};
// "Por subir" lists what is left to resolve: a file marked «No subir» moves to "Descartadas"
const inStatus = (f, k) => f.st === k && !((k === "todo" || k === "unknown") && state.decisions[f.id] === "discard");

function fileStatus(f) {
  if (f.immich == null) return "unknown";
  if (f.immich === "yes") return f.trashed ? "trashed" : "ok";
  return f.immich === "probable" ? "probable" : "todo";
}

{ // self-check
  console.assert(fileStatus({ immich: null }) === "unknown");
  console.assert(fileStatus({ immich: "yes", trashed: true }) === "trashed");
  console.assert(fileStatus({ immich: "no" }) === "todo");
  console.assert(FLAGS.nometa.test({}) && !FLAGS.nometa.test({ fav: false }));
}

const ago = (iso) => {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "ahora mismo";
  if (m < 60) return `hace ${m} min`;
  if (m < 1440) return `hace ${Math.round(m / 60)} h`;
  return `hace ${Math.round(m / 1440)} días`;
};
const when = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "sin fecha");
const cmd = (text) =>
  `<div class="cmd"><code>${esc(text)}</code><button class="copy" type="button" aria-label="Copiar comando" data-copy="${esc(text)}">${icon("copy")}</button></div>`;

const PAGE = 120;
let state = { bulk: { files: [], pairs: [], pending: [] }, data: null, filter: "todo", limit: PAGE, near: "dudosa", nearLimit: 60, decisions: {}, lists: { pairs: [], files: [] }, view: null };

// decisions saved by serve.py in decisions.json; a pair (Google vs Immich copy) or a lone file (to upload or not)
const CHOICES = {
  google:  { label: "Quedarme con Google", key: "1", icon: "arrow-left-to-line", title: "Se sube la de Google; la de Immich sobra" },
  immich:  { label: "Quedarme con Immich", key: "2", icon: "arrow-right-to-line", title: "No se sube la de Google" },
  both:    { label: "Quedarme con las dos", key: "3", icon: "columns-2", title: "Se sube la de Google y se mantiene la de Immich" },
  upload:  { label: "Subir", key: "1", icon: "cloud-upload", title: "Se sube a Immich" },
  discard: { label: "No subir", key: "2", icon: "ban", title: "No se sube" },
};
const choicesFor = (f) => (f.st === "probable" ? ["google", "immich", "both"] : f.st === "todo" || f.st === "unknown" ? ["upload", "discard"] : []);
console.assert(choicesFor({ st: "probable" }).length === 3 && choicesFor({ st: "ok" }).length === 0);
const UPLOADS = new Set(["google", "both", "upload"]); // what takeout.py apply sends to Immich
const decisionChip = (f) => (state.decisions[f.id] ? `<span class="chip ok">${icon("check")} ${CHOICES[state.decisions[f.id]].label}</span>` : "");

// similarity buckets for "probable" pairs (difference hash of Google file vs Immich thumbnail)
const BUCKETS = {
  igual:    { label: "Casi idénticas ≥95%", c: "var(--ok)",   test: (s) => s >= 95 },
  parecida: { label: "Parecidas 80–94%",    c: "var(--warn)", test: (s) => s >= 80 && s < 95 },
  dudosa:   { label: "Dudosas <80%",        c: "var(--bad)",  test: (s) => s != null && s < 80 },
  nocmp:    { label: "Sin comparar",        c: "var(--idle)", test: (s) => s == null },
};
const bucketOf = (s) => Object.keys(BUCKETS).find((k) => BUCKETS[k].test(s));
console.assert(bucketOf(100) === "igual" && bucketOf(80) === "parecida" && bucketOf(0) === "dudosa" && bucketOf(undefined) === "nocmp");

function pair(f) {
  const web = state.data.immich_web;
  const b = BUCKETS[bucketOf(f.sim)];
  return `<article class="pair" style="--c:${b.c}">
    <button class="pair-imgs" type="button" data-open="pairs" data-id="${f.id}" aria-label="Comparar ${esc(f.name)}">
      <figure><img src="thumbs/${f.id}.jpg" alt="" loading="lazy"><figcaption>Google</figcaption></figure>
      <figure><img src="immich-thumbs/${esc(f.asset_id)}.webp" alt="" loading="lazy"><figcaption>Immich</figcaption></figure>
    </button>
    <div class="video-body">
      <strong>${esc(f.name)}</strong>
      <p class="meta">${esc(when(f.taken))} · ${mb(f.size)}${f.kind === "video" ? " · vídeo" : ""}</p>
      <span class="badge" style="--c:${b.c}">${f.sim != null ? `${f.sim}% similar` : "sin comparar"} · ${esc(f.why)}</span>
      <div class="flags">${decisionChip(f)}</div>
      ${web ? `<div class="marks"><a class="btn" href="${esc(`${web}/photos/${f.asset_id}`)}" target="_blank" rel="noopener">${icon("external-link")} Ver en Immich</a></div>` : ""}
    </div>
  </article>`;
}

const query = () => $("search").value.trim().toLowerCase(); // a search looks past the buckets and filters
const matches = (f) => f.name.toLowerCase().includes(query());

function renderNear(files) {
  const q = query();
  const near = files.filter((f) => f.st === "probable").sort((a, b) => (a.sim ?? 101) - (b.sim ?? 101));
  const n = Object.fromEntries(Object.keys(BUCKETS).map((k) => [k, near.filter((f) => bucketOf(f.sim) === k).length]));
  const scored = near.filter((f) => f.sim != null);
  const avg = scored.length ? Math.round(scored.reduce((s, f) => s + f.sim, 0) / scored.length) : null;
  const pct = (x) => (near.length ? `${nf.format(Math.round((x / near.length) * 1000) / 10)}%` : "0%");
  $("near-note").innerHTML = `<strong>${nf.format(near.length)}</strong> fotos del Takeout no están byte a byte en Immich pero sí otra copia ` +
    `con el mismo nombre y fecha (normalmente el original de Fotos de Apple; Google guarda otra versión). Similitud media <strong>${avg ?? "—"}%</strong>: ` +
    Object.entries(BUCKETS).map(([k, b]) => `${b.label.split(" ")[0]} ${pct(n[k])}`).join(" · ") +
    ". La similitud compara la imagen (hash perceptual), no la calidad. Los vídeos de Live Photo usan la nota de su foto; el resto de vídeos no se comparan.";
  $("near-bar").innerHTML = Object.entries(BUCKETS).filter(([k]) => n[k]).map(([k, b]) =>
    `<span style="width:${(n[k] / near.length) * 100}%;background:${b.c}" title="${b.label}: ${n[k]}"></span>`).join("");
  // the buckets list only what is left to resolve: undecided, or decided to upload and not on Immich yet.
  // "Resueltas": kept with Immich, or already uploaded (they are no longer "probable")
  const PAIR = new Set(["google", "immich", "both"]);
  const done = files.filter((f) => PAIR.has(state.decisions[f.id]) && (f.st === "ok" || (f.st === "probable" && state.decisions[f.id] === "immich")));
  const left = near.filter((f) => state.decisions[f.id] !== "immich");
  const nl = Object.fromEntries(Object.keys(BUCKETS).map((k) => [k, left.filter((f) => bucketOf(f.sim) === k).length]));
  $("near-filters").innerHTML = Object.entries(BUCKETS).filter(([k]) => nl[k] || k === state.near).map(([k, b]) =>
    `<button class="btn" type="button" data-near="${k}" aria-pressed="${state.near === k}">${b.label} · ${nf.format(nl[k])}</button>`).join("") +
    (done.length || state.near === "done" ? `<button class="btn" type="button" data-near="done" aria-pressed="${state.near === "done"}">${icon("circle-check")} Resueltas · ${nf.format(done.length)}</button>` : "");
  const list = q ? near.filter(matches) : state.near === "done" ? done : left.filter((f) => bucketOf(f.sim) === state.near);
  state.lists.pairs = list;
  $("near-note").innerHTML += ` <strong>Quedan ${nf.format(left.length)} por resolver; ${nf.format(done.length)} resueltas.</strong> Pulsa un par para compararlo en grande.`;
  const open = state.near === "done" && !q ? [] : list.filter((f) => !state.decisions[f.id]); // bulk buttons never override a manual choice
  state.bulk.pairs = open;
  const pending = list.filter((f) => UPLOADS.has(state.decisions[f.id]) && f.st !== "ok"); // decided, not uploaded yet
  state.bulk.pending = pending;
  $("near-bulk").innerHTML = (open.length ? `<span class="meta">Para ${open.length === 1 ? "el par" : `los ${nf.format(open.length)} pares`} sin decidir de esta lista:</span>` +
    ["google", "immich", "both"].map((c) => `<button class="btn ${c === "immich" ? "" : "go"}" type="button" data-bulk="${c}" data-list="pairs" title="${CHOICES[c].title}">${icon(CHOICES[c].icon)} ${CHOICES[c].label}</button>`).join("") : "") +
    (pending.length ? `<button class="btn go push" type="button" data-apply-list="pending">${icon("cloud-upload")} Subir ${pending.length === 1 ? "la decidida" : `las ${nf.format(pending.length)} decididas`} (${gb(sum(pending))})</button>`
      : "");
  $("pairs").innerHTML = list.slice(0, state.nearLimit).map(pair).join("") +
    (list.length > state.nearLimit ? `<button class="btn more" type="button" data-near-more>${icon("chevrons-down")} Ver más (${nf.format(list.length - state.nearLimit)})</button>` : "")
    || `<p class="meta">${q ? "Ningún fichero con ese nombre" : state.near === "done" ? "Aún no hay pares resueltos" : `${icon("circle-check")} Nada pendiente en esta categoría`}</p>`;
}

// stacked bar + counts for a group of items (years, albums)
const ORDER = ["ok", "probable", "trashed", "todo", "unknown"];
function row(label, list) {
  const n = Object.fromEntries(ORDER.map((k) => [k, list.filter((f) => f.st === k).length]));
  const bar = ORDER.filter((k) => n[k]).map((k) =>
    `<span style="width:${(n[k] / list.length) * 100}%;background:${KINDS[k].c}" title="${KINDS[k].label}: ${n[k]}"></span>`).join("");
  return `<tr><td>${esc(label)}</td><td>${nf.format(list.length)}</td><td>${nf.format(n.ok)}</td><td>${nf.format(n.probable)}</td>
    <td>${nf.format(n.todo + n.unknown)}</td><td>${gb(sum(list.filter((f) => f.st === "todo" || f.st === "unknown")))}</td>
    <td class="bar-cell"><div class="stack">${bar}</div></td></tr>`;
}
const HEAD = `<thead><tr><th></th><th>Distintas</th><th>En Immich</th><th>Probables</th><th>Por subir</th><th>Tamaño por subir</th><th></th></tr></thead>`;

function card(f) {
  const k = KINDS[f.st];
  const web = state.data.immich_web;
  const chips = [
    f.kind === "video" ? `<span class="chip">${icon("film")} vídeo</span>` : "",
    f.live_of ? `<span class="chip">${icon("aperture")} Live Photo</span>` : "",
    f.copies ? `<span class="chip warn">${icon("copy")} ${f.copies + 1} copias</span>` : "",
    !("fav" in f) ? `<span class="chip bad">${icon("file-x")} sin JSON</span>` : "",
    f.fav ? `<span class="chip ok">${icon("heart")} favorita</span>` : "",
    f.arch ? `<span class="chip">${icon("archive")} archivada</span>` : "",
    f.trash ? `<span class="chip bad">${icon("trash")} papelera Google</span>` : "",
    ...f.albums.map((a) => `<span class="chip">${icon("book-image")} ${esc(a)}</span>`),
    decisionChip(f),
  ].join("");
  return `<article class="video" style="--c:${k.c}">
    <button class="thumb" type="button" data-open="files" data-id="${f.id}" aria-label="Ver ${esc(f.name)} en grande">${f.kind === "other" ? icon("file-question")
      : `<img src="thumbs/${f.id}.jpg" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode('sin miniatura'))">`}</button>
    <div class="video-body">
      <strong>${esc(f.name)}</strong>
      <p class="meta">${esc(when(f.taken))} · ${mb(f.size)}</p>
      <span class="badge" style="--c:${k.c}">${icon(k.icon)} ${k.label}${f.why ? ` · ${esc(f.why)}` : ""}</span>
      <div class="flags">${chips}</div>
      ${f.asset_id && web ? `<div class="marks"><a class="btn" href="${esc(`${web}/photos/${f.asset_id}`)}" target="_blank" rel="noopener">${icon("external-link")} Ver en Immich</a></div>` : ""}
    </div>
  </article>`;
}

function render() {
  const d = state.data;
  const files = state.files = d.items.map((f) => ({ ...f, st: fileStatus(f) }));
  const by = (k) => files.filter((f) => f.st === k);
  const onImmich = by("ok").length + by("probable").length;
  const pct = files.length ? Math.floor((onImmich / files.length) * 1000) / 10 : 0;
  const totalBytes = d.zips.reduce((s, z) => s + z.bytes, 0);

  $("meta").innerHTML = `Escaneado ${ago(d.generated_at)} · <code>${esc(d.takeout_dir)}</code> · ${d.zips.length} zips, ${gb(totalBytes)}`;
  $("immich-warn").hidden = !d.immich_error;
  $("immich-warn").textContent = d.immich_error
    ? `No se pudo comprobar Immich (${d.immich_error}). El inventario del Takeout está completo; vuelve a escanear cuando Immich responda (los hashes están en caché, tarda poco).` : "";
  $("ring").style.setProperty("--pct", pct);
  $("ring").setAttribute("aria-label", `${pct}% de las fotos distintas del Takeout ya en Immich`);
  $("ring-pct").textContent = `${nf.format(pct)}%`;

  const todo = files.filter((f) => inStatus(f, "todo") || inStatus(f, "unknown"));
  const discarded = files.filter(FLAGS.discard.test).length;
  const nometa = files.filter(FLAGS.nometa.test);
  const kpis = [
    { label: "Ficheros en los zips", icon: "archive", c: "var(--idle)", value: d.media_entries, sub: `${nf.format(files.length)} distintos (por SHA-1)` },
    { label: "Copias dentro del Takeout", icon: "copy", c: "var(--warn)", value: d.media_entries - files.length, sub: "foto en un álbum y en «Fotos del AAAA»" },
    { label: "En Immich (idénticas)", icon: "circle-check", c: "var(--ok)", value: by("ok").length, sub: `${by("trashed").length} en la papelera de Immich` },
    { label: "Probables en Immich", icon: "circle-help", c: "var(--warn)", value: by("probable").length, sub: "otra copia: mismo nombre/fecha" },
    { label: "Por subir", icon: "cloud-upload", c: "var(--run)", value: todo.length, sub: gb(sum(todo)) + (discarded ? ` · ${nf.format(discarded)} descartadas` : "") },
    { label: "Sin JSON de Google", icon: "file-x", c: "var(--bad)", value: nometa.length, sub: `${nf.format(d.orphan_sidecars.length)} JSON de fotos repetidas en Google` },
  ];
  $("kpis").innerHTML = kpis.map((k, i) =>
    `<div class="kpi" style="--c:${k.c};--i:${i}"><div class="label">${icon(k.icon)} ${k.label}</div>
     <div class="value">${nf.format(k.value)}</div><div class="sub">${esc(k.sub)}</div></div>`).join("");

  renderNear(files);
  $("zips-note").innerHTML = "Es <strong>una sola exportación</strong> partida en zips, <strong>no son incrementales</strong>: " +
    "cada fichero está en un único zip, cada carpeta está repartida entre todos y el JSON de una foto puede estar en otro zip. " +
    "Se leen todos a la vez, sin descomprimir. " +
    (d.orphan_sidecars.length ? `Hay ${nf.format(d.orphan_sidecars.length)} JSON sin foto propia; ` +
      "los que acaban en «(1).json» son la misma foto subida dos veces a Google (mismo nombre y fecha, otra URL): el Takeout trae el fichero una vez, no falta nada." : "Todos los JSON tienen su foto: no falta ninguna parte.");
  $("zips").innerHTML = `<thead><tr><th>Zip</th><th>Tamaño</th><th>Ficheros</th><th>Fotos y vídeos</th><th>JSON</th></tr></thead><tbody>` +
    d.zips.map((z) => `<tr><td><code>${esc(z.name)}</code></td><td>${gb(z.bytes)}</td><td>${nf.format(z.entries)}</td>
      <td>${nf.format(z.media)}</td><td>${nf.format(z.json)}</td></tr>`).join("") + "</tbody>";

  const group = (keyFn) => {
    const g = new Map();
    for (const f of files) for (const k of keyFn(f)) g.set(k, [...(g.get(k) || []), f]);
    return g;
  };
  const years = [...group((f) => [f.year ?? "sin año"])].sort((a, b) => String(b[0]).localeCompare(String(a[0])));
  $("years").innerHTML = HEAD + "<tbody>" + years.map(([y, l]) => row(y, l)).join("") + "</tbody>";
  const albums = [...group((f) => f.albums)].sort((a, b) => a[0].localeCompare(b[0], "es"));
  $("albums").innerHTML = albums.length ? HEAD + "<tbody>" + albums.map(([a, l]) => row(a, l)).join("") + "</tbody>"
    : `<tbody><tr><td>Sin álbumes</td></tr></tbody>`;

  renderFiles();
}

// the lists only (search, filters, "ver más"): stats, tables and their animations stay put
function renderLists() {
  renderNear(state.files);
  renderFiles();
}

function renderFiles() {
  const files = state.files;
  const filters = [
    ...Object.entries(KINDS).map(([k, v]) => [k, v.label, files.filter((f) => inStatus(f, k)).length]),
    ...Object.entries(FLAGS).map(([k, v]) => [k, v.label, files.filter(v.test).length]),
    ["all", "Todos", files.length],
  ].filter(([k, , n]) => k === "all" || n || k === state.filter);
  $("filters").innerHTML = filters.map(([k, label, n]) =>
    `<button class="btn" type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${label} · ${nf.format(n)}</button>`).join("");
  const q = query();
  const hits = q ? files.filter(matches).length : 0;
  $("search-count").textContent = q ? `${nf.format(hits)} ${hits === 1 ? "coincidencia" : "coincidencias"}` : "";
  $("search-count").classList.toggle("on", !!q);
  const list = q ? files.filter(matches)
    : files.filter((f) => state.filter === "all" || (FLAGS[state.filter] ? FLAGS[state.filter].test(f) : inStatus(f, state.filter)));
  state.lists.files = list;
  // "Por subir" in this list with no decision or "Subir" (a manual «No subir» is kept)
  const up = list.filter((f) => f.st === "todo" && (!state.decisions[f.id] || state.decisions[f.id] === "upload"));
  $("bulk").innerHTML = up.length ? `<button class="btn go" type="button" data-bulk="upload" data-list="files">${icon("cloud-upload")} Subir ${up.length === 1 ? "el que está" : `los ${nf.format(up.length)} que están`} por subir en esta lista (${gb(sum(up))})</button>
    <span class="meta">Los que marcaste «No subir» se respetan. El progreso sale en Herramientas.</span>` : "";
  state.bulk.files = up;
  $("files").innerHTML = list.slice(0, state.limit).map(card).join("") +
    (list.length > state.limit ? `<button class="btn more" type="button" data-more>${icon("chevrons-down")} Ver más (${nf.format(list.length - state.limit)})</button>` : "")
    || `<p class="meta">${q ? "Ningún fichero con ese nombre" : "Nada en esta categoría"}</p>`;
  window.lucide?.createIcons();
}

async function load() {
  $("reload").classList.remove("spin"); void $("reload").offsetWidth; $("reload").classList.add("spin");
  try {
    const res = await fetch(`status.json?t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    const dr = await fetch(`decisions.json?t=${Date.now()}`); // only exists once something was decided
    state.decisions = dr.ok ? await dr.json() : {};
    if (state.data.immich_error && state.filter === "todo") state.filter = "unknown";
    $("error").hidden = true;
    render();
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = `No se pudo leer status.json (${e.message}). Genera el fichero con ./takeout.py scan ` +
      "y sirve la carpeta con: python3 dashboard/serve.py";
    $("meta").textContent = "Sin datos";
  }
}

// ---- jobs: run takeout.py from the page (serve.py), follow its log
let polling = false;
async function poll() {
  const res = await fetch("api/job").catch(() => null);
  if (!res?.ok) {
    $("job-head").textContent = "Para lanzar tareas desde aquí abre el dashboard con: python3 dashboard/serve.py";
    document.querySelectorAll("[data-run]").forEach((b) => (b.disabled = true));
    return;
  }
  const j = await res.json();
  document.querySelectorAll("[data-run]").forEach((b) => (b.disabled = j.running));
  if (j.job) {
    $("job-head").className = `job-head ${j.running ? "live" : ""}`;
    $("job-head").innerHTML = j.running
      ? `${icon("loader")} En marcha: <code>${esc(j.job)}</code>`
      : `${icon(j.rc === 0 ? "circle-check" : "circle-x")} <code>${esc(j.job)}</code> terminó ${j.rc === 0 ? "bien" : `con error (código ${j.rc})`}`;
    const atBottom = $("job").scrollTop + $("job").clientHeight >= $("job").scrollHeight - 8;
    $("job").hidden = false;
    $("job").textContent = j.log;
    if (atBottom) $("job").scrollTop = $("job").scrollHeight;
    window.lucide?.createIcons();
    if ($("viewer").open && j.job.startsWith("apply")) // follow a "Subir ahora" from inside the viewer
      $("viewer-job").textContent = (j.running ? "Subiendo… " : "") + j.log.trim().split("\n").slice(-2).join(" · ");
  }
  if (j.running) { polling = true; setTimeout(poll, 1500); }
  else if (polling) { polling = false; load(); } // a job just finished: it rewrote status.json
}

async function run(job, ids) {
  if (job === "apply" && !ids) { // Herramientas → Aplicar decisiones: everything decided and not on Immich yet
    const all = state.files.filter((f) => UPLOADS.has(state.decisions[f.id]) && f.st !== "ok");
    if (!all.length) return ask({ title: "No hay decisiones pendientes de subir", steps: ["Todo lo decidido ya está en Immich."], ok: null, anim: "keep" });
    if (!(await ask(applyPlan(all, (f) => state.decisions[f.id])))) return;
  }
  const res = await fetch("api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job, ids }) });
  const out = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
  if (!out.ok) return alert(out.message);
  polling = true;
  poll();
}

// ---- viewer: Google file and its Immich copy side by side, decide like Immich's duplicate review
const dims = (w, h) => (w && h ? `${w}×${h}` : "");
function mediaTag(src, video) {
  const fail = `onerror="this.outerHTML='<p class=&quot;meta&quot;>Este navegador no puede mostrar este formato</p>'"`;
  return video ? `<video controls preload="metadata" src="${esc(src)}" ${fail}></video>` : `<img src="${esc(src)}" alt="" ${fail}>`;
}

function openViewer(listName, id) {
  const list = state.lists[listName];
  state.view = { list, i: Math.max(0, list.findIndex((f) => f.id === id)) };
  showItem();
  if (!$("viewer").open) $("viewer").showModal();
}

function showItem() {
  const { list, i } = state.view;
  const f = list[i];
  const video = f.kind === "video";
  const pairMode = !!f.asset_id && f.st !== "ok";
  $("viewer-title").textContent = f.name;
  $("viewer-count").textContent = `${nf.format(i + 1)} / ${nf.format(list.length)}${f.sim != null ? ` · ${f.sim}% similar` : ""}${f.why ? ` · ${f.why}` : ""}`;
  const side = (who, label, body, meta) => `<section class="side" data-side="${who}">
      <h3>${label}</h3><div class="side-media">${body}</div><p class="meta" id="meta-${who}">${meta}</p>
      <ul class="facts" id="facts-${who}"></ul></section>`;
  $("sides").className = `sides ${pairMode ? "two" : ""}`;
  $("sides").innerHTML = side("google", `${icon("package-open")} Google (Takeout)`, mediaTag(`media/${f.id}`, video),
      `${esc(when(f.taken))} · ${mb(f.size)}<span class="dims"></span>${f.albums.length ? ` · ${esc(f.albums.join(", "))}` : ""}`) +
    (f.asset_id ? side("immich", `${icon("server")} Immich${f.st === "ok" ? " (idéntica)" : ""}`,
      mediaTag(`immich-media/${f.asset_id}${video ? "?video=1" : ""}`, video), "Cargando datos de Immich…") : "");
  const g = $("sides").querySelector('[data-side="google"] img, [data-side="google"] video');
  g?.addEventListener(video ? "loadedmetadata" : "load", () => {
    f._dims = video ? [g.videoWidth, g.videoHeight] : [g.naturalWidth, g.naturalHeight];
    $("sides").querySelector('[data-side="google"] .dims').textContent = ` · ${dims(...f._dims)}`;
    markBigger(f);
  });
  fetch(`api/media-info/${f.id}`).then((r) => r.json()).then((m) => {
    if (state.view?.list[state.view.i] !== f || !m.ok) return;
    f._file = m;
    renderFacts(f);
  }).catch(() => {});
  if (f.asset_id) {
    fetch(`api/asset/${f.asset_id}`).then((r) => r.json()).then((a) => {
      if (state.view?.list[state.view.i] !== f) return; // moved on
      if (!a.ok) throw new Error(a.message);
      f._immich = a;
      if (a.size != null && a.size < 4096) // e.g. 994-byte MOV placeholders left by the iCloud export
        $("sides").querySelector('[data-side="immich"] .side-media').innerHTML =
          `<p class="broken">${icon("triangle-alert")} En Immich este fichero está roto (${nf.format(a.size)} bytes). Quédate con la de Google.</p>`;
      window.lucide?.createIcons();
      $("meta-immich").innerHTML = [esc(a.name), a.date ? esc(a.date.slice(0, 16).replace("T", " ")) + " UTC" : "",
        a.size ? mb(a.size) : "", dims(a.width, a.height)].filter(Boolean).join(" · ");
      markBigger(f);
      renderFacts(f);
    }).catch(() => { $("meta-immich").textContent = "No se pudieron leer los datos de Immich"; });
  }
  const current = state.decisions[f.id];
  $("decide").innerHTML = choicesFor(f).map((c) =>
    `<button class="btn ${c === "immich" || c === "discard" ? "" : "go"}" type="button" data-choice="${c}" title="${CHOICES[c].title}" aria-pressed="${current === c}">
      ${icon(CHOICES[c].icon)} ${CHOICES[c].label} <kbd>${CHOICES[c].key}</kbd></button>`).join("") +
    `<button class="btn" type="button" data-step="1">${icon("skip-forward")} Saltar <kbd>S</kbd></button>` +
    (UPLOADS.has(current) && f.st !== "ok" ? `<button class="btn go" type="button" data-upload="${f.id}" title="Aplica ya esta decisión en Immich">${icon("cloud-upload")} Subir ahora</button>` : "");
  $("viewer-job").textContent = "";
  window.lucide?.createIcons();
}

// metadata of both copies, and what the Google copy lacks that Immich has (copied over on upload, see README)
const gps = (lat, lon) => (lat != null && lon != null ? `${lat.toFixed(4)}, ${lon.toFixed(4)}` : null);
const fact = (ic, label, value, cls = "") => `<li class="${cls}">${icon(ic)} <span>${label}</span> <strong>${esc(value ?? "—")}</strong></li>`;
function renderFacts(f) {
  const g = f._file, a = f._immich;
  if (g) $("facts-google").innerHTML = [
    fact("camera", "Cámara", g.camera, !g.camera && a?.camera ? "miss" : ""),
    fact("calendar", "Fecha EXIF", g.date, !g.date && a?.date ? "miss" : ""),
    fact("map-pin", "GPS", gps(g.lat, g.lon), g.lat == null && a?.lat != null ? "miss" : ""),
    f.albums.length ? fact("book-image", "Álbumes Google", f.albums.join(", ")) : "",
    f.fav ? fact("heart", "Favorita en Google", "sí") : "",
    f.desc ? fact("text", "Descripción Google", f.desc) : "",
  ].join("");
  if (a && $("facts-immich")) $("facts-immich").innerHTML = [
    fact("camera", "Cámara", a.camera),
    fact("map-pin", "GPS", [gps(a.lat, a.lon), a.place].filter(Boolean).join(" · ") || null),
    a.albums?.length ? fact("book-image", "Álbumes", a.albums.join(", "), "keep") : "",
    a.people?.length ? fact("users", "Personas", a.people.join(", "), "warn") : "",
    a.favorite ? fact("heart", "Favorita", "sí", "keep") : "",
    a.rating ? fact("star", "Valoración", "★".repeat(a.rating), "keep") : "",
    a.description ? fact("text", "Descripción", a.description, "keep") : "",
    a.tags?.length ? fact("tag", "Etiquetas", a.tags.join(", "), "keep") : "",
  ].join("");
  const kept = a ? [a.albums?.length && "álbumes", a.favorite && "favorita", a.rating && "valoración", a.description && "descripción", a.tags?.length && "etiquetas"].filter(Boolean) : [];
  if (a && $("facts-immich") && f.st === "probable" && (kept.length || a.people?.length))
    $("facts-immich").insertAdjacentHTML("beforeend", `<li class="miss-note">${icon("info")} Con «Quedarme con Google»: ${
      kept.length ? `${kept.join(", ")} se copian a la nueva` : ""}${kept.length && a.people?.length ? "; " : ""}${
      a.people?.length ? "personas: Immich las vuelve a reconocer y se comprueba tras subir; la copia de Immich va a la papelera, no se borra" : ""}.</li>`);
  const missing = g && a ? [!g.camera && a.camera && "cámara", !g.date && a.date && "fecha", g.lat == null && a.lat != null && "GPS"].filter(Boolean) : [];
  if (missing.length) $("facts-google").insertAdjacentHTML("afterbegin",
    `<li class="miss-note">${icon("triangle-alert")} Al fichero de Google le falta ${missing.join(", ")}: si te quedas con Google se copia de Immich al subir.</li>`);
  window.lucide?.createIcons();
}

function markBigger(f) {
  const a = f._immich, g = f._dims;
  if (!a?.width || !g?.[0]) return;
  const ga = g[0] * g[1], ia = a.width * a.height;
  if (ga === ia) return;
  const who = ga > ia ? "google" : "immich";
  $("sides").querySelector(`[data-side="${who}"] h3`)?.insertAdjacentHTML("beforeend", ` <span class="chip ok">mayor resolución</span>`);
}

function step(d) {
  const n = state.view.list.length;
  state.view.i = (state.view.i + d + n) % n;
  showItem();
}

async function decide(choice) {
  const f = state.view.list[state.view.i];
  const value = state.decisions[f.id] === choice ? null : choice; // pressing the current choice undoes it
  try {
    const res = await fetch("api/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: f.id, choice: value }) });
    if (res.status === 405 || res.status === 501) throw new Error("abre el dashboard con: python3 dashboard/serve.py");
    const out = await res.json();
    if (!out.ok) throw new Error(out.message);
    if (value) state.decisions[f.id] = value; else delete state.decisions[f.id];
    if (value) step(1); else showItem();
  } catch (e) {
    alert(`No se pudo guardar: ${e.message}`);
  }
}

$("viewer").addEventListener("keydown", (e) => {
  if (e.target.closest("video") && e.key.startsWith("Arrow")) return; // let the player seek
  const f = state.view?.list[state.view.i];
  const byKey = f && choicesFor(f).find((c) => CHOICES[c].key === e.key);
  if (e.key === "ArrowRight" || e.key.toLowerCase() === "s") step(1);
  else if (e.key === "ArrowLeft") step(-1);
  else if (byKey) decide(byKey);
  else return;
  e.preventDefault();
});
$("viewer").addEventListener("click", (e) => {
  if (e.target === $("viewer")) $("viewer").close(); // click on backdrop
  const t = e.target.closest("[data-choice],[data-step],[data-upload]");
  if (t?.dataset.upload) run("apply", [t.dataset.upload]);
  if (t?.dataset.choice) decide(t.dataset.choice);
  if (t?.dataset.step) step(+t.dataset.step);
});
$("viewer").addEventListener("close", () => { // stops videos, refreshes badges (unless reopened meanwhile)
  if (!$("viewer").open) { $("sides").innerHTML = ""; renderLists(); }
});

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-run],[data-filter],[data-more],[data-copy],[data-near],[data-near-more],[data-open],[data-bulk],[data-apply-list]");
  if (!t) return;
  if (t.dataset.open) return openViewer(t.dataset.open, t.dataset.id);
  if (t.dataset.bulk) return decideMany(t.dataset.bulk, state.bulk[t.dataset.list]);
  if (t.dataset.applyList) return applyList(state.bulk[t.dataset.applyList]);
  if (t.dataset.run) run(t.dataset.run);
  if (t.dataset.filter) { state.filter = t.dataset.filter; state.limit = PAGE; renderLists(); }
  if ("more" in t.dataset) { state.limit += PAGE; renderLists(); }
  if (t.dataset.near) { state.near = t.dataset.near; state.nearLimit = 60; renderLists(); }
  if ("nearMore" in t.dataset) { state.nearLimit += 60; renderLists(); }
  if (t.dataset.copy) navigator.clipboard.writeText(t.dataset.copy).then(() => {
    t.classList.add("done"); setTimeout(() => t.classList.remove("done"), 1200);
  });
});
$("reload").addEventListener("click", load);
// ---- confirmation popup: what is about to happen, with a small animation (Takeout → Immich, old copy → trash)
const ANIM = `<svg viewBox="0 0 340 120" role="presentation">
  <g class="a-box a-src"><rect x="8" y="30" width="92" height="64" rx="10"/><text x="54" y="112">Takeout</text>
    <path d="M30 48h48M30 60h48M30 72h30"/></g>
  <g class="a-box a-dst"><rect x="240" y="30" width="92" height="64" rx="10"/><text x="286" y="112">Immich</text></g>
  <path class="a-track" d="M106 62H234"/>
  <g class="a-old"><rect x="262" y="44" width="48" height="36" rx="4"/><path d="M268 74l12-14 9 9 6-6 9 11"/><path class="a-crack" d="M286 44l-6 14 8 6-6 16"/></g>
  <g class="a-trash"><path d="M296 6h22M300 6v-3h14v3M298 6l2 20h14l2-20"/></g>
  <g class="a-photo"><rect x="38" y="44" width="48" height="36" rx="4"/><circle cx="50" cy="54" r="4"/><path d="M44 74l12-14 9 9 6-6 9 11"/></g>
  <g class="a-check"><circle cx="286" cy="62" r="18"/><path d="M277 62l6 6 12-12"/></g>
</svg>`;
function ask({ title, steps, ok = "Seguir", anim = "upload" }) {
  const d = $("confirm");
  $("confirm-anim").innerHTML = ANIM;
  $("confirm-anim").className = `confirm-anim ${anim}`; // upload | replace | keep
  $("confirm-title").textContent = title;
  $("confirm-steps").innerHTML = steps.map((t, i) => `<li style="--i:${i}">${t}</li>`).join("");
  $("confirm-ok").hidden = !ok;
  $("confirm-ok").innerHTML = ok ? `${icon(anim === "keep" ? "check" : "cloud-upload")} ${esc(ok)}` : "";
  d.returnValue = "";
  d.showModal();
  window.lucide?.createIcons();
  return new Promise((done) => d.addEventListener("close", () => done(d.returnValue === "ok"), { once: true }));
}
function applyPlan(list, choiceOf) {
  const n = (c) => list.filter((f) => choiceOf(f) === c);
  const g = n("google"), both = n("both"), up = n("upload");
  const live = list.filter((f) => f.kind === "image" && state.files.some((v) => v.live_of === f.id)).length;
  return {
    title: `Subir ${nf.format(list.length)} ${list.length === 1 ? "fichero" : "ficheros"} a Immich (${gb(sum(list))})`,
    anim: g.length ? "replace" : "upload",
    ok: "Subir",
    steps: [
      `Se leen de los zips del Takeout (sin descomprimirlos) y se suben uno a uno, con la fecha del JSON de Google.`,
      up.length ? `<strong>${nf.format(up.length)}</strong> no estaban en Immich: entran nuevas.` : "",
      g.length ? `<strong>${nf.format(g.length)}</strong> sustituyen a su copia de Immich: álbumes, favorita, descripción, valoración y etiquetas pasan a la nueva, y la vieja va a la <strong>papelera de Immich</strong> (se puede recuperar).` : "",
      both.length ? `<strong>${nf.format(both.length)}</strong> se suben y conviven con su copia de Immich, que no se toca.` : "",
      live ? (live === 1 ? "1 es una Live Photo: sube con su vídeo, enlazado." : `${nf.format(live)} son Live Photos: suben con su vídeo, enlazadas.`) : "",
      `No hace falta volver a escanear. El progreso se ve en Herramientas; si algo falla, se puede repetir (lo ya subido no se sube dos veces).`,
    ].filter(Boolean),
  };
}
async function decideMany(choice, list) {
  const plan = choice === "immich"
    ? { title: `Quedarme con Immich en ${nf.format(list.length)} pares`, anim: "keep", ok: "Guardar decisión",
        steps: ["Se guarda la decisión «Quedarme con Immich» en los pares sin decidir de esta lista.", "No se sube ni se borra nada: la copia de Google se queda fuera."] }
    : applyPlan(list, () => choice);
  if (!(await ask(plan))) return;
  const res = await fetch("api/decide-many", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: list.map((f) => f.id), choice }) });
  const out = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
  if (!out.ok) return alert(out.message);
  for (const f of list) state.decisions[f.id] ||= choice;
  if (choice === "immich") return renderLists();
  showTab("tools");
  polling = true;
  poll();
}
async function applyList(list) { // the decisions already taken in this list → Immich
  if (!(await ask(applyPlan(list, (f) => state.decisions[f.id])))) return;
  await run("apply", list.map((f) => f.id));
  showTab("tools");
}
$("search").addEventListener("input", () => { state.limit = PAGE; state.nearLimit = 60; renderLists(); });

// tabs (the open one is kept in the URL hash, so a reload stays there)
function showTab(name) {
  if (!document.getElementById(`panel-${name}`)) name = "decide";
  document.querySelectorAll("[data-tab]").forEach((t) => {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    $(`panel-${t.dataset.tab}`).hidden = !on;
  });
  history.replaceState(null, "", `#${name}`);
}
document.querySelector(".tabs").addEventListener("click", (e) => { const t = e.target.closest("[data-tab]"); if (t) showTab(t.dataset.tab); });
document.querySelector(".tabs").addEventListener("keydown", (e) => { // arrow keys between tabs (ARIA tabs pattern)
  if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const tabs = [...document.querySelectorAll("[data-tab]")];
  const next = tabs[(tabs.indexOf(e.target) + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
  showTab(next.dataset.tab);
  next.focus();
});
showTab(location.hash.slice(1));
$("cli").innerHTML = cmd("./takeout.py scan") + cmd("./takeout.py apply") + cmd("./takeout.py apply --live") + cmd("python3 dashboard/serve.py");
load();
poll();
