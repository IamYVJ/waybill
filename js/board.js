// ============================================================================
// board.js — The SVG board: routes cut into car rectangles, stations with
// haloed labels, pan/zoom, and keyboard access. Pure view: it knows a map and
// whatever state you hand to update(); it imports no engine.
//
//   const board = createBoard(container, map, { onRouteClick, onRouteHover, seatNames });
//   board.update({ ownership, closed, selectable, selectedRouteId, highlightStations,
//                  previewPathRouteIds, showLengths });
//
// Geometry is built once per map (polyline per route, doubles offset, cars laid
// along arc length). update() only toggles classes/attributes, so it is cheap
// to call on every state frame.
// ============================================================================

import { el } from './util.js';
import { COLOUR_INFO } from './rules.js';
import { svgEl, ensurePatternDefs, patternId, seatMark, kindGlyph } from './cards.js';

const CAR_H = 11;        // car thickness
const CAR_GAP = 3;       // gap between cars along a route
const END_INSET = 11;    // clear space at each station (radius 7 + breathing room)
const DOUBLE_OFFSET = 7; // each member of a double sits +-7 off the centre line
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const DRAG_PX = 5;

const LABEL_POS = {
  n: { anchor: 'middle', dx: 0, dy: -14 }, s: { anchor: 'middle', dx: 0, dy: 15 },
  e: { anchor: 'start', dx: 12, dy: 0 }, w: { anchor: 'end', dx: -12, dy: 0 },
  ne: { anchor: 'start', dx: 10, dy: -11 }, nw: { anchor: 'end', dx: -10, dy: -11 },
  se: { anchor: 'start', dx: 10, dy: 12 }, sw: { anchor: 'end', dx: -10, dy: 12 },
};

const reducedMotion = () => !!(globalThis.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);

// --- Geometry -----------------------------------------------------------------
function offsetPoints(pts, d) {
  if (!d) return pts.map((p) => [p[0], p[1]]);
  const normals = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0], dy = pts[i + 1][1] - pts[i][1];
    const len = Math.hypot(dx, dy) || 1;
    normals.push([-dy / len, dx / len]);
  }
  return pts.map((p, i) => {
    const a = normals[Math.max(0, i - 1)], b = normals[Math.min(normals.length - 1, i)];
    let nx = a[0] + b[0], ny = a[1] + b[1];
    const nl = Math.hypot(nx, ny) || 1;
    nx /= nl; ny /= nl;
    return [p[0] + nx * d, p[1] + ny * d];
  });
}

/** Point and unit tangent at arc-length s along pts. */
function pointAt(pts, cum, s) {
  const total = cum[cum.length - 1];
  const t = Math.min(total, Math.max(0, s));
  let i = 1;
  while (i < cum.length - 1 && cum[i] < t) i++;
  const seg = (cum[i] - cum[i - 1]) || 1;
  const f = (t - cum[i - 1]) / seg;
  const a = pts[i - 1], b = pts[i];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return { x: a[0] + dx * f, y: a[1] + dy * f, angle: Math.atan2(dy, dx) * 180 / Math.PI };
}

function buildGeometry(map) {
  const st = new Map(map.stations.map((s) => [s.id, s]));
  // group parallel routes (same unordered endpoints) so they spread symmetrically
  const groups = new Map();
  map.routes.forEach((r) => {
    const key = [r.from, r.to].sort().join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r.id);
  });
  const out = new Map();
  for (const r of map.routes) {
    const a = st.get(r.from), b = st.get(r.to);
    if (!a || !b) continue;
    let pts = [[a.x, a.y], ...(r.via || []).map((p) => [p[0], p[1]]), [b.x, b.y]];
    if (String(r.from) > String(r.to)) pts = pts.slice().reverse();   // canonical direction so +offset is the same side
    const grp = groups.get([r.from, r.to].sort().join('|'));
    const off = (grp.indexOf(r.id) - (grp.length - 1) / 2) * DOUBLE_OFFSET * 2;
    pts = offsetPoints(pts, off);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = cum[cum.length - 1];
    const n = Math.max(1, r.length | 0);
    const inset = Math.min(END_INSET, Math.max(4, (total - n * 3) / 2));
    const usable = Math.max(n * 3, total - 2 * inset);
    const carLen = Math.max(3, (usable - CAR_GAP * (n - 1)) / n);
    const cars = [];
    for (let i = 0; i < n; i++) {
      const c = inset + i * (carLen + CAR_GAP) + carLen / 2;
      cars.push({ ...pointAt(pts, cum, c), len: carLen });
    }
    const mid = pointAt(pts, cum, total / 2);
    out.set(r.id, { pts, cars, mid, total });
  }
  return out;
}

const fmt = (n) => Math.round(n * 10) / 10;

