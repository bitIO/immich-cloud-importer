// Fixer dashboard: Immich photos without GPS, proposals, map, bulk apply. Data: status.json (./fixer.py scan),
// applied.json (written by serve.py). Spanish UI.
const $ = (s, el = document) => el.querySelector(s);
const nf = new Intl.NumberFormat("es-ES");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const icons = () => window.lucide?.createIcons();

const CONF = { alta: "Alta", media: "Media", baja: "Baja", remota: "Remota", ninguna: "Sin propuesta" };
const SRC = { dup: "duplicado con GPS", interp: "entre dos fotos con GPS", time: "foto cercana con GPS", album: "centro del álbum" };
const GROUP_PAGE = 30;
const NEAR = 6 * 3600, NEAR_SHOW = 48;  // "cercanas": GPS photos within ±6 h (like the proposals) of any photo of the group
const state = {
  data: null, applied: {}, byId: new Map(), sel: new Set(), groupBy: "session", conf: "all", q: "",
  gps: [], gpsT: [], simLabel: ["parecida", "parecidas"], simSrc: "parecida",
  groups: [], limit: GROUP_PAGE, last: null, pin: null, similar: [], fitNext: true,
};

// ---------- helpers ----------
const confOf = (i) => i.p?.conf || "ninguna";
const fmtDate = (t, opts = { day: "numeric", month: "short", year: "numeric" }) => new Date(t + "Z").toLocaleDateString("es-ES", { timeZone: "UTC", ...opts });
const fmtTime = (t) => t.slice(11, 16);
const fmtGap = (s) => s == null ? "" : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} días`;
const fmtPt = (p) => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
const plural = (n, one, many) => `${nf.format(n)} ${n === 1 ? one : many}`;
function km(a, b) {
  const r = Math.PI / 180, h = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function describe(p) {
  if (!p) return "Sin propuesta";
  const gap = p.gap != null ? ` · ${fmtGap(p.gap)}` : "";
  const what = p.src === "album" ? `${SRC.album} «${esc(state.data.albums[p.album] ?? "")}»` : SRC[p.src];
  return `${what}${gap}${p.place ? ` · ${esc(p.place)}` : ""}`;
}

// Coordinates from pasted text: "40.41, -3.70", Google/Apple/OSM links, "40.4° N, 3.7° W", DMS.
function parseCoords(text) {
  const s = String(text).trim();
  const ok = (lat, lon) => isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat: +lat, lon: +lon } : null;
  let m;
  if ((m = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/))) return ok(m[1], m[2]);          // Google place
  if ((m = s.match(/[?&#](?:q|ll|query|center|sll|daddr)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i))) return ok(m[1], m[2]);
  if ((m = s.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/))) return ok(m[1], m[2]);              // Google viewport
  if ((m = s.match(/[#&]map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/))) return ok(m[1], m[2]); // openstreetmap.org
  const dms = [...s.matchAll(/(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*(?:["″]|'')\s*)?([NSEWO])/gi)];
  if (dms.length === 2) {
    const v = dms.map((d) => (+d[1] + (+d[2] || 0) / 60 + (+d[3] || 0) / 3600) * (/[SWO]/i.test(d[4]) ? -1 : 1));
    return /[NS]/i.test(dms[0][4]) ? ok(v[0], v[1]) : ok(v[1], v[0]);
  }
  if ((m = s.match(/^\(?\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/))) return ok(m[1], m[2]);
  return null;
}
console.assert(parseCoords("40.4168, -3.7038")?.lon === -3.7038, "plain");
console.assert(parseCoords("https://www.google.com/maps/place/X/@40.1,-3.1,17z/data=!3d40.4168!4d-3.7038")?.lat === 40.4168, "google place");
console.assert(parseCoords("https://maps.google.com/?q=40.5,-3.5")?.lat === 40.5, "q=");
console.assert(Math.abs(parseCoords(`40°25'00.5"N 3°42'13.7"W`)?.lon + 3.70381) < 1e-4, "dms");
console.assert(parseCoords("40.4° N, 3.7° W")?.lon === -3.7, "hemisphere");
console.assert(parseCoords("Madrid") === null && parseCoords("95, 10") === null, "invalid");

// ---------- data ----------
async function load() {
  const [st, ap] = await Promise.all([
    fetch("status.json", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch("applied.json", { cache: "no-store" }).then((r) => r.ok ? r.json() : {}).catch(() => ({})),
  ]);
  state.data = st;
  state.applied = ap || {};
  state.byId = new Map((st?.items || []).map((i) => [i.id, i]));
  state.gps = st?.gps || [];
  state.gpsT = state.gps.map((g) => g[0]);
  for (const id of [...state.sel]) if (!state.byId.has(id) || state.applied[id]) state.sel.delete(id);
  $("#empty").hidden = !!st;
  render();
}
const pending = () => (state.data?.items || []).filter((i) => !state.applied[i.id]);
function visible() {
  const q = state.q.toLowerCase();
  return pending().filter((i) => (state.conf === "all" || confOf(i) === state.conf)
    && (!q || i.name.toLowerCase().includes(q) || (i.model || "").toLowerCase().includes(q)));
}

// GPS photos within ±NEAR of any item, nearest in time first: [{g, gap}]
const epoch = (t) => Date.parse(t + "Z") / 1000;
function lowerBound(arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; arr[m] < x ? lo = m + 1 : hi = m; } return lo; }
function nearby(items) {
  const found = new Map(), T = state.gpsT;
  for (const i of items) {
    const t = epoch(i.t);
    for (let k = lowerBound(T, t - NEAR); k < T.length && T[k] <= t + NEAR; k++) {
      const gap = Math.abs(T[k] - t);
      if (!(found.get(k) <= gap)) found.set(k, gap);
    }
  }
  return [...found].map(([k, gap]) => ({ g: state.gps[k], gap })).sort((a, b) => a.gap - b.gap);
}
const gpsItem = (g) => ({ id: g[3], name: g[4], t: new Date(g[0] * 1000).toISOString().slice(0, 19), lat: g[1], lon: g[2], place: state.data.places[g[5]] || null });
console.assert(lowerBound([1, 3, 3, 5], 3) === 1 && lowerBound([1, 3], 9) === 2, "lowerBound");

