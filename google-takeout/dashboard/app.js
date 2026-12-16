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
};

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
let state = { data: null, filter: "todo", limit: PAGE, near: "dudosa", nearLimit: 60 };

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
    <div class="pair-imgs">
      <figure><img src="thumbs/${f.id}.jpg" alt="" loading="lazy"><figcaption>Google</figcaption></figure>
      <figure><img src="immich-thumbs/${esc(f.asset_id)}.webp" alt="" loading="lazy"><figcaption>Immich</figcaption></figure>
    </div>
    <div class="video-body">
      <strong>${esc(f.name)}</strong>
      <p class="meta">${esc(when(f.taken))} · ${mb(f.size)}${f.kind === "video" ? " · vídeo" : ""}</p>
      <span class="badge" style="--c:${b.c}">${f.sim != null ? `${f.sim}% similar` : "sin comparar"} · ${esc(f.why)}</span>
      ${web ? `<div class="marks"><a class="btn" href="${esc(`${web}/photos/${f.asset_id}`)}" target="_blank" rel="noopener">${icon("external-link")} Ver en Immich</a></div>` : ""}
    </div>
  </article>`;
}

function renderNear(files) {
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
  $("near-filters").innerHTML = Object.entries(BUCKETS).filter(([k]) => n[k] || k === state.near).map(([k, b]) =>
    `<button class="btn" type="button" data-near="${k}" aria-pressed="${state.near === k}">${b.label} · ${nf.format(n[k])}</button>`).join("");
  const list = near.filter((f) => bucketOf(f.sim) === state.near);
  $("pairs").innerHTML = list.slice(0, state.nearLimit).map(pair).join("") +
    (list.length > state.nearLimit ? `<button class="btn more" type="button" data-near-more>${icon("chevrons-down")} Ver más (${nf.format(list.length - state.nearLimit)})</button>` : "")
    || `<p class="meta">Nada en esta categoría</p>`;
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
  ].join("");
  return `<article class="video" style="--c:${k.c}">
    <div class="thumb">${f.kind === "other" ? icon("file-question")
      : `<img src="thumbs/${f.id}.jpg" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode('sin miniatura'))">`}</div>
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
  const files = d.items.map((f) => ({ ...f, st: fileStatus(f) }));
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

  const todo = [...by("todo"), ...by("unknown")];
  const nometa = files.filter(FLAGS.nometa.test);
  const kpis = [
    { label: "Ficheros en los zips", icon: "archive", c: "var(--idle)", value: d.media_entries, sub: `${nf.format(files.length)} distintos (por SHA-1)` },
    { label: "Copias dentro del Takeout", icon: "copy", c: "var(--warn)", value: d.media_entries - files.length, sub: "foto en un álbum y en «Fotos del AAAA»" },
    { label: "En Immich (idénticas)", icon: "circle-check", c: "var(--ok)", value: by("ok").length, sub: `${by("trashed").length} en la papelera de Immich` },
    { label: "Probables en Immich", icon: "circle-help", c: "var(--warn)", value: by("probable").length, sub: "otra copia: mismo nombre/fecha" },
    { label: "Por subir", icon: "cloud-upload", c: "var(--run)", value: todo.length, sub: gb(sum(todo)) },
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

  const filters = [
    ...Object.entries(KINDS).map(([k, v]) => [k, v.label, by(k).length]),
    ...Object.entries(FLAGS).map(([k, v]) => [k, v.label, files.filter(v.test).length]),
    ["all", "Todos", files.length],
  ].filter(([k, , n]) => k === "all" || n || k === state.filter);
  $("filters").innerHTML = filters.map(([k, label, n]) =>
    `<button class="btn" type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${label} · ${nf.format(n)}</button>`).join("");

  const list = files.filter((f) => state.filter === "all" || (FLAGS[state.filter] ? FLAGS[state.filter].test(f) : f.st === state.filter));
  $("files").innerHTML = list.slice(0, state.limit).map(card).join("") +
    (list.length > state.limit ? `<button class="btn more" type="button" data-more>${icon("chevrons-down")} Ver más (${nf.format(list.length - state.limit)})</button>` : "")
    || `<p class="meta">Nada en esta categoría</p>`;
  window.lucide?.createIcons();
}

async function load() {
  $("reload").classList.remove("spin"); void $("reload").offsetWidth; $("reload").classList.add("spin");
  try {
    const res = await fetch(`status.json?t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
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
  }
  if (j.running) { polling = true; setTimeout(poll, 1500); }
  else if (polling) { polling = false; load(); } // a job just finished: it rewrote status.json
}

async function run(btn) {
  const res = await fetch("api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: btn.dataset.run }) });
  const out = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
  if (!out.ok) return alert(out.message);
  polling = true;
  poll();
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-run],[data-filter],[data-more],[data-copy],[data-near],[data-near-more]");
  if (!t) return;
  if (t.dataset.run) run(t);
  if (t.dataset.filter) { state.filter = t.dataset.filter; state.limit = PAGE; render(); }
  if ("more" in t.dataset) { state.limit += PAGE; render(); }
  if (t.dataset.near) { state.near = t.dataset.near; state.nearLimit = 60; render(); }
  if ("nearMore" in t.dataset) { state.nearLimit += 60; render(); }
  if (t.dataset.copy) navigator.clipboard.writeText(t.dataset.copy).then(() => {
    t.classList.add("done"); setTimeout(() => t.classList.remove("done"), 1200);
  });
});
$("reload").addEventListener("click", load);
$("cli").innerHTML = cmd("./takeout.py scan") + cmd("python3 dashboard/serve.py");
load();
poll();