// --- Board ----------------------------------------------------------------------
/**
 * @param {HTMLElement} container  replaced content: .board-wrap > svg + .board-tools
 * @param {object} map             a registered map
 * @param {object} opts            onRouteClick(routeId), onRouteHover(routeId|null),
 *                                 seatNames (array of display names by seat index)
 */
export function createBoard(container, map, opts = {}) {
  ensurePatternDefs();
  const [vbx, vby, vbw, vbh] = map.viewBox || [0, 0, 1000, 640];
  const geo = buildGeometry(map);
  const stationById = new Map(map.stations.map((s) => [s.id, s]));
  let seatNames = Array.isArray(opts.seatNames) ? opts.seatNames : [];
  let last = {};
  let lastOwn = {};
  let showLengths = true;

  const svg = svgEl('svg', {
    class: 'board-svg', viewBox: `${vbx} ${vby} ${vbw} ${vbh}`, role: 'group',
    'aria-label': `${map.name} board`, preserveAspectRatio: 'xMidYMid meet',
  });
  svg.style.aspectRatio = `${vbw} / ${vbh}`;
  const previewLayer = svgEl('g', { class: 'preview-layer', 'aria-hidden': 'true' });
  const routeLayer = svgEl('g', { class: 'route-layer' });
  const stationLayer = svgEl('g', { class: 'station-layer' });
  const labelLayer = svgEl('g', { class: 'label-layer', 'aria-hidden': 'true' });
  svg.append(routeLayer, previewLayer, stationLayer, labelLayer);

  // routes ---------------------------------------------------------------------
  const routeEls = new Map();
  for (const r of map.routes) {
    const g = geo.get(r.id);
    if (!g) continue;
    const grey = r.colour === null || r.colour === undefined;
    const node = svgEl('g', {
      class: `route${grey ? ' grey' : ''}`, 'data-k': grey ? 'null' : r.colour, 'data-route': r.id,
      role: 'button', tabindex: 0,
    });
    const hit = svgEl('polyline', {
      points: g.pts.map((p) => `${fmt(p[0])},${fmt(p[1])}`).join(' '),
      fill: 'none', stroke: 'transparent', 'stroke-width': 20, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    });
    node.appendChild(hit);
    const gi = glyphIndex(r.length, true);
    const carEls = g.cars.map((c, i) => {
      const cg = svgEl('g', { transform: `translate(${fmt(c.x)} ${fmt(c.y)}) rotate(${fmt(c.angle)})` });
      cg.style.setProperty('--i', i);
      cg.appendChild(svgEl('rect', { class: 'car', x: fmt(-c.len / 2), y: -CAR_H / 2, width: fmt(c.len), height: CAR_H, rx: 2 }));
      let pat = null, glyph = null;
      if (!grey) {
        pat = svgEl('rect', { class: 'car-pat', x: fmt(-c.len / 2), y: -CAR_H / 2, width: fmt(c.len), height: CAR_H, rx: 2, fill: `url(#${patternId(r.colour)})`, opacity: 0.55, 'pointer-events': 'none' });
        cg.appendChild(pat);
      }
      node.appendChild(cg);
      return { cg, pat, glyph };
    });
    // glyph + seat mark live above the cars (not rotated, so they stay upright)
    const gc = g.cars[Math.min(g.cars.length - 1, glyphIndex(r.length, true))];
    let glyph = null;
    if (!grey) {
      glyph = svgEl('text', { class: 'route-glyph', x: fmt(gc.x), y: fmt(gc.y) });
      glyph.textContent = kindGlyph(r.colour);
      node.appendChild(glyph);
    }
    const mark = svgEl('text', { class: 'seat-mark', x: fmt(gc.x), y: fmt(gc.y), display: 'none' });
    node.appendChild(mark);
    const len = svgEl('text', { class: 'route-len', x: fmt(g.mid.x), y: fmt(g.mid.y) });
    len.textContent = String(r.length);
    node.appendChild(len);
    node.addEventListener('click', (e) => {
      if (suppressClick) { e.preventDefault(); return; }
      if (opts.onRouteClick) opts.onRouteClick(r.id);
    });
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        if (opts.onRouteClick) opts.onRouteClick(r.id);
      }
    });
    node.addEventListener('pointerenter', () => { if (opts.onRouteHover) opts.onRouteHover(r.id); });
    node.addEventListener('pointerleave', () => { if (opts.onRouteHover) opts.onRouteHover(null); });
    node.addEventListener('focus', () => { if (opts.onRouteHover) opts.onRouteHover(r.id); });
    node.addEventListener('blur', () => { if (opts.onRouteHover) opts.onRouteHover(null); });
    routeLayer.appendChild(node);
    routeEls.set(r.id, { node, route: r, glyph, mark, len, carEls, geo: g });
  }

  /** Index of the car that carries the colour glyph / seat mark. */
  function glyphIndex(n, withLen) {
    if (n <= 1) return 0;
    const mid = Math.floor((n - 1) / 2);
    // the length numeral sits at the route midpoint; keep the glyph on the adjacent car
    return withLen ? (n % 2 ? Math.max(0, mid - 1) : n / 2 - 1) : mid;
  }

  // stations -------------------------------------------------------------------
  const stEls = new Map();
  for (const s of map.stations) {
    const g = svgEl('g', { class: 'station', 'data-station': s.id });
    g.appendChild(svgEl('circle', { cx: s.x, cy: s.y, r: 7 }));
    stationLayer.appendChild(g);
    const p = LABEL_POS[s.label] || LABEL_POS.e;
    const t = svgEl('text', {
      class: 'st-label', x: s.x + p.dx, y: s.y + p.dy, 'text-anchor': p.anchor, 'dominant-baseline': 'central',
    });
    t.textContent = s.name;
    labelLayer.appendChild(t);
    stEls.set(s.id, { g, t });
  }

  // chrome ---------------------------------------------------------------------
  const btnIn = el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Zoom in' }, '+');
  const btnOut = el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Zoom out' }, '−');
  const btnFit = el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Fit whole board' }, '⤢');
  const tools = el('div', { class: 'board-tools' }, btnIn, btnOut, btnFit);
  const wrap = el('div', { class: 'board-wrap' }, svg, tools);
  container.replaceChildren(wrap);

  // pan / zoom -----------------------------------------------------------------
  const vb = { x: vbx, y: vby, w: vbw, h: vbh };
  let zoom = 1;
  function clampView() {
    vb.w = vbw / zoom; vb.h = vbh / zoom;
    vb.x = Math.min(vbx + vbw - vb.w, Math.max(vbx, vb.x));
    vb.y = Math.min(vby + vbh - vb.h, Math.max(vby, vb.y));
  }
  function applyView() {
    clampView();
    svg.setAttribute('viewBox', `${fmt(vb.x)} ${fmt(vb.y)} ${fmt(vb.w)} ${fmt(vb.h)}`);
    btnIn.disabled = zoom >= MAX_ZOOM - 1e-6;
    btnOut.disabled = zoom <= MIN_ZOOM + 1e-6;
    btnFit.disabled = zoom <= MIN_ZOOM + 1e-6;
    svg.classList.toggle('zoomed', zoom > MIN_ZOOM + 1e-6);
  }
  /** Screen scale (px per svg unit) and the letterbox offset of the viewBox. */
  function metrics() {
    const r = svg.getBoundingClientRect();
    const s = Math.min(r.width / vb.w, r.height / vb.h) || 1;
    return { r, s, ox: (r.width - vb.w * s) / 2, oy: (r.height - vb.h * s) / 2 };
  }
  function toSvg(cx, cy) {
    const m = metrics();
    return { x: vb.x + (cx - m.r.left - m.ox) / m.s, y: vb.y + (cy - m.r.top - m.oy) / m.s };
  }
  function zoomAt(newZoom, cx, cy) {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, newZoom));
    if (z === zoom) return;
    const p = toSvg(cx, cy);
    const k = (vbw / z) / vb.w;
    vb.x = p.x - (p.x - vb.x) * k;
    vb.y = p.y - (p.y - vb.y) * k;
    zoom = z;
    applyView();
  }
  function zoomCentre(f) {
    const r = svg.getBoundingClientRect();
    zoomAt(zoom * f, r.left + r.width / 2, r.top + r.height / 2);
  }
  function fit() { zoom = 1; vb.x = vbx; vb.y = vby; applyView(); }
  btnIn.addEventListener('click', () => zoomCentre(1.5));
  btnOut.addEventListener('click', () => zoomCentre(1 / 1.5));
  btnFit.addEventListener('click', fit);

  const pointers = new Map();
  let drag = null;          // { id, x, y, moved }
  let pinch = null;         // { dist, mx, my }
  let suppressClick = false;
  svg.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      suppressClick = false;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
      suppressClick = true;
      try { svg.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    }
  });
  svg.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const m = metrics();
      vb.x -= (mx - pinch.mx) / m.s; vb.y -= (my - pinch.my) / m.s;
      zoomAt(zoom * dist / pinch.dist, mx, my);
      applyView();
      pinch = { dist, mx, my };
      return;
    }
    if (drag && drag.id === e.pointerId) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_PX) return;
      if (!drag.moved) {
        drag.moved = true; suppressClick = true;
        svg.classList.add('panning');
        try { svg.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      }
      if (zoom > MIN_ZOOM) {
        const m = metrics();
        vb.x -= dx / m.s; vb.y -= dy / m.s;
        applyView();
      }
      drag.x = e.clientX; drag.y = e.clientY;
    }
  });
  function endPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag && drag.id === e.pointerId) {
      drag = null;
      svg.classList.remove('panning');
    }
    if (pointers.size === 0) setTimeout(() => { suppressClick = false; }, 0);
    try { svg.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  }
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(zoom * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY);
  }, { passive: false });

  // state ----------------------------------------------------------------------
  function seatName(seat) { return seatNames[seat] || `Player ${seat + 1}`; }

  function label(rid, status) {
    const { route: r } = routeEls.get(rid);
    const from = stationById.get(r.from), to = stationById.get(r.to);
    const colour = r.colour === null || r.colour === undefined ? 'Grey' : COLOUR_INFO[r.colour].name;
    return `${from ? from.name : r.from} to ${to ? to.name : r.to}, ${r.length}, ${colour}, ${status}`;
  }

  /**
   * Apply state. All keys optional:
   *   ownership           { routeId: seat|null }
   *   closed              [routeId]   (shown dimmed and dashed)
   *   selectable          [routeId]   routes the player may act on now (.ok); other open routes get .no.
   *                       Omit/undefined for "no selection mode".
   *   selectedRouteId     routeId | null
   *   highlightStations   [stationId]
   *   previewPathRouteIds [routeId]   faint dotted path (e.g. shortest open path for a waybill)
   *   showLengths         boolean (default true)
   */
  function update(state = {}) {
    last = state;
    const own = state.ownership || {};
    const closed = new Set(state.closed || []);
    const sel = state.selectable ? new Set(state.selectable) : null;
    const selected = state.selectedRouteId || null;
    showLengths = state.showLengths !== false;
    const popOk = !reducedMotion();

    for (const [rid, o] of routeEls) {
      const seat = Object.prototype.hasOwnProperty.call(own, rid) ? own[rid] : null;
      const owned = seat !== null && seat !== undefined;
      const isClosed = !owned && closed.has(rid);
      const open = !owned && !isClosed;
      const n = o.node;
      n.classList.toggle('claimed', owned);
      n.classList.toggle('closed', isClosed);
      n.classList.toggle('ok', open && !!sel && sel.has(rid));
      n.classList.toggle('no', open && !!sel && !sel.has(rid));
      n.classList.toggle('sel', rid === selected);
      if (owned) n.setAttribute('data-seat', seat); else n.removeAttribute('data-seat');
      const wasOwned = Object.prototype.hasOwnProperty.call(lastOwn, rid) && lastOwn[rid] !== null && lastOwn[rid] !== undefined;
      if (owned && !wasOwned && popOk && lastRendered) {
        n.classList.add('pop');
        setTimeout(() => n.classList.remove('pop'), 900);
      }
      // pattern + glyph hide under a solid owner fill; seat mark shows instead
      for (const c of o.carEls) if (c.pat) c.pat.setAttribute('display', owned ? 'none' : 'inline');
      if (o.glyph) o.glyph.setAttribute('display', owned || (showLengths && o.route.length === 1) ? 'none' : 'inline');
      if (owned) { o.mark.textContent = seatMark(seat); o.mark.setAttribute('display', 'inline'); } else o.mark.setAttribute('display', 'none');
      o.len.setAttribute('display', showLengths ? 'inline' : 'none');
      const status = owned ? `claimed by ${seatName(seat)}` : isClosed ? 'closed' : 'open';
      n.setAttribute('aria-label', label(rid, status + (rid === selected ? ', selected' : '')));
      n.setAttribute('aria-disabled', open ? 'false' : 'true');
      n.setAttribute('aria-pressed', rid === selected ? 'true' : 'false');
    }
    lastOwn = { ...own };
    lastRendered = true;

    const hl = new Set(state.highlightStations || []);
    for (const [id, s] of stEls) {
      s.g.classList.toggle('hl', hl.has(id));
      s.t.classList.toggle('hl', hl.has(id));
    }

    previewLayer.replaceChildren();
    for (const rid of state.previewPathRouteIds || []) {
      const o = routeEls.get(rid);
      if (!o) continue;
      previewLayer.appendChild(svgEl('path', {
        class: 'preview-path',
        d: 'M' + o.geo.pts.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(' L'),
      }));
    }
  }
  let lastRendered = false;

  /** Replace seat display names (by seat index) and refresh aria-labels. */
  function setSeatNames(names) { seatNames = Array.isArray(names) ? names : []; update(last); }

  update({});

  return {
    el: wrap,
    svg,
    update,
    setSeatNames,
    zoomIn: () => zoomCentre(1.5),
    zoomOut: () => zoomCentre(1 / 1.5),
    fit,
    getZoom: () => zoom,
    /** Move keyboard focus to a route (used by the UI after actions). */
    focusRoute(rid) { const o = routeEls.get(rid); if (o) o.node.focus({ preventScroll: true }); },
    destroy() { container.replaceChildren(); },
  };
}