// ---------- grouping ----------
function groupItems(list) {
  const map = new Map();
  const add = (key, i) => (map.get(key) || map.set(key, []).get(key)).push(i);
  for (const i of list) {
    if (state.groupBy === "album") (i.albums.length ? i.albums : [-1]).forEach((a) => add(a, i));
    else add({ session: i.s, day: i.t.slice(0, 10), month: i.t.slice(0, 7), camera: i.model || "Desconocida", conf: confOf(i) }[state.groupBy], i);
  }
  let groups = [...map].map(([key, items]) => ({ key, items, label: groupLabel(key, items) }));
  const order = Object.keys(CONF);
  const sorters = {
    album: (a, b) => (a.key < 0) - (b.key < 0) || a.label.localeCompare(b.label, "es"),
    camera: (a, b) => b.items.length - a.items.length,
    conf: (a, b) => order.indexOf(a.key) - order.indexOf(b.key),
  };
  return groups.sort(sorters[state.groupBy] || ((a, b) => (a.key < b.key ? 1 : -1)));  // time: newest first
}
function groupLabel(key, items) {
  const a = items[0].t, b = items[items.length - 1].t;
  switch (state.groupBy) {
    case "session": return a.slice(0, 10) === b.slice(0, 10)
      ? `${fmtDate(a, { weekday: "short", day: "numeric", month: "short", year: "numeric" })} · ${fmtTime(a)}${fmtTime(b) !== fmtTime(a) ? `–${fmtTime(b)}` : ""}`
      : `${fmtDate(a)} → ${fmtDate(b)}`;
    case "day": return fmtDate(a, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    case "month": return fmtDate(a, { month: "long", year: "numeric" });
    case "album": return key < 0 ? "Sin álbum" : state.data.albums[key];
    case "conf": return CONF[key];
    default: return String(key);
  }
}

// ---------- render ----------
function render() {
  const d = state.data;
  if (d) {
    const left = pending().length;
    $("#meta").textContent = `Escaneado ${new Date(d.generated_at).toLocaleString("es-ES")} · ${nf.format(d.with_gps)} de ${nf.format(d.total)} elementos de Immich con GPS · ${nf.format(left)} por ubicar`;
  }
  renderKpis();
  renderConfChips();
  renderGroups();
  renderSummary();
  renderApplied();
  syncSel();
}
function renderKpis() {
  const p = pending(), c = (k) => p.filter((i) => confOf(i) === k).length;
  const k = [
    ["map-pin-off", "Sin ubicación", p.length, "pendientes", "var(--text)"],
    ["sparkles", "Propuesta alta", c("alta"), "≤ 10 min o duplicado", "var(--ok)"],
    ["sparkle", "Propuesta media", c("media"), "≤ 1 hora", "var(--run)"],
    ["circle-dashed", "Baja o remota", c("baja") + c("remota"), "≤ 6 h · ≤ 3 días", "var(--warn)"],
    ["circle-help", "Sin propuesta", c("ninguna"), "a mano o con «parecidas»", "var(--idle)"],
    ["circle-check", "Ya ubicadas", Object.keys(state.applied).length, "desde aquí", "var(--ok)"],
  ];
  $("#kpis").innerHTML = k.map(([ic, label, v, sub, color], n) => `<div class="kpi" style="--c:${color};--i:${n}">
    <div class="label"><i data-lucide="${ic}"></i>${label}</div><div class="value">${nf.format(v)}</div><div class="sub">${sub}</div></div>`).join("");
  icons();
}
function renderConfChips() {
  const p = pending();
  const chips = [["all", "Todas", p.length], ...Object.entries(CONF).map(([k, l]) => [k, l, p.filter((i) => confOf(i) === k).length])];
  $("#conf").innerHTML = `<span class="seg-label">Propuesta</span>` + chips.map(([k, l, n]) =>
    `<button class="chip" type="button" data-conf="${k}" aria-pressed="${state.conf === k}">${k !== "all" ? `<span class="dot c-${k}"></span>` : ""}${l} <small>${nf.format(n)}</small></button>`).join("");
  document.querySelectorAll("#groupby [data-group]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.group === state.groupBy));
}
function card(i) {
  const sel = state.sel.has(i.id);
  return `<div class="card" role="checkbox" tabindex="0" aria-checked="${sel}" data-id="${i.id}"
      title="${esc(i.name)} · ${fmtDate(i.t)} ${fmtTime(i.t)}${i.model ? ` · ${esc(i.model)}` : ""}&#10;${esc(describe(i.p).replace(/&[^;]+;/g, ""))}">
    <img src="thumb/${i.id}" alt="" loading="lazy" decoding="async" draggable="false">
    <span class="dot c-${confOf(i)}"></span>${i.type === "VIDEO" ? `<i data-lucide="video" class="kind"></i>` : ""}
    <span class="check" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></svg></span>
    <button class="zoom" type="button" data-zoom="${i.id}" tabindex="-1" aria-label="Ver en grande" title="Ver en grande (o doble clic / Enter)"><i data-lucide="maximize-2"></i></button>
  </div>`;
}
function renderGroups() {
  state.groups = groupItems(visible());
  const shown = state.groups.slice(0, state.limit);
  const box = $("#groups");
  box.querySelectorAll(".group, .empty").forEach((e) => e.remove());
  box.insertAdjacentHTML("beforeend", shown.length ? shown.map((g, n) => {
    const props = g.items.filter((i) => i.p).length;
    const bar = Object.keys(CONF).map((k) => [k, g.items.filter((i) => confOf(i) === k).length]).filter(([, v]) => v)
      .map(([k, v]) => `<span class="c-${k}" style="flex:${v}" title="${CONF[k]}: ${v}"></span>`).join("");
    return `<section class="group" style="--i:${Math.min(n, 12)}" data-g="${n}">
      <header>
        <label class="gcheck"><input type="checkbox" data-gsel="${n}" aria-label="Seleccionar el grupo ${esc(g.label)}"><span></span></label>
        <h3>${esc(g.label)}</h3><span class="count">${plural(g.items.length, "foto", "fotos")}</span>
        ${(g.near = nearby(g.items)).length ? `<button class="near-link" type="button" data-near="${n}" title="Fotos con GPS hechas a menos de 6 h de alguna de este grupo"><i data-lucide="map-pinned"></i> ${plural(g.near.length, "cercana", "cercanas")} con GPS</button>` : ""}
        <span class="confbar" aria-hidden="true">${bar}</span>
        ${props ? `<button class="btn small" type="button" data-gaccept="${n}"><i data-lucide="sparkles"></i> Usar sus propuestas (${props})</button>` : ""}
      </header>
      <div class="grid">${g.items.map(card).join("")}</div>
    </section>`;
  }).join("") : `<p class="empty">${state.data ? "Nada por aquí con estos filtros 🎉" : ""}</p>`);
  $("#more").hidden = state.groups.length <= state.limit;
  $("#more").innerHTML = `<i data-lucide="chevrons-down"></i> Ver más grupos (${nf.format(state.groups.length - state.limit)} más)`;
  icons();
}
// Only state changes, no re-render: cards, group checkboxes, bars, map markers
function syncSel() {
  const n = state.sel.size;
  document.querySelectorAll("#groups .card").forEach((c) => c.setAttribute("aria-checked", state.sel.has(c.dataset.id)));
  document.querySelectorAll("#groups [data-gsel]").forEach((cb) => {
    const items = state.groups[+cb.dataset.gsel]?.items || [];
    const k = items.filter((i) => state.sel.has(i.id)).length;
    cb.checked = k > 0 && k === items.length;
    cb.indeterminate = k > 0 && k < items.length;
    cb.closest(".group").classList.toggle("has-sel", k > 0);
  });
  const props = selected().filter((i) => i.p).length;
  $("#selbar").classList.toggle("on", n > 0);
  $("#sel-count").textContent = plural(n, "seleccionada", "seleccionadas");
  $("#sel-accept").innerHTML = `<i data-lucide="sparkles"></i> Usar sus propuestas (${nf.format(props)})`;
  $("#sel-accept").disabled = !props;
  $("#sel-pin").disabled = !n;
  $("#sel-similar").disabled = !n;
  $("#pin-apply").disabled = !n || !state.pin;
  $("#pin-apply").innerHTML = `<i data-lucide="map-pin-check"></i> Poner el pin en ${plural(n, "seleccionada", "seleccionadas")}`;
  icons();
  drawSelection();
}
const selected = () => [...state.sel].map((id) => state.byId.get(id)).filter(Boolean);

// ---------- selection ----------
function setSel(ids, on) {
  for (const id of ids) on ? state.sel.add(id) : state.sel.delete(id);
  state.similar = [];
  state.fitNext = true;
  syncSel();
}
const visibleIds = () => [...document.querySelectorAll("#groups .card")].map((c) => c.dataset.id);

$("#groups").addEventListener("change", (e) => {
  const n = e.target.dataset.gsel;
  if (n != null) setSel(state.groups[+n].items.map((i) => i.id), e.target.checked);
});
$("#groups").addEventListener("click", (e) => {
  const z = e.target.closest("[data-zoom]");
  if (z) return openViewer(z.dataset.zoom);
  const nb = e.target.closest("[data-near]");
  if (nb) return openNear(state.groups[+nb.dataset.near]);
  const b = e.target.closest("[data-gaccept]");
  if (b) acceptProposals(state.groups[+b.dataset.gaccept].items);
});
$("#groups").addEventListener("dblclick", (e) => {
  const c = e.target.closest(".card");
  if (c) openViewer(c.dataset.id);
});
$("#groups").addEventListener("keydown", (e) => {
  const c = e.target.closest(".card");
  if (!c) return;
  if (e.key === " ") { e.preventDefault(); clickCard(c.dataset.id, e.shiftKey); }
  if (e.key === "Enter") openViewer(c.dataset.id);
});
function clickCard(id, range) {
  if (range && state.last) {
    const ids = visibleIds(), a = ids.indexOf(state.last), b = ids.indexOf(id);
    if (a >= 0 && b >= 0) return setSel(ids.slice(Math.min(a, b), Math.max(a, b) + 1), true);
  }
  state.last = id;
  setSel([id], !state.sel.has(id));
}

// Drag to select: a rectangle over the cards adds them (⌥ removes). A press without movement is a click.
(() => {
  const box = $("#groups"), mq = $("#marquee");
  let drag = null;
  const point = (e) => { const r = box.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button, input, label, a")) return;
    drag = { start: point(e), cur: point(e), id: e.target.closest(".card")?.dataset.id, shift: e.shiftKey, alt: e.altKey, moved: false, pid: e.pointerId, y: e.clientY };
  });
  box.addEventListener("pointermove", (e) => {
    if (!drag) return;
    drag.cur = point(e); drag.y = e.clientY;
    if (!drag.moved && Math.hypot(drag.cur.x - drag.start.x, drag.cur.y - drag.start.y) < 6) return;
    if (!drag.moved) {
      drag.moved = true;
      box.setPointerCapture(drag.pid);
      const r0 = box.getBoundingClientRect();
      drag.base = new Set(state.sel);
      drag.cards = [...box.querySelectorAll(".card")].map((c) => {
        const r = c.getBoundingClientRect();
        return { id: c.dataset.id, x1: r.left - r0.left, y1: r.top - r0.top, x2: r.right - r0.left, y2: r.bottom - r0.top };
      });
      mq.hidden = false;
      document.body.classList.add("dragging");
      requestAnimationFrame(tick);
    }
  });
  function tick() {
    if (!drag?.moved) return;
    const edge = 70, v = drag.y < edge ? -(edge - drag.y) / 3 : drag.y > innerHeight - edge ? (drag.y - innerHeight + edge) / 3 : 0;
    if (v) { scrollBy(0, v); drag.cur.y += v; }  // auto-scroll while dragging near the window edge
    const x1 = Math.min(drag.start.x, drag.cur.x), x2 = Math.max(drag.start.x, drag.cur.x);
    const y1 = Math.min(drag.start.y, drag.cur.y), y2 = Math.max(drag.start.y, drag.cur.y);
    Object.assign(mq.style, { left: `${x1}px`, top: `${y1}px`, width: `${x2 - x1}px`, height: `${y2 - y1}px` });
    mq.classList.toggle("minus", drag.alt);
    const hits = drag.cards.filter((c) => c.x1 < x2 && c.x2 > x1 && c.y1 < y2 && c.y2 > y1).map((c) => c.id);
    const next = new Set(drag.base);
    hits.forEach((id) => drag.alt ? next.delete(id) : next.add(id));
    if (next.size !== state.sel.size || hits.some((id) => !state.sel.has(id) !== drag.alt)) {
      state.sel = next;
      document.querySelectorAll("#groups .card").forEach((c) => c.setAttribute("aria-checked", next.has(c.dataset.id)));
      $("#sel-count").textContent = plural(next.size, "seleccionada", "seleccionadas");
      $("#selbar").classList.toggle("on", next.size > 0);
    }
    requestAnimationFrame(tick);
  }
  const end = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    mq.hidden = true;
    document.body.classList.remove("dragging");
    if (d.moved) { state.fitNext = true; state.similar = []; syncSel(); }
    else if (d.id && e.type === "pointerup") clickCard(d.id, d.shift);
  };
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);
})();

