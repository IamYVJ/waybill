// ============================================================================
// test-rules.mjs — rules.js, graph.js, maps registry and validate-maps.
//   node scripts/test-rules.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../js/rules.js';
import { dijkstra, connected, longestTrail, adjacency, components } from '../js/graph.js';
import { MAPS, getMap } from '../js/maps/index.js';
import honeycomb from '../js/maps/honeycomb.js';
import { validateMap } from './validate-maps.mjs';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.stack.split('\n').slice(0, 3).join('\n  ')}`); }
}
const hand = (o = {}) => { const h = R.emptyHand(); for (const [k, v] of Object.entries(o)) h[k] = v; return h; };
const E = (id, from, to, length) => ({ id, from, to, length });

// ---- rules ------------------------------------------------------------------
test('colour table', () => {
  assert.equal(R.COLOUR_NAMES.length, 9);
  assert.equal(R.COLOUR_NAMES[0], 'Brick');
  assert.equal(R.COLOUR_NAMES[8], 'Any');
  assert.equal(R.ANY, 8);
  assert.equal(new Set(R.COLOUR_GLYPHS).size, 9);
  assert.equal(new Set(R.COLOUR_PATTERNS).size, 9);
});
test('route points table', () => {
  assert.deepEqual(Object.values(R.ROUTE_POINTS), [1, 2, 4, 7, 10, 15, 18, 21]);
  assert.equal(R.routePoints(6), 15);
  assert.equal(R.routePoints(9), 0);
});
test('deck composition', () => {
  const d = R.buildDeck();
  assert.equal(d.length, 110);
  for (let c = 0; c < 8; c++) assert.equal(d.filter((x) => x === c).length, 12);
  assert.equal(d.filter((x) => x === 8).length, 14);
});
test('canPay coloured route', () => {
  const route = { length: 3, colour: 2 };
  assert.ok(R.canPay(hand({ 2: 3 }), route, hand({ 2: 3 })));
  assert.ok(R.canPay(hand({ 2: 2, 8: 1 }), route, hand({ 2: 2, 8: 1 })));
  assert.ok(!R.canPay(hand({ 1: 3 }), route, hand({ 1: 3 })), 'wrong colour');
  assert.ok(!R.canPay(hand({ 2: 2 }), route, hand({ 2: 2 })), 'too few cards');
  assert.ok(!R.canPay(hand({ 2: 3 }), route, hand({ 2: 4 })), 'too many cards');
  assert.ok(!R.canPay(hand({ 2: 1 }), route, hand({ 2: 3 })), 'not in hand');
});
test('canPay grey route needs one colour', () => {
  const route = { length: 2, colour: null };
  assert.ok(R.canPay(hand({ 5: 2 }), route, hand({ 5: 2 })));
  assert.ok(R.canPay(hand({ 5: 1, 8: 1 }), route, hand({ 5: 1, 8: 1 })));
  assert.ok(R.canPay(hand({ 8: 2 }), route, hand({ 8: 2 })));
  assert.ok(!R.canPay(hand({ 5: 1, 6: 1 }), route, hand({ 5: 1, 6: 1 })), 'two colours');
  assert.match(R.paymentRefusal(hand({ 5: 1, 6: 1 }), route, hand({ 5: 1, 6: 1 })), /single colour/);
});
test('canPay rejects malformed input', () => {
  const route = { length: 2, colour: null };
  assert.ok(!R.canPay(hand({ 0: 2 }), route, [2]));
  assert.ok(!R.canPay(hand({ 0: 2 }), route, hand({ 0: -2, 1: 4 })));
  assert.ok(!R.canPay(hand({ 0: 2 }), route, hand({ 0: 1.5, 1: 0.5 })));
  assert.ok(!R.canPay(null, route, hand()));
});
test('legalPayments grey route', () => {
  const route = { length: 2, colour: null };
  const h = hand({ 0: 2, 1: 3, 8: 1 });
  const ps = R.legalPayments(h, route);
  for (const p of ps) assert.ok(R.canPay(h, route, p));
  const keys = new Set(ps.map((p) => p.join(',')));
  assert.equal(keys.size, ps.length, 'no duplicates');
  assert.ok(keys.has(hand({ 0: 2 }).join(',')));
  assert.ok(keys.has(hand({ 1: 2 }).join(',')));
  assert.ok(keys.has(hand({ 0: 1, 8: 1 }).join(',')));
  assert.ok(keys.has(hand({ 1: 1, 8: 1 }).join(',')));
  assert.equal(ps.length, 4);
  assert.equal(ps[0][8], 0, 'fewest Any first');
});
test('legalPayments coloured, all-Any once, none', () => {
  assert.equal(R.legalPayments(hand({ 8: 3 }), { length: 2, colour: 4 }).length, 1);
  assert.equal(R.legalPayments(hand({ 8: 3 }), { length: 2, colour: null }).length, 1);
  assert.equal(R.legalPayments(hand({ 0: 1, 8: 1 }), { length: 3, colour: 0 }).length, 0);
  assert.ok(!R.canAfford(hand({ 3: 1 }), { length: 2, colour: 3 }));
  assert.ok(R.canAfford(hand({ 3: 1, 8: 1 }), { length: 2, colour: 3 }));
});
test('rng helpers', () => {
  const a = R.mulberry32(42), b = R.mulberry32(42);
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
  const r = R.mulberry32(1);
  for (let i = 0; i < 200; i++) { const n = R.randInt(r, 7); assert.ok(n >= 0 && n < 7); }
  assert.equal(R.randInt(r, 0), 0);
  const src = [1, 2, 3, 4, 5, 6];
  const s = R.shuffle(src, R.mulberry32(9));
  assert.deepEqual([...s].sort(), src);
  assert.deepEqual(src, [1, 2, 3, 4, 5, 6], 'input untouched');
  assert.deepEqual(R.shuffle(src, R.mulberry32(9)), s);
});
test('fnv1a known vectors', () => {
  assert.equal(R.fnv1a(''), 0x811c9dc5);
  assert.equal(R.fnv1a('a'), 0xe40c292c);
  assert.equal(R.fnv1a('foobar'), 0xbf9cf968);
});
test('cleanName', () => {
  assert.equal(R.cleanName('  Ada \n  Lovelace  '), 'Ada Lovelace');
  assert.equal(R.cleanName('x'.repeat(40)).length, 16);
  assert.equal(R.cleanName(5), '');
});
test('normalizeSettings defaults', () => {
  const s = R.normalizeSettings({}, { usa: { wagons: 45 }, honeycomb });
  assert.equal(s.map, 'usa');
  assert.equal(s.wagons, 45);
  assert.deepEqual(Object.keys(s).sort(), [...R.SETTING_KEYS].sort());
  assert.deepEqual(R.normalizeSettings(s, { usa: { wagons: 45 }, honeycomb }), s, 'idempotent');
});
test('normalizeSettings clamps and falls back', () => {
  const reg = MAPS;
  const s = R.normalizeSettings({
    map: 'nope', wagons: 999, doubleRoutes: 'yes', doubleRoutesMinPlayers: 9, waybillsDealt: 1, waybillsKeepMin: 5,
    longestChainBonus: 12, marketSize: 0, endThreshold: 77, turnTimer: 45, maxSpectators: -3, evil: 1,
    seedMode: 'fixed', seed: 'ab c!d#', previews: 'no',
  }, reg);
  assert.equal(s.map, 'usa');
  assert.equal(s.wagons, 60);
  assert.equal(s.doubleRoutes, true);
  assert.equal(s.doubleRoutesMinPlayers, 4);
  assert.equal(s.waybillsDealt, 2);
  assert.equal(s.waybillsKeepMin, 2, 'keepMin <= dealt');
  assert.equal(s.longestChainBonus, 10);
  assert.equal(s.marketSize, 3);
  assert.equal(s.endThreshold, 5);
  assert.equal(s.turnTimer, 0);
  assert.equal(s.maxSpectators, 0);
  assert.equal(s.seed, 'abcd');
  assert.equal(s.seedMode, 'fixed');
  assert.equal(s.previews, true);
  assert.ok(!('evil' in s));
  assert.equal(R.normalizeSettings({ seedMode: 'fixed', seed: '' }, reg).seedMode, 'random');
  assert.equal(R.normalizeSettings({ seed: 'x'.repeat(30) }, reg).seed.length, 12);
  assert.equal(R.normalizeSettings({ wagons: 3 }, reg).wagons, 10);
  assert.equal(R.normalizeSettings({ longestChainBonus: 15, turnTimer: 90 }, reg).longestChainBonus, 15);
});
test('wagons reset to map default when map changes', () => {
  const reg = { a: { wagons: 45 }, b: { wagons: 22 } };
  const prev = R.normalizeSettings({ map: 'a', wagons: 30 }, reg);
  assert.equal(prev.wagons, 30);
  assert.equal(R.normalizeSettings({ doubleRoutes: false }, reg, prev).wagons, 30, 'kept when map same');
  assert.equal(R.normalizeSettings({ map: 'b' }, reg, prev).wagons, 22, 'reset on change');
  assert.equal(R.normalizeSettings({ map: 'b', wagons: 15 }, reg, prev).wagons, 15, 'explicit wins');
  assert.equal(R.normalizeSettings({ map: 'b' }, reg, prev).waybillsDealt, 3);
});
test('validConfigPatch cap', () => {
  assert.equal(R.validConfigPatch(null), null);
  assert.equal(R.validConfigPatch([1]), null);
  assert.equal(R.validConfigPatch({}), null);
  assert.deepEqual(R.validConfigPatch({ map: 'x' }), { map: 'x' });
  const k16 = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, i]));
  assert.ok(R.validConfigPatch(k16));
  assert.equal(R.validConfigPatch({ ...k16, k16: 1 }), null);
});
test('seedNumber', () => {
  assert.equal(R.seedNumber({ seedMode: 'random', seed: 'abc' }), null);
  assert.equal(R.seedNumber({ seedMode: 'fixed', seed: 'a' }), 0xe40c292c);
});

// ---- graph ------------------------------------------------------------------
const line = [E('a', 'A', 'B', 2), E('b', 'B', 'C', 3), E('c', 'C', 'D', 4)];
test('dijkstra on a line', () => {
  const r = dijkstra(line, 'A', 'D');
  assert.deepEqual(r.path, ['a', 'b', 'c']);
  assert.equal(r.cost, 9);
  assert.deepEqual(r.stations, ['A', 'B', 'C', 'D']);
});
test('dijkstra picks the shorter of two ways', () => {
  const rs = [E('x', 'A', 'B', 5), E('y', 'A', 'C', 1), E('z', 'C', 'B', 2)];
  assert.deepEqual(dijkstra(rs, 'A', 'B').path, ['y', 'z']);
  assert.equal(dijkstra(rs, 'B', 'A').cost, 3);
});
test('dijkstra filter and cost fn', () => {
  const rs = [E('x', 'A', 'B', 5), E('y', 'A', 'C', 1), E('z', 'C', 'B', 2)];
  assert.deepEqual(dijkstra(rs, 'A', 'B', { filter: (r) => r.id !== 'y' }).path, ['x']);
  assert.equal(dijkstra(rs, 'A', 'B', { filter: (r) => r.id === 'y' }), null);
  assert.deepEqual(dijkstra(rs, 'A', 'B', { cost: (r) => (r.id === 'z' ? 0 : r.length) }).path, ['y', 'z']);
  assert.deepEqual(dijkstra(rs, 'A', 'B', { cost: (r) => (r.id === 'x' ? 0 : 9) }).path, ['x'], 'owned = free');
});
test('dijkstra unreachable, same, unknown', () => {
  const rs = [E('x', 'A', 'B', 1), E('y', 'C', 'D', 1)];
  assert.equal(dijkstra(rs, 'A', 'D'), null);
  assert.deepEqual(dijkstra(rs, 'A', 'A').path, []);
  assert.equal(dijkstra(rs, 'A', 'Z'), null);
});
test('connected via union-find', () => {
  assert.ok(connected(line, ['a', 'b', 'c'], 'A', 'D'));
  assert.ok(!connected(line, ['a', 'c'], 'A', 'D'));
  assert.ok(connected(line, new Set(['b']), 'C', 'B'));
  assert.ok(!connected(line, [], 'A', 'B'));
  assert.ok(connected(line, [], 'A', 'A'));
  assert.ok(!connected(line, ['a'], 'A', 'Zed'));
});
test('connected across a merge', () => {
  const rs = [E('a', 'A', 'B', 1), E('b', 'C', 'D', 1), E('c', 'B', 'C', 1)];
  assert.ok(!connected(rs, ['a', 'b'], 'A', 'D'));
  assert.ok(connected(rs, ['a', 'b', 'c'], 'A', 'D'));
});
test('components', () => {
  const rs = [E('a', 'A', 'B', 1), E('b', 'C', 'D', 1)];
  assert.equal(components(rs).length, 2);
  assert.equal(components(rs, ['A', 'B', 'C', 'D', 'E']).length, 3);
  assert.equal(adjacency(rs).get('A').length, 1);
});
test('longestTrail empty and single', () => {
  assert.equal(longestTrail([]), 0);
  assert.equal(longestTrail([E('a', 'A', 'B', 4)]), 4);
});
test('longestTrail line', () => assert.equal(longestTrail(line), 9));
test('longestTrail triangle uses each edge once', () => {
  const tri = [E('a', 'A', 'B', 2), E('b', 'B', 'C', 3), E('c', 'C', 'A', 4)];
  assert.equal(longestTrail(tri), 9);
});
test('longestTrail star picks two heaviest arms', () => {
  const star = [E('a', 'H', 'A', 5), E('b', 'H', 'B', 4), E('c', 'H', 'C', 1)];
  assert.equal(longestTrail(star), 9);
});
test('longestTrail repeats a station through a loop', () => {
  // figure of eight at X: two triangles sharing X; a trail covers all 6 edges
  const rs = [E('1', 'X', 'A', 1), E('2', 'A', 'B', 1), E('3', 'B', 'X', 1),
    E('4', 'X', 'C', 1), E('5', 'C', 'D', 1), E('6', 'D', 'X', 1)];
  assert.equal(longestTrail(rs), 6);
});
test('longestTrail parallel edges and a spur', () => {
  const rs = [E('p', 'A', 'B', 2), E('q', 'A', 'B', 3), E('s', 'B', 'C', 1)];
  assert.equal(longestTrail(rs), 6, 'C-B, B-A (q), A-B (p)');
});
test('longestTrail disconnected takes the best component', () => {
  const rs = [E('a', 'A', 'B', 3), E('b', 'C', 'D', 2), E('c', 'D', 'E', 2)];
  assert.equal(longestTrail(rs), 4);
});
test('longestTrail on all honeycomb routes is bounded by total track', () => {
  const t = longestTrail(honeycomb.routes.slice(0, 14));
  assert.ok(t > 0 && t <= 28);
});

// ---- maps -------------------------------------------------------------------
test('registry', () => {
  assert.equal(getMap('honeycomb'), honeycomb);
  assert.equal(getMap('nope'), null);
  assert.equal(getMap('__proto__'), null);
  assert.ok(Object.isFrozen(MAPS));
});
test('honeycomb shape', () => {
  assert.equal(honeycomb.stations.length, 13);
  assert.equal(honeycomb.routes.length, 28);
  assert.equal(honeycomb.waybills.length, 14);
  assert.equal(honeycomb.wagons, 22);
  assert.equal(honeycomb.routes.filter((r) => r.pair).length, 8);
  for (const w of honeycomb.waybills) {
    assert.equal(w.value, dijkstra(honeycomb.routes.filter((r) => !r.id.endsWith('b')), w.from, w.to).cost);
  }
});
test('every registered map validates', () => {
  for (const m of Object.values(MAPS)) {
    const v = validateMap(m);
    assert.ok(v.ok, `${m.id}: ${v.checks.filter((c) => !c.ok).map((c) => c.name + ' ' + c.detail).join(' | ')}`);
  }
});

const clone = () => structuredClone(honeycomb);
const BREAKS = {
  'unique ids': (m) => { m.routes[1].id = m.routes[0].id; },
  'route endpoints exist': (m) => { m.routes[0].to = 'ghost'; },
  'route length 1-8': (m) => { m.routes[0].length = 9; },
  'colours in palette': (m) => { m.routes[0].colour = 12; },
  'double-route pairs': (m) => { m.routes.find((r) => r.id === 's1b').colour = 0; },
  'connected without doubles': (m) => { m.routes = m.routes.filter((r) => !['t1', 'r1', 'r6', 's1', 's1b'].includes(r.id)); },
  'no isolated stations': (m) => { m.stations.push({ id: 'zz', name: 'Zed', x: 100, y: 100, label: 'n' }); },
  'waybill endpoints valid': (m) => { m.waybills[0].to = m.waybills[0].from; },
  'waybill value ~ shortest path': (m) => { m.waybills[0].value = 20; },
  'no duplicate waybills': (m) => { m.waybills.push({ id: 'dup', from: 'o4', to: 'o1', value: 8 }); },
  'wagons x players vs track': (m) => { m.wagons = 60; },
  'enough waybills': (m) => { m.waybills.length = 5; },
  'stations >= 28 apart': (m) => { m.stations[1].x = m.stations[0].x + 5; m.stations[1].y = m.stations[0].y; },
  'labels inside viewBox': (m) => { m.stations.find((s) => s.id === 'o1').y = 6; },
  'header fields': (m) => { m.kind = 'weird'; },
};
test('broken copies fail exactly the matching check', () => {
  const names = validateMap(honeycomb).checks.map((c) => c.name);
  for (const n of names) assert.ok(BREAKS[n], `no broken case for "${n}"`);
  for (const [name, brk] of Object.entries(BREAKS)) {
    const m = clone();
    brk(m);
    const res = validateMap(m);
    const failing = res.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.ok(failing.includes(name), `"${name}" did not fail (failing: ${failing.join(', ')})`);
    assert.ok(!res.ok);
  }
});
test('validate-maps CLI: good file exits 0, broken file exits 1', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, 'validate-maps.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-maps-'));
  try {
    const good = path.join(dir, 'good.mjs');
    const bad = path.join(dir, 'bad.mjs');
    writeFileSync(good, `export default ${JSON.stringify(honeycomb)};`);
    const b = clone(); b.routes[0].length = 9;
    writeFileSync(bad, `export default ${JSON.stringify(b)};`);
    const g = spawnSync(process.execPath, [script, good], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stdout + g.stderr);
    const x = spawnSync(process.execPath, [script, bad], { encoding: 'utf8' });
    assert.equal(x.status, 1);
    assert.match(x.stdout, /FAIL route length 1-8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
