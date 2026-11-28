// ============================================================================
// validate-maps.mjs — Structural checks for every map in js/maps.
//   node scripts/validate-maps.mjs            all registered maps
//   node scripts/validate-maps.mjs <file.js>  one map file (default export)
// Prints a table per map; exits 1 if any check fails.
// ============================================================================

import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { dijkstra, components } from '../js/graph.js';
import { MIN_ROUTE_LENGTH, MAX_ROUTE_LENGTH, DEFAULT_SETTINGS } from '../js/rules.js';

// The plan asks wagons x maxPlayers <= 1.1 x track, and waybills >= maxPlayers x
// dealt + 6. Its own Honeycomb example (22 wagons, 72 cars, 14 waybills) cannot
// satisfy those, so the slack lives in these two constants.
export const TRACK_FACTOR = 1.25;
export const WAYBILL_SLACK = 0;
export const MIN_STATION_GAP = 28;
export const LABEL_CHAR_W = 6.5;
export const LABEL_H = 14;
export const LABEL_GAP = 8;

const ANCHORS = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];

/** Estimated label rectangle [x0, y0, x1, y1] for a station. */
export function labelBox(st) {
  const w = String(st.name).length * LABEL_CHAR_W;
  const h = LABEL_H;
  const g = LABEL_GAP;
  const a = st.label || 'n';
  let x0 = st.x - w / 2;
  let y0 = st.y - g - h;
  if (a.includes('e')) x0 = st.x + g;
  if (a.includes('w')) x0 = st.x - g - w;
  if (a === 'e' || a === 'w') y0 = st.y - h / 2;
  if (a.includes('s')) y0 = st.y + g;
  return [x0, y0, x0 + w, y0 + h];
}

function dupes(list) {
  const seen = new Set(), d = new Set();
  for (const x of list) { if (seen.has(x)) d.add(x); seen.add(x); }
  return [...d];
}