$("#sel-clear").addEventListener("click", () => setSel([...state.sel], false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !document.querySelector("dialog[open]") && state.sel.size && !e.target.closest("input")) setSel([...state.sel], false);
});

// ---------- map ----------
const COLORS = { alta: "#3fc98a", media: "#5aa9ff", baja: "#f2b84b", remota: "#b48cff", ninguna: "#6b778c" };
let map, selLayer, simLayer, pinMarker;
function initMap() {
  map = L.map("map", { worldCopyJump: true, zoomControl: true }).setView([40.2, -3.7], 5);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  selLayer = L.layerGroup().addTo(map);
  simLayer = L.layerGroup().addTo(map);
  map.on("click", (e) => setPin({ lat: e.latlng.lat, lon: e.latlng.lng }));
  // redrawing would close an open popup (opening one may pan the map)
  let popup = false;
  map.on("popupopen", () => { popup = true; }).on("popupclose", () => { popup = false; });
  map.on("moveend", () => { if (state.simSrc === "zona" && state.similar.length && !popup) areaPhotos(true); });
  map.on("popupopen", (e) => {
    e.popup.getElement().querySelectorAll("[data-use]").forEach((b) => b.addEventListener("click", () => {
      const [lat, lon] = b.dataset.use.split(",").map(Number);
      setPin({ lat, lon }, { src: b.dataset.src || "pin", label: b.dataset.label, ask: true });
      map.closePopup();
    }));
    e.popup.getElement().querySelectorAll("[data-zoom]").forEach((b) => b.addEventListener("click", () => openViewer(b.dataset.zoom)));
  });
}
// Proposal markers for the selection, merged by place (~10 m)
function drawSelection() {
  if (!map) return;
  selLayer.clearLayers();
  simLayer.clearLayers();
  const spots = new Map();
  const sel = selected();
  for (const i of sel) {
    if (!i.p) continue;
    const k = `${i.p.lat.toFixed(4)},${i.p.lon.toFixed(4)}`;
    const s = spots.get(k) || spots.set(k, { lat: i.p.lat, lon: i.p.lon, items: [] }).get(k);
    s.items.push(i);
  }
  const order = Object.keys(CONF), pts = [];
  for (const s of [...spots.values()].slice(0, 3000)) {
    const best = s.items.map(confOf).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
    const n = s.items.length;
    const m = L.marker([s.lat, s.lon], { icon: L.divIcon({ className: "", html: `<span class="mk" style="--c:${COLORS[best]}">${n > 1 ? n : ""}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) });
    const sample = s.items.slice(0, 6).map((i) => `<img src="thumb/${i.id}" alt="">`).join("");
    m.bindPopup(`<div class="pop"><div class="pop-thumbs">${sample}</div><b>${plural(n, "foto", "fotos")}</b> · ${CONF[best]}<br>
      <small>${describe(s.items[0].p)}</small><br><button class="btn small" type="button" data-use="${s.lat},${s.lon}" data-src="propuesta" data-label="propuesta de ${plural(n, "foto", "fotos")}${s.items[0].p.place ? ` · ${esc(s.items[0].p.place)}` : ""}">Usar esta ubicación</button></div>`);
    selLayer.addLayer(m);
    pts.push([s.lat, s.lon]);
  }
  for (const a of state.similar) {
    const m = L.marker([a.lat, a.lon], { icon: L.divIcon({ className: "", html: `<span class="mk-photo"><img src="thumb/${a.id}" alt=""></span>`, iconSize: [40, 40], iconAnchor: [20, 20] }) });
    keep(a, state.simSrc);
    m.bindPopup(`<div class="pop"><img class="pop-big" src="thumb/${a.id}" alt=""><b>${esc(a.name)}</b><br><small>${fmtDate(a.t)} · ${esc(a.place || fmtPt(a))}</small>
      <div class="btn-row"><button class="btn small" type="button" data-use="${a.lat},${a.lon}" data-src="${state.simSrc}" data-label="${esc(gpsLabel(a))}">Usar esta ubicación</button>
      <button class="btn small" type="button" data-zoom="${a.id}">Ver en grande</button></div></div>`);
    simLayer.addLayer(m);
    pts.push([a.lat, a.lon]);
  }
  const none = sel.filter((i) => !i.p).length;
  $("#legend").innerHTML = Object.keys(CONF).filter((k) => k !== "ninguna").map((k) => `<span><span class="dot c-${k}"></span>${CONF[k]}</span>`).join("")
    + (state.similar.length ? `<span><span class="dot c-sim"></span>${plural(state.similar.length, ...state.simLabel)} con GPS</span>` : "")
    + (none ? `<span class="muted">${plural(none, "seleccionada", "seleccionadas")} sin propuesta</span>` : "");
  if (state.fitNext && pts.length) map.flyToBounds(L.latLngBounds(pts).pad(0.3), { maxZoom: 15, duration: 0.8 });
  state.fitNext = false;
}
// src/label say where the location comes from (shown in the confirmation, recorded in applied.json)
function setPin(pt, { ask = false, fly = false, src = "pin", label = null } = {}) {
  state.pin = { ...pt, src, label };
  const icon = L.divIcon({ className: "", html: `<span class="pin-icon"><span class="pulse"></span><svg viewBox="0 0 24 32"><path d="M12 31C4 21 1 16 1 11a11 11 0 0 1 22 0c0 5-3 10-11 20z"/><circle cx="12" cy="11" r="4"/></svg></span>`, iconSize: [30, 40], iconAnchor: [15, 39] });
  if (!pinMarker) {
    pinMarker = L.marker([pt.lat, pt.lon], { icon, draggable: true, zIndexOffset: 1000, keyboard: true, title: "Pin: arrástralo para ajustar" }).addTo(map);
    pinMarker.on("dragend", () => { const ll = pinMarker.getLatLng(); setPin({ lat: ll.lat, lon: ll.lng }); });
  } else pinMarker.setLatLng([pt.lat, pt.lon]).setIcon(icon);
  if (fly) map.flyTo([pt.lat, pt.lon], Math.max(map.getZoom(), 15), { duration: 0.8 });
  $("#pin-coords").textContent = fmtPt(pt);
  $("#pin-copy").disabled = false;
  $("#pinbar").classList.remove("bump"); void $("#pinbar").offsetWidth; $("#pinbar").classList.add("bump");
  syncSel();
  if (ask && state.sel.size) applyPin();
  else if (ask) toast("Pin puesto: selecciona fotos para ponerles esta ubicación");
}

// "Fotos de la zona": GPS photos inside the visible map, nearest to the pin (or the map centre) first.
// While shown they follow the map: pan or zoom out to see other ones.
const AREA_MAX = 200;
function areaPhotos(quiet = false) {
  const b = map.getBounds(), m = map.getCenter(), c = state.pin || { lat: m.lat, lon: m.lng };
  const d = (g) => km(c, { lat: g[1], lon: g[2] });
  const inView = state.gps.filter((g) => b.contains([g[1], g[2]])).sort((x, y) => d(x) - d(y));
  state.similar = inView.slice(0, AREA_MAX).map(gpsItem);
  state.simLabel = ["foto de la zona", "fotos de la zona"]; state.simSrc = "zona";
  state.fitNext = false;
  drawSelection();
  if (quiet) return;
  toast(!inView.length ? "Ninguna foto con GPS en esta zona: aleja el mapa"
    : inView.length > AREA_MAX ? `${nf.format(inView.length)} fotos con GPS en la zona: muestro las ${AREA_MAX} más cercanas al ${state.pin ? "pin" : "centro"}. Acerca el mapa para afinar`
    : `${plural(inView.length, "foto", "fotos")} con GPS en la zona: pulsa una para ver o usar su ubicación`);
}
$("#pin-area").addEventListener("click", () => areaPhotos());

// Paste coordinates/link -> pin + ask; Enter: coordinates or a place search (Nominatim, OSM)
$("#where").addEventListener("paste", (e) => {
  const pt = parseCoords(e.clipboardData.getData("text"));
  if (pt) setTimeout(() => setPin(pt, { ask: true, fly: true }));
});
$("#where-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#where").value.trim(), out = $("#where-results");
  if (!text) return;
  const pt = parseCoords(text);
  if (pt) { out.hidden = true; return setPin(pt, { ask: true, fly: true }); }
  out.hidden = false;
  out.innerHTML = `<li class="muted">Buscando…</li>`;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=es&q=${encodeURIComponent(text)}`);
    const res = await r.json();
    out.innerHTML = res.length ? res.map((p) => `<li><button type="button" data-lat="${+p.lat}" data-lon="${+p.lon}" data-bbox="${esc((p.boundingbox || []).join(","))}">
      <b>${esc(p.name || p.display_name.split(",")[0])}</b><small>${esc(p.display_name)}</small></button></li>`).join("") : `<li class="muted">Sin resultados</li>`;
  } catch { out.innerHTML = `<li class="muted">No se pudo buscar (¿sin internet?)</li>`; }
});
$("#where-results").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-lat]");
  if (!b) return;
  $("#where-results").hidden = true;
  const bb = b.dataset.bbox.split(",").map(Number);
  if (bb.length === 4 && bb.every(isFinite)) map.flyToBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 17, duration: 0.8 });
  setPin({ lat: +b.dataset.lat, lon: +b.dataset.lon });
});
document.addEventListener("click", (e) => { if (!e.target.closest("#where-form")) $("#where-results").hidden = true; });
$("#pin-copy").addEventListener("click", () => navigator.clipboard?.writeText(fmtPt(state.pin)).then(() => toast("Coordenadas copiadas")));
$("#pin-apply").addEventListener("click", () => applyPin());
$("#sel-pin").addEventListener("click", () => applyPin());
$("#sel-accept").addEventListener("click", () => acceptProposals(selected()));
$("#sel-similar").addEventListener("click", () => {
  // with several selected, use the last clicked one (or the first)
  const id = state.sel.has(state.last) ? state.last : [...state.sel][0];
  if (state.sel.size > 1) toast(`Buscando parecidas a ${state.byId.get(id)?.name || "una de ellas"}`);
  findSimilar(id);
});

