// Dashboard for status.json (written by ../videos.py scan). No build step, no framework.
const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("es-ES");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const icon = (name) => `<i data-lucide="${name}"></i>`;
const gb = (bytes) => `${nf.format(Math.round(bytes / 1e8) / 10)} GB`;
const dur = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : "");

const KINDS = {
  todo:      { label: "Por subir",           icon: "cloud-upload",   c: "var(--run)" },
  ok:        { label: "En Immich",           icon: "circle-check",   c: "var(--ok)" },
  probable:  { label: "Probable en Immich",  icon: "circle-help",    c: "var(--ok)" },
  trashed:   { label: "En papelera Immich",  icon: "trash-2",        c: "var(--bad)" },
  dup:       { label: "Duplicado",           icon: "copy",           c: "var(--warn)" },
  nothockey: { label: "No es hockey",        icon: "ban",            c: "var(--idle)" },
  novideo:   { label: "No es vídeo",         icon: "image",          c: "var(--bad)" },
};

// Mirrors upload_plan() in videos.py: "todo" is exactly what `videos.py upload` sends.
function fileStatus(f, marks) {
  if (f.kind !== "video") return "novideo";
  if (marks[f.sha1] === "not-hockey") return "nothockey";
  if (f.copy_of || marks[f.sha1] === "dup") return "dup";
  if (f.trashed) return "trashed";
  if (f.immich === "yes") return "ok";
  if (f.immich === "probable") return "probable";
  return "todo";
}