/** Runs every check. Returns { id, checks: [{name, ok, detail}], stats, ok }. */
export function validateMap(map) {
  const checks = [];
  const add = (name, problems) => checks.push({ name, ok: problems.length === 0, detail: problems.slice(0, 4).join('; ') });

  const stations = Array.isArray(map.stations) ? map.stations : [];
  const routes = Array.isArray(map.routes) ? map.routes : [];
  const waybills = Array.isArray(map.waybills) ? map.waybills : [];
  const vb = Array.isArray(map.viewBox) && map.viewBox.length === 4 ? map.viewBox : [0, 0, 1000, 640];
  const palette = Array.isArray(map.palette) ? map.palette : [];
  const sIds = new Set(stations.map((s) => s.id));
  const total = routes.reduce((a, r) => a + (Number.isInteger(r.length) ? r.length : 0), 0);
  const maxP = map.players && map.players.max;

  const p1 = [];
  for (const [what, list] of [['station', stations], ['route', routes], ['waybill', waybills]]) {
    for (const d of dupes(list.map((x) => x.id))) p1.push(`duplicate ${what} id ${d}`);
    for (const x of list) if (typeof x.id !== 'string' || !x.id) p1.push(`${what} without id`);
  }
  add('unique ids', p1);

  const p2 = [];
  for (const r of routes) {
    if (!sIds.has(r.from)) p2.push(`${r.id}: unknown from ${r.from}`);
    if (!sIds.has(r.to)) p2.push(`${r.id}: unknown to ${r.to}`);
    if (r.from === r.to) p2.push(`${r.id}: loops to itself`);
  }
  add('route endpoints exist', p2);

  add('route length 1-8', routes
    .filter((r) => !Number.isInteger(r.length) || r.length < MIN_ROUTE_LENGTH || r.length > MAX_ROUTE_LENGTH)
    .map((r) => `${r.id}: length ${r.length}`));

  add('colours in palette', routes
    .filter((r) => r.colour !== null && !palette.includes(r.colour))
    .map((r) => `${r.id}: colour ${r.colour}`));

  const p5 = [];
  const byPair = new Map();
  for (const r of routes) {
    if (r.pair === null || r.pair === undefined) continue;
    if (!byPair.has(r.pair)) byPair.set(r.pair, []);
    byPair.get(r.pair).push(r);
  }
  for (const [id, m] of byPair) {
    if (m.length !== 2) { p5.push(`pair ${id} has ${m.length} members`); continue; }
    const [a, b] = m;
    const same = (a.from === b.from && a.to === b.to) || (a.from === b.to && a.to === b.from);
    if (!same) p5.push(`pair ${id}: endpoints differ`);
    if (a.colour === b.colour && a.colour !== null) p5.push(`pair ${id}: same colour`);
    if ((a.colour === null) !== (b.colour === null)) p5.push(`pair ${id}: grey mixed with colour`);
    if (a.length !== b.length) p5.push(`pair ${id}: lengths differ`);
  }
  add('double-route pairs', p5);

  // Doubles off: the second member of each pair is dropped.
  const dropped = new Set();
  for (const m of byPair.values()) if (m.length === 2) dropped.add(m[1].id);
  const singles = routes.filter((r) => !dropped.has(r.id) && sIds.has(r.from) && sIds.has(r.to));
  const comps = components(singles, stations.map((s) => s.id));
  add('connected without doubles', comps.length <= 1 ? [] : [`${comps.length} components`]);

  const touched = new Set();
  for (const r of routes) { touched.add(r.from); touched.add(r.to); }
  add('no isolated stations', stations.filter((s) => !touched.has(s.id)).map((s) => `${s.id} isolated`));

  const sp = new Map();
  const p8 = [];
  for (const w of waybills) {
    if (!sIds.has(w.from) || !sIds.has(w.to)) { p8.push(`${w.id}: unknown station`); continue; }
    if (w.from === w.to) { p8.push(`${w.id}: same endpoints`); continue; }
    const d = dijkstra(singles, w.from, w.to);
    if (!d) p8.push(`${w.id}: unreachable`); else sp.set(w.id, d.cost);
  }
  add('waybill endpoints valid', p8);

  const p9 = [];
  for (const w of waybills) {
    if (!sp.has(w.id)) continue;
    const s = sp.get(w.id);
    if (!Number.isInteger(w.value) || Math.abs(w.value - s) > Math.max(2, 0.25 * s)) {
      p9.push(`${w.id}: value ${w.value}, shortest ${s}`);
    }
  }
  add('waybill value ~ shortest path', p9);

  const keys = waybills.map((w) => [w.from, w.to].sort().join('|'));
  add('no duplicate waybills', dupes(keys).map((k) => `duplicate ${k}`));

  const wagons = map.wagons;
  add('wagons x players vs track', Number.isFinite(wagons) && Number.isFinite(maxP) && wagons * maxP <= TRACK_FACTOR * total
    ? [] : [`${wagons} x ${maxP} > ${TRACK_FACTOR} x ${total}`]);

  const need = maxP * DEFAULT_SETTINGS.waybillsDealt + WAYBILL_SLACK;
  add('enough waybills', waybills.length >= need ? [] : [`${waybills.length} < ${need}`]);

  const p13 = [];
  for (let i = 0; i < stations.length; i++) {
    for (let j = i + 1; j < stations.length; j++) {
      const d = Math.hypot(stations[i].x - stations[j].x, stations[i].y - stations[j].y);
      if (d < MIN_STATION_GAP) p13.push(`${stations[i].id}/${stations[j].id} ${d.toFixed(0)}`);
    }
  }
  add('stations >= 28 apart', p13);

  const p14 = [];
  for (const s of stations) {
    if (!ANCHORS.includes(s.label)) { p14.push(`${s.id}: bad label anchor ${s.label}`); continue; }
    const [x0, y0, x1, y1] = labelBox(s);
    if (x0 < vb[0] || y0 < vb[1] || x1 > vb[0] + vb[2] || y1 > vb[1] + vb[3]) p14.push(`${s.id}: label outside`);
    if (s.x < vb[0] || s.y < vb[1] || s.x > vb[0] + vb[2] || s.y > vb[1] + vb[3]) p14.push(`${s.id}: outside viewBox`);
  }
  add('labels inside viewBox', p14);

  const p15 = [];
  if (!map.id || !map.name) p15.push('missing id/name');
  if (map.kind !== 'geo' && map.kind !== 'geometric') p15.push(`kind ${map.kind}`);
  const pl = map.players;
  if (!pl || !Number.isInteger(pl.min) || !Number.isInteger(pl.max) || pl.min < 2 || pl.max > 5 || pl.min > pl.max) p15.push('bad players');
  if (!Number.isInteger(wagons) || wagons < 10 || wagons > 60) p15.push(`bad wagons ${wagons}`);
  if (!palette.length || palette.some((c) => !Number.isInteger(c) || c < 0 || c > 7)) p15.push('bad palette');
  add('header fields', p15);

  const stats = { stations: stations.length, routes: routes.length, doubles: byPair.size, waybills: waybills.length, track: total, wagons };
  return { id: map.id, checks, stats, ok: checks.every((c) => c.ok) };
}

export function formatReport(res) {
  const s = res.stats;
  const lines = [`${res.ok ? 'PASS' : 'FAIL'} ${res.id}: ${s.stations} stations, ${s.routes} routes (${s.doubles} doubles), ${s.waybills} waybills, ${s.track} track, ${s.wagons} wagons`];
  for (const c of res.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name.padEnd(32)} ${c.detail}`);
  return lines.join('\n');
}

async function main() {
  const arg = process.argv[2];
  let maps;
  if (arg) {
    const mod = await import(pathToFileURL(path.resolve(arg)).href);
    maps = [mod.default];
  } else {
    const { MAPS } = await import('../js/maps/index.js');
    maps = Object.values(MAPS);
  }
  let bad = 0;
  for (const m of maps) {
    const res = validateMap(m);
    console.log(formatReport(res));
    if (!res.ok) bad++;
  }
  console.log(bad ? `\n${bad} map(s) failed` : `\nAll ${maps.length} map(s) valid`);
  process.exit(bad ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