async function findSimilar(id) {
  const b = $("#sel-similar");
  b.classList.add("busy");
  try {
    const r = await fetch(`api/similar/${id}`).then((r) => r.json());
    if (!r.ok) throw new Error(r.message);
    state.similar = r.items;
    state.simLabel = ["parecida", "parecidas"]; state.simSrc = "parecida";
    state.fitNext = true;
    drawSelection();
    toast(r.items.length ? `${plural(r.items.length, "foto parecida", "fotos parecidas")} con GPS en el mapa` : "Ninguna foto parecida tiene GPS");
  } catch (err) { toast(`No se pudo buscar: ${err.message}`, true); }
  b.classList.remove("busy");
}

// ---------- nearby photos popup ----------
function openNear(group) {
  // the nearby photos are clues for this group: if none of it is selected, select it (and only it)
  if (!group.items.some((i) => state.sel.has(i.id))) { state.sel.clear(); setSel(group.items.map((i) => i.id), true); }
  const near = group.near, shown = near.slice(0, NEAR_SHOW), dlg = $("#near");
  $("#near-title").textContent = `${plural(near.length, "foto cercana", "fotos cercanas")} con GPS · ${group.label}`;
  $("#near-sub").textContent = near.length > NEAR_SHOW
    ? `Muestro las ${NEAR_SHOW} más próximas en el tiempo. «Ver en el mapa» las pone todas (hasta 300).`
    : "Hechas a menos de 6 h de alguna foto del grupo, de cualquier cámara; las más próximas primero.";
  $("#near-grid").innerHTML = shown.map(({ g, gap }, n) => {
    const a = keep(gpsItem(g), "cercana");
    return `<div class="near-card" style="--i:${Math.min(n, 24)}"><button class="near-use" type="button" data-use="${a.lat},${a.lon}" data-label="${esc(gpsLabel(a))}" title="${esc(a.name)}: usar su ubicación">
      <img src="thumb/${a.id}" alt="" loading="lazy"><span><b>${fmtTime(a.t)}</b> · ${fmtGap(gap)}</span><small>${esc(a.place || fmtPt(a))}</small></button>
      <button class="zoom" type="button" data-zoom="${a.id}" aria-label="Ver ${esc(a.name)} en grande" title="Ver en grande"><i data-lucide="maximize-2"></i></button></div>`;
  }).join("");
  dlg.near = near;
  icons();
  dlg.showModal();
}
$("#near-grid").addEventListener("click", (e) => {
  const z = e.target.closest("[data-zoom]");
  if (z) return openViewer(z.dataset.zoom);
  const b = e.target.closest("[data-use]");
  if (!b) return;
  const [lat, lon] = b.dataset.use.split(",").map(Number);
  $("#near").close();
  setPin({ lat, lon }, { fly: true, ask: true, src: "cercana", label: b.dataset.label });
});
$("#near-map").addEventListener("click", () => {
  const dlg = $("#near");
  state.similar = dlg.near.slice(0, 300).map(({ g }) => gpsItem(g));
  state.simLabel = ["cercana", "cercanas"]; state.simSrc = "cercana";
  state.fitNext = true;
  dlg.close();
  drawSelection();
});
$("#near").addEventListener("click", (e) => { if (e.target.id === "near") $("#near").close(); });