{ // self-check
  const v = { kind: "video", sha1: "a", copy_of: null, trashed: false, immich: "no" };
  console.assert(fileStatus(v, {}) === "todo");
  console.assert(fileStatus({ ...v, immich: "yes" }, {}) === "ok");
  console.assert(fileStatus({ ...v, copy_of: "x.mov" }, {}) === "dup");
  console.assert(fileStatus(v, { a: "not-hockey" }) === "nothockey");
  console.assert(fileStatus(v, { a: "dup" }) === "dup");
  console.assert(fileStatus({ ...v, kind: "image" }, {}) === "novideo");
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

const PAGE = 120;
let state = { data: null, marks: {}, filter: "todo", limit: PAGE, view: null, shown: [] };

function card(f, st) {
  const k = KINDS[st];
  const m = state.marks[f.sha1];
  const web = state.data.immich_web;
  const when = f.created ? f.created.slice(0, 16).replace("T", " ") : "sin fecha";
  const res = f.width ? ` · ${f.height >= 2160 ? "4K" : f.height >= 1080 ? "1080p" : f.height >= 720 ? "720p" : `${f.width}×${f.height}`}` : "";
  return `<article class="video" style="--c:${k.c}">
    <button class="thumb" type="button" data-show="${esc(f.rel)}" aria-label="Ver ${esc(f.name)} en grande">${f.thumb
      ? `<img src="${esc(f.thumb)}" alt="" loading="lazy">` : icon("image-off")}${f.duration ? `<span class="dur">${dur(f.duration)}</span>` : ""}</button>
    <div class="video-body">
      <strong>${esc(f.rel)}</strong>
      <p class="meta">${esc(when)} · ${gb(f.size)}${res}</p>
      <span class="badge" style="--c:${k.c}">${icon(k.icon)} ${k.label}</span>
      ${f.copy_of ? `<p class="meta">copia exacta de ${esc(f.copy_of)}</p>` : ""}
      ${f.kind === "video" ? `<div class="marks">
        <button class="btn" type="button" data-mark="not-hockey" data-sha="${f.sha1}" aria-pressed="${m === "not-hockey"}">${icon("ban")} No es hockey</button>
        ${f.copy_of ? "" : `<button class="btn" type="button" data-mark="dup" data-sha="${f.sha1}" aria-pressed="${m === "dup"}">${icon("copy")} Duplicado</button>`}
        ${f.asset_id && web ? `<a class="btn" href="${esc(`${web}/photos/${f.asset_id}`)}" target="_blank" rel="noopener">${icon("external-link")} Immich</a>` : ""}
      </div>` : ""}
    </div>
  </article>`;
}

function render() {
  const d = state.data;
  const files = d.files.map((f) => ({ ...f, st: fileStatus(f, state.marks) }));
  const by = (k) => files.filter((f) => f.st === k);
  const hockey = files.filter((f) => ["todo", "ok", "probable", "trashed"].includes(f.st));
  const onImmich = by("ok").length + by("probable").length;
  const pct = hockey.length ? Math.floor((onImmich / hockey.length) * 1000) / 10 : 0;

  $("meta").innerHTML = `Escaneado ${ago(d.generated_at)} · <code>${esc(d.videos_dir)}</code> · álbum «${esc(d.album)}»`;
  $("ring").style.setProperty("--pct", pct);
  $("ring").setAttribute("aria-label", `${pct}% de los vídeos de hockey ya en Immich`);
  $("ring-pct").textContent = `${nf.format(pct)}%`;

  const size = (list) => gb(list.reduce((s, f) => s + f.size, 0));
  const kpis = [
    { label: "Ficheros en el disco", icon: "hard-drive", c: "var(--run)", value: files.length, sub: size(files) },
    { label: "En Immich", icon: "circle-check", c: "var(--ok)", value: onImmich, sub: `${by("probable").length} por nombre y duración` },
    { label: "Por subir", icon: "cloud-upload", c: "var(--run)", value: by("todo").length, sub: size(by("todo")) },
    { label: "Duplicados", icon: "copy", c: "var(--warn)", value: by("dup").length, sub: `${size(by("dup"))} · ${d.near_dupes.length} grupos a revisar` },
    { label: "No es hockey", icon: "ban", c: "var(--idle)", value: by("nothockey").length, sub: "marcados a mano" },
    { label: "Otros problemas", icon: "triangle-alert", c: "var(--bad)", value: by("novideo").length + by("trashed").length,
      sub: `${by("novideo").length} no son vídeo · ${by("trashed").length} en papelera` },
  ];
  $("kpis").innerHTML = kpis.map((k, i) =>
    `<div class="kpi" style="--c:${k.c};--i:${i}"><div class="label">${icon(k.icon)} ${k.label}</div>
     <div class="value">${nf.format(k.value)}</div><div class="sub">${esc(k.sub)}</div></div>`).join("");

  // duplicates: exact copies are moved automatically; near groups need a human to pick
  const byRel = Object.fromEntries(files.map((f) => [f.rel, f]));
  const copies = files.filter((f) => f.copy_of);
  const open = d.near_dupes.filter((g) => !g.some((r) => ["dup", "nothockey"].includes(byRel[r]?.st)));
  $("dupes-count").textContent = `${copies.length} copias exactas · ${open.length} de ${d.near_dupes.length} grupos sin revisar`;
  $("dupes-note").textContent = "Copias exactas (mismo hash): se mueven solas con «Mover duplicados». Grupos parecidos " +
    "(misma duración y mismo nombre o fecha, p. ej. reenviados por WhatsApp; un «copia» de otra duración es un recorte, no un duplicado): marca como «Duplicado» los que sobran; " +
    "suele convenir quedarse con el de más resolución.";
  $("groups").innerHTML = open.map((g) => `<div class="group"><div class="videos">${g.map((r) => card(byRel[r], byRel[r].st)).join("")}</div></div>`).join("")
    || `<p class="meta">${icon("party-popper")} Ningún grupo de posibles duplicados pendiente</p>`;

  const filters = [...Object.entries(KINDS).map(([k, v]) => [k, v.label, by(k).length]), ["all", "Todos", files.length]]
    .filter(([k, , n]) => k === "all" || n || k === state.filter);
  $("filters").innerHTML = filters.map(([k, label, n]) =>
    `<button class="btn" type="button" data-filter="${k}" aria-pressed="${state.filter === k}">${label} · ${n}</button>`).join("");

  const list = files.filter((f) => state.filter === "all" || f.st === state.filter);
  state.shown = list.slice(0, state.limit);
  $("videos").innerHTML = state.shown.map((f) => card(f, f.st)).join("") +
    (list.length > state.limit ? `<button class="btn more" type="button" data-more>${icon("chevrons-down")} Ver más (${list.length - state.limit})</button>` : "")
    || `<p class="meta">Nada en esta categoría</p>`;
  window.lucide?.createIcons();
}

async function load() {
  $("reload").classList.remove("spin"); void $("reload").offsetWidth; $("reload").classList.add("spin");
  try {
    const res = await fetch(`status.json?t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    const mr = await fetch(`marks.json?t=${Date.now()}`); // only exists once something was marked
    state.marks = mr.ok ? await mr.json() : {};
    $("error").hidden = true;
    render();
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = `No se pudo leer status.json (${e.message}). Genera el fichero con ./videos.py scan ` +
      "y sirve la carpeta con: python3 dashboard/serve.py";
    $("meta").textContent = "Sin datos";
  }
}

// ---- marks (not hockey / duplicate), saved by serve.py in marks.json
async function mark(btn) {
  const sha1 = btn.dataset.sha;
  const value = state.marks[sha1] === btn.dataset.mark ? null : btn.dataset.mark;
  btn.disabled = true;
  try {
    const res = await fetch("api/mark", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha1, mark: value }) });
    if (res.status === 405 || res.status === 501) throw new Error("abre el dashboard con: python3 dashboard/serve.py");
    const out = await res.json();
    if (!out.ok) throw new Error(out.message);
    if (value) state.marks[sha1] = value; else delete state.marks[sha1];
    render();
  } catch (e) {
    btn.disabled = false;
    alert(`No se pudo guardar: ${e.message}`);
  }
}

// ---- jobs: run videos.py from the page (serve.py), follow its log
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
  else if (polling) { polling = false; load(); } // a job just finished: it may have rewritten status.json
}

async function run(btn) {
  if (btn.dataset.confirm && !confirm(btn.dataset.confirm)) return;
  const res = await fetch("api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: btn.dataset.run }) });
  const out = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
  if (!out.ok) return alert(out.message);
  polling = true;
  poll();
}

// ---- viewer: big thumbnail + filmstrip of the videos on screen, ←/→ to move, Esc closes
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

function showVideo(rel) {
  const inGrid = state.shown.some((f) => f.rel === rel);
  const list = inGrid ? state.shown : state.data.files.filter((f) => f.rel === rel);
  const web = state.data.immich_web;
  openViewer({ title: inGrid ? KINDS[state.filter]?.label ?? "Vídeos" : "Duplicados", photos: list.map((f) => ({
    thumb: f.thumb, title: f.rel,
    sub: `${f.created ? f.created.slice(0, 16).replace("T", " ") : "sin fecha"} · ${dur(f.duration)} · ${gb(f.size)} · ${KINDS[fileStatus(f, state.marks)].label}`,
    href: f.asset_id && web ? `${web}/photos/${f.asset_id}` : null })) });
  showPhoto(list.findIndex((f) => f.rel === rel));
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
  const t = e.target.closest("[data-show],[data-mark],[data-run],[data-filter],[data-more],[data-copy]");
  if (!t) return;
  if (t.dataset.show) showVideo(t.dataset.show);
  if (t.dataset.mark) mark(t);
  if (t.dataset.run) run(t);
  if (t.dataset.filter) { state.filter = t.dataset.filter; state.limit = PAGE; render(); }
  if ("more" in t.dataset) { state.limit += PAGE; render(); }
  if (t.dataset.copy) navigator.clipboard.writeText(t.dataset.copy).then(() => {
    t.classList.add("done"); setTimeout(() => t.classList.remove("done"), 1200);
  });
});
$("reload").addEventListener("click", load);
$("cli").innerHTML = cmd("./videos.py scan") + cmd("./videos.py dupes") + cmd("./videos.py move-dupes --live") + cmd("./videos.py upload --live");
load();
poll();