// ---------- confirm + apply ----------
function ask({ title, steps, ok, anim }) {
  const dlg = $("#confirm");
  $("#confirm-title").textContent = title;
  $("#confirm-steps").innerHTML = steps.map((s, n) => `<li style="--i:${n}">${s}</li>`).join("");
  $("#confirm-ok").textContent = ok;
  $("#confirm-anim").setAttribute("class", `anim ${anim}`);
  dlg.returnValue = "";
  dlg.showModal();
  $("#confirm-ok").focus();
  return new Promise((res) => dlg.addEventListener("close", () => res(dlg.returnValue === "ok"), { once: true }));
}
const liveCount = (list) => list.filter((i) => i.live).length;
async function applyPin() {
  const list = selected(), pt = state.pin;
  if (!list.length) return;
  if (!pt) { toast("Primero pon el pin: haz clic en el mapa, busca un lugar o pega coordenadas"); $("#where").focus(); return; }
  const far = list.filter((i) => i.p && km(i.p, pt) > 1).length, live = liveCount(list);
  const thumbs = list.slice(0, 10).map((i) => `<img src="thumb/${i.id}" alt="" title="${esc(i.name)}">`).join("") + (list.length > 10 ? `<span>+${nf.format(list.length - 10)}</span>` : "");
  const from = { pin: "el pin que has puesto", propuesta: "una propuesta", parecida: "una foto parecida", cercana: "una foto cercana", zona: "una foto de la zona" }[pt.src] || "el pin";
  const steps = [
    `<span class="thumbs">${thumbs}</span>`,
    `Ubicación de ${from}${pt.label ? `: <b>${esc(pt.label)}</b>` : ""}.`,
    `<b>${plural(list.length, "foto o vídeo pasa", "fotos y vídeos pasan")}</b> a <code>${fmtPt(pt)}</code>${live ? ` (y ${plural(live, "vídeo", "vídeos")} de sus Live Photos)` : ""}.`,
    far ? `⚠️ ${plural(far, "tenía", "tenían")} una propuesta a más de 1 km de ahí.` : null,
    `Immich guarda la ubicación (base de datos y sidecar <code>.xmp</code>); el fichero original no se toca.`,
    `Pasan a «Aplicadas». Quitar una ubicación no se puede desde aquí, pero sí cambiarla por otra.`,
  ].filter(Boolean);
  if (await ask({ title: `¿Poner el pin en ${plural(list.length, "elemento", "elementos")}?`, steps, ok: "Poner esta ubicación", anim: "pin" }))
    send(list.map((i) => ({ id: i.id, lat: pt.lat, lon: pt.lon })), pt.src);
}
async function acceptProposals(items) {
  const list = items.filter((i) => i.p && !state.applied[i.id]);
  if (!list.length) return toast("Ninguna tiene propuesta");
  const c = (k) => list.filter((i) => i.p.conf === k).length, places = new Set(list.map((i) => `${i.p.lat},${i.p.lon}`)).size;
  const counts = ["alta", "media", "baja", "remota"].filter(c).map((k) => `${nf.format(c(k))} ${CONF[k].toLowerCase()}`).join(" · ");
  const steps = [
    `<b>${plural(list.length, "elemento recibe", "elementos reciben")} su propia propuesta</b> (${plural(places, "ubicación distinta", "ubicaciones distintas")}).`,
    `Confianza: ${counts}.`,
    c("baja") + c("remota") ? `⚠️ Las bajas y remotas vienen de fotos a horas o días de distancia: revísalas en el mapa antes.` : null,
    `Immich guarda la ubicación (base de datos y sidecar <code>.xmp</code>); el fichero original no se toca.`,
    `Pasan a «Aplicadas». Quitar una ubicación no se puede desde aquí, pero sí cambiarla por otra.`,
  ].filter(Boolean);
  if (await ask({ title: `¿Usar ${list.length === 1 ? "su propuesta" : `sus ${nf.format(list.length)} propuestas`}?`, steps, ok: "Usar las propuestas", anim: "spread" }))
    send(list.map((i) => ({ id: i.id, lat: i.p.lat, lon: i.p.lon })), "propuesta");
}
async function send(items, src) {
  document.body.classList.add("saving");
  let r;
  try {
    r = await fetch("api/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items, src }) }).then((r) => r.json());
  } catch (err) { r = { ok: false, message: err.message, done: 0 }; }
  document.body.classList.remove("saving");
  toast(r.ok ? `✓ ${r.message}` : `${r.message}${r.errors?.length ? `: ${r.errors[0]}` : ""}`, !r.ok);
  if (!r.done) return;
  // leave animation on the cards that were applied, then reload from disk (applied.json is the truth)
  const ids = new Set(items.map((i) => i.id));
  state.similar = [];
  document.querySelectorAll("#groups .card").forEach((c) => ids.has(c.dataset.id) && c.classList.add("leaving"));
  ids.forEach((id) => state.sel.delete(id));
  setTimeout(load, 450);
}

// ---------- viewer ----------
// Photos with GPS shown as clues (nearby, similar), so the viewer can open them too
const clues = new Map();
const keep = (a, src) => (clues.set(a.id, { ...a, src }), a);
const gpsLabel = (a) => `${a.name} · ${fmtDate(a.t)} ${fmtTime(a.t)}${a.place ? ` · ${a.place}` : ""}`;
const immichLink = (id) => `<a class="btn" href="${esc(state.data.immich_url)}/photos/${id}" target="_blank" rel="noopener"><i data-lucide="external-link"></i> Abrir en Immich</a>`;
function openViewer(id) {
  const i = state.byId.get(id), d = state.data, c = !i && clues.get(id);
  if (!i && !c) return;
  $("#viewer-img").src = `preview/${id}`;
  $("#viewer").dataset.id = id;
  if (c) {
    $("#viewer-title").textContent = c.name;
    $("#viewer-meta").innerHTML = `
      <dt>Fecha</dt><dd>${fmtDate(c.t, { weekday: "long", day: "numeric", month: "long", year: "numeric" })} · ${fmtTime(c.t)}</dd>
      <dt>Ubicación (tiene GPS)</dt><dd>${c.place ? `${esc(c.place)}<br>` : ""}<code>${fmtPt(c)}</code></dd>`;
    $("#viewer-actions").innerHTML = `
      <button class="btn go" type="button" data-v="use"><i data-lucide="map-pin-check"></i> Usar su ubicación</button>
      ${immichLink(id)}`;
    icons();
    return $("#viewer").showModal();
  }
  $("#viewer-title").textContent = i.name;
  const albums = i.albums.map((a) => d.albums[a]).join(", ");
  const ref = i.p?.ref ? `<img class="ref" src="thumb/${i.p.ref}" alt="Foto con GPS usada para la propuesta">` : "";
  $("#viewer-meta").innerHTML = `
    <dt>Fecha</dt><dd>${fmtDate(i.t, { weekday: "long", day: "numeric", month: "long", year: "numeric" })} · ${fmtTime(i.t)}</dd>
    <dt>Cámara</dt><dd>${esc([i.make, i.model].filter(Boolean).join(" ") || "Desconocida")}</dd>
    ${albums ? `<dt>Álbumes</dt><dd>${esc(albums)}</dd>` : ""}
    <dt>Propuesta</dt><dd><span class="dot c-${confOf(i)}"></span> ${CONF[confOf(i)]}${i.p ? ` · ${describe(i.p)}<br><code>${fmtPt(i.p)}</code>` : ""}${ref}</dd>`;
  $("#viewer-actions").innerHTML = `
    <button class="btn" type="button" data-v="select"><i data-lucide="${state.sel.has(id) ? "square-minus" : "square-check"}"></i> ${state.sel.has(id) ? "Quitar de la selección" : "Seleccionar"}</button>
    <button class="btn" type="button" data-v="similar"><i data-lucide="scan-eye"></i> Solo esta + parecidas</button>
    ${i.p ? `<button class="btn go" type="button" data-v="accept"><i data-lucide="sparkles"></i> Usar su propuesta</button>` : ""}
    ${immichLink(id)}`;
  icons();
  $("#viewer").showModal();
}
$("#viewer-actions").addEventListener("click", (e) => {
  const v = e.target.closest("[data-v]")?.dataset.v, id = $("#viewer").dataset.id;
  if (!v) return;
  $("#viewer").close();
  if (v === "select") setSel([id], !state.sel.has(id));
  if (v === "similar") { setSel([...state.sel], false); setSel([id], true); findSimilar(id); }
  if (v === "accept") acceptProposals([state.byId.get(id)]);
  if (v === "use") {
    const c = clues.get(id);
    if ($("#near").open) $("#near").close();
    map.closePopup();
    setPin({ lat: c.lat, lon: c.lon }, { fly: true, ask: true, src: c.src, label: gpsLabel(c) });
  }
});
$("#viewer").addEventListener("click", (e) => { if (e.target.id === "viewer") $("#viewer").close(); });

// ---------- summary / applied ----------
function renderSummary() {
  const p = pending();
  const table = (rows, head) => `<table><thead><tr><th>${head}</th><th>Sin GPS</th>${Object.keys(CONF).map((k) => `<th><span class="dot c-${k}" title="${CONF[k]}"></span></th>`).join("")}<th>Reparto</th></tr></thead><tbody>${
    rows.map(([k, list]) => {
      const c = Object.keys(CONF).map((x) => list.filter((i) => confOf(i) === x).length);
      return `<tr><td>${esc(k)}</td><td>${nf.format(list.length)}</td>${c.map((v) => `<td>${v ? nf.format(v) : ""}</td>`).join("")}
        <td><span class="confbar wide">${c.map((v, n) => v ? `<span class="c-${Object.keys(CONF)[n]}" style="flex:${v}"></span>` : "").join("")}</span></td></tr>`;
    }).join("")}</tbody></table>`;
  const by = (f) => { const m = new Map(); p.forEach((i) => (m.get(f(i)) || m.set(f(i), []).get(f(i))).push(i)); return [...m]; };
  $("#by-year").innerHTML = table(by((i) => i.t.slice(0, 4)).sort((a, b) => b[0].localeCompare(a[0])), "Año");
  $("#by-camera").innerHTML = table(by((i) => i.model || "Desconocida").sort((a, b) => b[1].length - a[1].length).slice(0, 20), "Cámara");
}
function renderApplied() {
  const list = Object.entries(state.applied).sort((a, b) => b[1].at.localeCompare(a[1].at));
  const src = { pin: "pin", propuesta: "propuesta", parecida: "foto parecida", cercana: "foto cercana", zona: "foto de la zona" };
  $("#applied").innerHTML = list.length ? `<div class="applied-grid">${list.slice(0, 600).map(([id, a]) => `
    <a class="applied" href="${esc(state.data?.immich_url || "")}/photos/${id}" target="_blank" rel="noopener" title="${esc(a.name)}">
      <img src="thumb/${id}" alt="" loading="lazy"><span><b>${esc(a.name)}</b><small>${fmtPt(a)} · ${src[a.src] || a.src}</small><small>${new Date(a.at).toLocaleString("es-ES")}</small></span>
    </a>`).join("")}</div>${list.length > 600 ? `<p class="meta">Y ${nf.format(list.length - 600)} más.</p>` : ""}`
    : `<p class="meta">Todavía no has aplicado ninguna ubicación.</p>`;
}

// ---------- tools ----------
let polling = null;
async function poll() {
  const s = await fetch("api/job").then((r) => r.json()).catch(() => null);
  if (!s) return;
  $("#log").textContent = s.log || "";
  $("#log").scrollTop = $("#log").scrollHeight;
  $("#run-scan").disabled = s.running;
  if (s.running) polling = setTimeout(poll, 1000);
  else if (polling) { polling = null; if (s.rc === 0) { toast("Escaneo terminado"); load(); } }
}
$("#run-scan").addEventListener("click", async () => {
  const r = await fetch("api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: "scan" }) }).then((r) => r.json());
  if (!r.ok) return toast(r.message, true);
  polling = true;
  poll();
});

// ---------- tabs, toolbar, misc ----------
function showTab(name, focus) {
  document.querySelectorAll(".tab").forEach((t) => {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
    $(`#${t.getAttribute("aria-controls")}`).hidden = !on;
  });
  history.replaceState(null, "", `#${name}`);
  if (name === "locate") setTimeout(() => map?.invalidateSize(), 0);
  if (name === "tools") poll();
}
document.querySelector(".tabs").addEventListener("click", (e) => { const t = e.target.closest(".tab"); if (t) showTab(t.dataset.tab); });
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  const tabs = [...document.querySelectorAll(".tab")], n = tabs.indexOf(document.activeElement);
  if (n < 0 || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  showTab(tabs[(n + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length].dataset.tab, true);
});
$("#groupby").addEventListener("click", (e) => {
  const b = e.target.closest("[data-group]");
  if (!b) return;
  state.groupBy = b.dataset.group; state.limit = GROUP_PAGE;
  renderConfChips(); renderGroups(); syncSel();
});
$("#conf").addEventListener("click", (e) => {
  const b = e.target.closest("[data-conf]");
  if (!b) return;
  state.conf = b.dataset.conf; state.limit = GROUP_PAGE;
  renderConfChips(); renderGroups(); syncSel();
});
let searchTimer;
$("#search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.q = e.target.value.trim(); state.limit = GROUP_PAGE; renderGroups(); syncSel(); }, 150);
});
$("#more").addEventListener("click", () => { state.limit += GROUP_PAGE; renderGroups(); syncSel(); });
$("#reload").addEventListener("click", (e) => { e.currentTarget.classList.remove("spin"); void e.currentTarget.offsetWidth; e.currentTarget.classList.add("spin"); load(); });
function toast(msg, bad) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("bad", !!bad);
  t.classList.remove("on"); void t.offsetWidth; t.classList.add("on");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("on"), 3500);
}

initMap();
showTab(["locate", "summary", "applied", "tools"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "locate");
load();
