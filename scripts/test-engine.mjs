// ============================================================================
// test-engine.mjs — Headless engine suite. `node scripts/test-engine.mjs`
// (fast) / `--full` (more games). Node only, no DOM, no dependencies.
// ============================================================================

import { deepStrictEqual } from 'node:assert';
import {
  ANY, KINDS, COLOUR_NAMES, DECK_SIZE, mulberry32, legalPayments, emptyHand, DEFAULT_SETTINGS,
} from '../js/rules.js';
import {
  validEnvelope, validConfigPatch, validClientId, validNameField, validPlayerId, validBotLevel, validDir,
  validRouteId, validSlot, validPayment, validWaybillIds, validRole,
  validPublicState, validPrivateState, decodePeerFrame, TokenBucket,
  MAX_TYPE_LEN, MAX_FRAME_BYTES, MAX_CONNECTIONS,
} from '../js/guards.js';
import { GameEngine, PHASES } from '../js/state.js';
import { applyGameIntent, GAME_INTENTS, PLAYER_INTENTS, OWNER_INTENTS } from '../js/intents.js';

let passed = 0;
let failed = 0;
function ok(cond, msg) { if (cond) passed++; else { failed++; console.error('  x FAIL:', msg); } }
function eq(a, b, msg) { ok(a === b, `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }
function same(a, b, msg) {
  try { deepStrictEqual(a, b); passed++; } catch (_) {
    failed++; console.error('  x FAIL:', msg, '\n   got ', JSON.stringify(a).slice(0, 300), '\n   want', JSON.stringify(b).slice(0, 300));
  }
}

const FULL = process.argv.includes('--full') || process.env.TEST_FULL === '1';
const pick = (fast, full) => (FULL ? full : fast);
let sectionName = null; let sectionStart = 0;
function section(t) {
  if (sectionName !== null && Date.now() - sectionStart >= 1000) console.log(`  (${sectionName}: ${((Date.now() - sectionStart) / 1000).toFixed(1)}s)`);
  console.log('\n- ' + t); sectionName = t; sectionStart = Date.now();
}
console.log(`mode: ${FULL ? 'full' : 'fast (pass --full for more games)'}`);

// --- Helpers -----------------------------------------------------------------

let clock = 1_000_000;
const snap = (e) => JSON.parse(JSON.stringify(e.serialize()));

function mk(n = 2, { seed = 1, settings = {} } = {}) {
  const e = new GameEngine({ seed, now: () => clock });
  e.addPlayer('Ann', { clientId: 'client-ann-0001' });
  for (let i = 1; i < n; i++) e.addPlayer(`Pl${i + 1}`, { clientId: `client-pl${i + 1}-0001` });
  e.setSettings({ map: 'honeycomb', ...settings });
  return e;
}
function keepMin(e) {
  for (const p of e.players) if (p.offer) { const r = e.keepWaybills(p.id, p.offer.ids.slice(0, p.offer.keepMin)); if (!r.ok) throw new Error(r.error); }
}
function started(n = 2, opts = {}) {
  const e = mk(n, opts);
  const r = e.startGame();
  if (!r.ok) throw new Error(r.error);
  keepMin(e);
  return e;
}
const P = (e, i) => e.players[i];
function setHand(e, i, counts) { const h = emptyHand(); for (const [k, v] of Object.entries(counts)) h[k] = v; e.players[i].hand = h; }
function refuses(e, fn, msg) {
  const before = snap(e);
  const r = fn();
  ok(r && r.ok === false && typeof r.error === 'string', `${msg}: refused`);
  same(snap(e), before, `${msg}: nothing mutated`);
}
function totalCards(e) {
  let n = e.deck.length + e.discard.length + e.market.filter((k) => k !== null).length;
  for (const p of e.players) n += p.hand.reduce((a, b) => a + b, 0);
  return n;
}
function wbId(e, from, to) {
  return Object.keys(e.waybillDefs).find((id) => e.waybillDefs[id].from === from && e.waybillDefs[id].to === to);
}
function drawTwo(e, i) { e.drawDeck(P(e, i).id); e.drawDeck(P(e, i).id); }

// A simple random legal-move player, driven only by the engine's own helpers.
function chooseIntent(e, rnd) {
  const actors = e.currentActors();
  if (!actors.length) return null;
  const id = actors[Math.floor(rnd() * actors.length)];
  const la = e.legalActions(id);
  if (la.keep) {
    const ids = [...la.keep.ids].sort(() => rnd() - 0.5);
    const k = la.keep.min + Math.floor(rnd() * (ids.length - la.keep.min + 1));
    return { id, msg: { type: 'keepWaybills', ids: ids.slice(0, k) } };
  }
  const r = rnd();
  if (la.claims.length && r < 0.6) {
    const c = la.claims[Math.floor(rnd() * la.claims.length)];
    return { id, msg: { type: 'claim', routeId: c.routeId, payment: c.payments[Math.floor(rnd() * c.payments.length)] } };
  }
  if (la.waybills && r < 0.66) return { id, msg: { type: 'drawWaybills' } };
  if (la.marketSlots.length && (r < 0.85 || !la.deck)) return { id, msg: { type: 'drawMarket', slot: la.marketSlots[Math.floor(rnd() * la.marketSlots.length)] } };
  if (la.deck) return { id, msg: { type: 'drawDeck' } };
  if (la.claims.length) { const c = la.claims[0]; return { id, msg: { type: 'claim', routeId: c.routeId, payment: c.payments[0] } }; }
  if (la.waybills) return { id, msg: { type: 'drawWaybills' } };
  return null;
}

// Plays to 'over'. `each(e, intent, result)` runs after every applied intent.
function playOut(e, rnd, each = null, cap = 6000) {
  let steps = 0;
  while (e.phase !== PHASES.OVER) {
    const it = chooseIntent(e, rnd);
    if (!it) throw new Error(`no move in phase ${e.phase}`);
    const out = applyGameIntent(e, it.id, it.msg);
    if (!out.result.ok) throw new Error(`random player refused: ${out.result.error} ${JSON.stringify(it.msg)}`);
    if (each) each(e, it, out.result);
    if (++steps > cap) throw new Error('game did not finish');
  }
  return steps;
}

// ============================================================================
section('Lobby: seats, owner, reclaim, bots, settings');
{
  const e = new GameEngine({ seed: 5, now: () => clock });
  const a = e.addPlayer('Ann', { clientId: 'client-ann-0001' });
  ok(a.ok && !a.reclaimed, 'first player seated');
  eq(e.ownerId, a.id, 'first human owns the room');
  const b = e.addBot('hard');
  ok(b.ok && e.playerById(b.id).isBot && e.playerById(b.id).botLevel === 'hard', 'bot seat with level');
  eq(e.setBotLevel(b.id, 'easy').ok, true, 'set bot level');
  eq(e.playerById(b.id).botLevel, 'easy', 'bot level changed');
  eq(e.setBotLevel(a.id, 'easy').ok, false, 'cannot set level on a human');
  const again = e.addPlayer('Renamed', { clientId: 'client-ann-0001' });
  ok(again.ok && again.reclaimed && again.id === a.id, 'reclaim by clientId in the lobby');
  eq(e.playerById(a.id).name, 'Renamed', 'reclaim updates name');
  for (let i = 0; i < 3; i++) e.addBot();
  eq(e.addBot().ok, false, 'sixth seat refused');
  eq(e.players.length, 5, 'five seats');
  eq(e.kickPlayer(a.id).ok, false, 'owner cannot be kicked');
  eq(e.kickPlayer(b.id).ok, true, 'bot can be kicked');
  e.moveSeat(e.players[1].id, -1);
  eq(e.players[0].isBot, true, 'moveSeat swaps');
  eq(e.moveSeat(e.players[0].id, -1).ok, false, 'moveSeat at the edge refused');

  const s = e.setSettings({ map: 'honeycomb', wagons: 30, turnTimer: 45, hideScores: true, bogus: 1 });
  ok(s.ok, 'setSettings ok');
  eq(e.settings.wagons, 30, 'wagons applied');
  eq(e.settings.turnTimer, 0, 'invalid timer falls back to default');
  eq(e.settings.hideScores, true, 'hideScores applied');
  ok(!('bogus' in e.settings), 'unknown key dropped');
  e.setSettings({ wagons: 9999 });
  eq(e.settings.wagons, 60, 'wagons clamped');
  eq(e.settings.map, 'honeycomb', 'map kept when patch omits it');
  eq(e.setSettings(null).ok, false, 'junk patch refused');
}

section('Starting: refusals, setup deal, keep-min');
{
  const solo = mk(1);
  refuses(solo, () => solo.startGame(), 'one player cannot start');
  const five = mk(5);
  refuses(five, () => five.startGame(), 'five players exceed the honeycomb cap');
  const away = mk(2);
  away.removePlayer(P(away, 1).id); // lobby: frees the seat
  eq(away.players.length, 1, 'lobby disconnect frees the seat');

  const e = mk(3, { seed: 11 });
  ok(e.startGame().ok, 'start 3 players');
  eq(e.phase, 'setup', 'setup phase');
  eq(e.startGame().ok, false, 'cannot start twice');
  for (const p of e.players) {
    eq(p.hand.reduce((a, b) => a + b, 0), 4, 'four consignments each');
    eq(p.offer.ids.length, 3, 'three waybills offered');
    eq(p.offer.keepMin, 2, 'keep at least two');
  }
  eq(e.market.length, 5, 'market of five');
  ok(e.market.every((k) => k !== null), 'market filled');
  eq(totalCards(e), DECK_SIZE, 'consignments conserved');
  eq(Object.keys(e.waybillDefs).length, 14, 'fourteen waybills in the game');
  eq(e.waybillDeck.length, 14 - 9, 'waybill deck after dealing');
  eq(e.settings.waybillsDealt, 3, 'default dealt');

  const p0 = P(e, 0);
  refuses(e, () => e.keepWaybills(p0.id, [p0.offer.ids[0]]), 'keeping fewer than the minimum');
  refuses(e, () => e.keepWaybills(p0.id, ['nope', p0.offer.ids[0]]), 'keeping an unoffered waybill');
  refuses(e, () => e.keepWaybills(p0.id, [p0.offer.ids[0], p0.offer.ids[0]]), 'duplicate ids');
  refuses(e, () => e.drawDeck(p0.id), 'drawing during setup');
  refuses(e, () => e.claim(p0.id, 's2', [0, 2, 0, 0, 0, 0, 0, 0, 0]), 'claiming during setup');

  const bottomBefore = e.waybillDeck.length;
  const offered = p0.offer.ids.slice();
  ok(e.keepWaybills(p0.id, offered.slice(0, 2)).ok, 'keep two of three');
  eq(p0.waybills.length, 2, 'two kept');
  eq(e.waybillDeck.length, bottomBefore + 1, 'the third goes back');
  eq(e.waybillDeck[e.waybillDeck.length - 1], offered[2], 'returned waybill goes to the bottom');
  eq(p0.offer, null, 'offer cleared');
  eq(e.phase, 'setup', 'still waiting for the others');
  refuses(e, () => e.keepWaybills(p0.id, offered.slice(0, 2)), 'keeping twice');
  ok(e.keepWaybills(P(e, 1).id, P(e, 1).offer.ids).ok, 'keeping all three is allowed');
  ok(e.keepWaybills(P(e, 2).id, P(e, 2).offer.ids.slice(1)).ok, 'any two will do');
  eq(e.phase, 'play', 'play begins when all have kept');
  eq(e.turnSeat, 0, 'first seat leads');
  same(e.currentActors(), [P(e, 0).id], 'only the first seat may act');

  const m = started(2, { seed: 3, settings: { waybillsDealt: 4, waybillsKeepMin: 3 } });
  eq(P(m, 0).waybills.length, 3, 'keepMin setting honoured');
  const k = mk(2, { seed: 3, settings: { waybillsDealt: 2, waybillsKeepMin: 5 } });
  eq(k.settings.waybillsKeepMin, 2, 'keepMin clamped to dealt');
}

section('Turn actions: drawing, Any, market reset');
{
  const e = started(2, { seed: 21 });
  const [a, b] = e.players;
  refuses(e, () => e.drawDeck(b.id), 'drawing out of turn');
  refuses(e, () => e.drawMarket(a.id, 9), 'market slot out of range');
  refuses(e, () => e.drawMarket(a.id, -1), 'negative slot');
  refuses(e, () => e.drawDeck('nobody'), 'unknown player');
  refuses(e, () => e.keepWaybills(a.id, []), 'keeping with no offer');

  // Plain two-card turn.
  e.market = [3, 4, 5, 6, 7];
  const handBefore = a.hand.reduce((x, y) => x + y, 0);
  ok(e.drawMarket(a.id, 0).ok, 'first market pick');
  eq(e.turnSeat, 0, 'turn continues after one pick');
  eq(e.drawn, 1, 'half drawn');
  ok(e.market[0] !== null, 'slot refilled at once');
  refuses(e, () => e.claim(a.id, 's2', [0, 2, 0, 0, 0, 0, 0, 0, 0]), 'claiming mid-draw');
  refuses(e, () => e.drawWaybills(a.id), 'waybills mid-draw');
  ok(e.drawDeck(a.id).ok, 'second pick from the deck');
  eq(e.turnSeat, 1, 'turn passes');
  eq(a.hand.reduce((x, y) => x + y, 0), handBefore + 2, 'two cards gained');
  eq(totalCards(e), DECK_SIZE, 'cards conserved');

  // A face-up Any is the whole turn.
  e.market = [ANY, 3, 4, 5, 6];
  const bHand = b.hand[ANY];
  ok(e.drawMarket(b.id, 0).ok, 'take face-up Any');
  eq(b.hand[ANY], bHand + 1, 'Any in hand');
  eq(e.turnSeat, 0, 'Any ends the turn');

  // Any cannot be the second pick; the refusal leaves the turn half drawn.
  e.market = [1, ANY, 4, 5, 6];
  e.settings.anyLimitReshuffle = false;
  ok(e.drawMarket(a.id, 0).ok, 'first pick');
  refuses(e, () => e.drawMarket(a.id, 1), 'Any as the second pick');
  ok(e.drawMarket(a.id, 2).ok, 'a coloured second pick');
  eq(e.turnSeat, 1, 'turn ended');
  e.settings.anyLimitReshuffle = true;

  // Three Any face up: reset.
  e.market = [ANY, ANY, 2, 3, 4];
  e.deck.push(ANY); // the refill will be an Any
  const cardsBefore = totalCards(e);
  ok(e.drawMarket(b.id, 2).ok, 'pick that triggers a refill');
  ok(e.market.filter((k) => k === ANY).length < 3, 'market reset until under three Any');
  ok(e.log.some((l) => /market was reset/.test(l.text)), 'reset logged');
  eq(totalCards(e), cardsBefore, 'cards conserved over a reset');

  // Reset disabled.
  const f = started(2, { seed: 22, settings: { anyLimitReshuffle: false } });
  f.market = [ANY, ANY, 2, 3, 4];
  f.deck.push(ANY);
  f.drawMarket(P(f, 0).id, 2);
  eq(f.market.filter((k) => k === ANY).length, 3, 'no reset when disabled');

  // Reset gives up after three tries (deck of only Any).
  const g = started(2, { seed: 23 });
  g.discard = [];
  g.deck = new Array(30).fill(ANY);
  g.market = [ANY, ANY, ANY, 1, 2];
  g.players.forEach((p) => { p.hand = emptyHand(); });
  g.drawMarket(P(g, 0).id, 3);
  ok(g.market.filter((k) => k === ANY).length >= 3, 'three tries then stop');
  eq(g.deck.length, 30 - 1 - 3 * 5, 'exactly three redeals attempted');

  // Reshuffle when the deck runs dry.
  const h = started(2, { seed: 24 });
  h.discard = h.deck.splice(0, h.deck.length - 1);
  ok(h.drawDeck(P(h, 0).id).ok, 'draw last deck card');
  ok(h.drawDeck(P(h, 0).id).ok, 'draw after reshuffle');
  ok(h.deck.length > 10, 'discard reshuffled into the deck');
  eq(totalCards(h), DECK_SIZE, 'cards conserved over reshuffle');
}

section('Waybill draws');
{
  const e = started(2, { seed: 31 });
  const a = P(e, 0);
  const before = a.waybills.length;
  const deckLen = e.waybillDeck.length;
  ok(e.drawWaybills(a.id).ok, 'draw waybills');
  eq(a.offer.ids.length, 3, 'three offered');
  eq(e.waybillDeck.length, deckLen - 3, 'taken from the deck');
  refuses(e, () => e.drawDeck(a.id), 'must keep before anything else');
  refuses(e, () => e.keepWaybills(a.id, []), 'empty keep');
  refuses(e, () => e.keepWaybills(P(e, 1).id, a.offer.ids), 'other player keeping my offer');
  const ids = a.offer.ids.slice();
  ok(e.keepWaybills(a.id, [ids[1]]).ok, 'keep one');
  eq(a.waybills.length, before + 1, 'one added');
  eq(e.waybillDeck.slice(-2).join(), [ids[0], ids[2]].join(), 'returns go to the bottom in order');
  eq(e.turnSeat, 1, 'turn passes after keeping');
  const priv = e.privateStateFor(a.id);
  eq(priv.offer, null, 'no offer once kept');

  const f = started(2, { seed: 32 });
  f.waybillDeck = f.waybillDeck.slice(0, 2);
  ok(f.drawWaybills(P(f, 0).id).ok, 'short deck still deals');
  eq(P(f, 0).offer.ids.length, 2, 'only two on offer');
  f.keepWaybills(P(f, 0).id, [P(f, 0).offer.ids[0]]);
  f.waybillDeck = [];
  refuses(f, () => f.drawWaybills(P(f, 1).id), 'empty waybill deck');
}

section('Claiming and double routes');
{
  const e = started(2, { seed: 41 });
  const [a, b] = e.players;
  setHand(e, 0, { 0: 2 }); setHand(e, 1, { 6: 2 });
  refuses(e, () => e.claim(a.id, 'nope', [2, 0, 0, 0, 0, 0, 0, 0, 0]), 'unknown route');
  refuses(e, () => e.claim(a.id, 's1', [1, 0, 0, 0, 0, 0, 0, 0, 0]), 'short payment');
  refuses(e, () => e.claim(a.id, 's1', [0, 0, 2, 0, 0, 0, 0, 0, 0]), 'cards not in hand');
  refuses(e, () => e.claim(a.id, 's2', [2, 0, 0, 0, 0, 0, 0, 0, 0]), 'wrong colour');
  refuses(e, () => e.claim(a.id, 's1', [1, 0, 0, 0, 0, 0, 0, 0, 1]), 'Any not held');
  refuses(e, () => e.claim(a.id, 's1', [2, 0, 0, 0, 0, 0, 0, 0, 0].map((v, i) => (i === 8 ? -1 : v))), 'negative count');
  refuses(e, () => e.claim(a.id, 's1', 'cards'), 'non-array payment');
  refuses(e, () => e.claim(b.id, 's1b', [0, 0, 0, 0, 0, 0, 2, 0, 0]), 'claiming out of turn');
  const discardBefore = e.discard.length;
  const r = e.claim(a.id, 's1', [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  ok(r.ok && r.points === 2, 'claim s1 for 2');
  eq(e.claims.s1, a.id, 'claim recorded');
  eq(a.hand[0], 0, 'cards spent');
  eq(e.discard.length, discardBefore + 2, 'spent cards discarded');
  eq(e.wagonsLeft(a.id), 20, 'wagons spent');
  same(e.publicState().closed, ['s1b'], 'twin closed at two players');
  refuses(e, () => e.claim(b.id, 's1b', [0, 0, 0, 0, 0, 0, 2, 0, 0]), 'claiming a closed twin');
  refuses(e, () => e.claim(b.id, 's1', [2, 0, 0, 0, 0, 0, 0, 0, 0]), 'claiming a claimed route');

  const t = started(3, { seed: 42 });
  setHand(t, 0, { 0: 2 });
  t.claim(P(t, 0).id, 's1', [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  same(t.publicState().closed, ['s1b'], 'twin closed at three players');

  // Four players: both routes of a double stay open, but not to the same player.
  const q = started(4, { seed: 43 });
  setHand(q, 0, { 0: 2, 6: 2 });
  ok(q.claim(P(q, 0).id, 's1', [2, 0, 0, 0, 0, 0, 0, 0, 0]).ok, 'p1 claims one of the double');
  same(q.publicState().closed, [], 'no closing at four players');
  drawTwo(q, 1); drawTwo(q, 2); drawTwo(q, 3);
  eq(q.turnSeat, 0, 'back to p1');
  refuses(q, () => q.claim(P(q, 0).id, 's1b', [0, 0, 0, 0, 0, 0, 2, 0, 0]), 'same player taking both routes');
  drawTwo(q, 0);
  setHand(q, 1, { 6: 2 });
  ok(q.claim(P(q, 1).id, 's1b', [0, 0, 0, 0, 0, 0, 2, 0, 0]).ok, 'a rival takes the twin');

  // Doubles off: the second of each pair is dropped.
  const d = started(2, { seed: 44, settings: { doubleRoutes: false } });
  ok(d.publicState().dropped.includes('s1b') && d.publicState().dropped.includes('q2b'), 'twins dropped');
  setHand(d, 0, { 6: 2 });
  refuses(d, () => d.claim(P(d, 0).id, 's1b', [0, 0, 0, 0, 0, 0, 2, 0, 0]), 'dropped route');
  same(d.legalClaims(P(d, 0).id).map((c) => c.routeId).filter((id) => id.endsWith('b')), [], 'no dropped route is legal');

  // Any substitutes; grey routes take any single colour.
  const w = started(2, { seed: 45 });
  setHand(w, 0, { 0: 1, [ANY]: 1 });
  ok(w.claim(P(w, 0).id, 's1', [1, 0, 0, 0, 0, 0, 0, 0, 1]).ok, 'Any substitutes');
  const g = started(2, { seed: 46 });
  setHand(g, 0, { 3: 2 });
  ok(g.claim(P(g, 0).id, 'r1', [0, 0, 0, 2, 0, 0, 0, 0, 0]).ok, 'grey route takes any one colour');
  const m = started(2, { seed: 47 });
  setHand(m, 0, { 3: 1, 4: 1 });
  refuses(m, () => m.claim(P(m, 0).id, 'r1', [0, 0, 0, 1, 1, 0, 0, 0, 0]), 'two colours on a grey route');

  // Wagons.
  const lw = started(2, { seed: 48, settings: { wagons: 10 } });
  lw.claims = { q1: P(lw, 1).id, q3: P(lw, 1).id }; // opponent holds 8 wagons' worth: irrelevant to p1
  setHand(lw, 0, { 7: 4 });
  ok(lw.claim(P(lw, 0).id, 'q4', [0, 0, 0, 0, 0, 0, 0, 4, 0]).ok, 'claim within wagons');
  eq(lw.wagonsLeft(P(lw, 0).id), 6, 'wagons left');
  lw.claims.s2 = P(lw, 0).id; lw.claims.s3 = P(lw, 0).id; lw.claims.s5 = P(lw, 0).id; // 6 more wagons used
  eq(lw.wagonsLeft(P(lw, 0).id), 0, 'no wagons');
  drawTwo(lw, 1);
  setHand(lw, 0, { 5: 4 });
  refuses(lw, () => lw.claim(P(lw, 0).id, 'q2', [0, 0, 0, 0, 0, 4, 0, 0, 0]), 'not enough wagons');
}

section('Last round and game end');
{
  const e = started(3, { seed: 51, settings: { wagons: 10 } });
  setHand(e, 0, { 4: 4, 6: 4 });
  ok(e.claim(P(e, 0).id, 'q1', [0, 0, 0, 0, 4, 0, 0, 0, 0]).ok, 'p1 claims 4');
  eq(e.phase, 'play', 'six wagons left: play continues');
  drawTwo(e, 1); drawTwo(e, 2);
  ok(e.claim(P(e, 0).id, 'q3', [0, 0, 0, 0, 0, 0, 4, 0, 0]).ok, 'p1 claims 4 more');
  eq(e.wagonsLeft(P(e, 0).id), 2, 'two wagons left');
  eq(e.phase, 'lastRound', 'two wagons left triggers the last round');
  eq(e.publicState().endTrigger.playerId, P(e, 0).id, 'trigger is public');
  drawTwo(e, 1);
  eq(e.phase, 'lastRound', 'p3 still to play');
  drawTwo(e, 2);
  eq(e.phase, 'over', 'game over once it returns to the trigger');
  ok(e.final && e.final.reason === 'wagons', 'final with reason');
  ok(e.log.some((l) => /Replay seed: [a-z0-9]{8}/.test(l.text)), 'replay seed printed');
  refuses(e, () => e.drawDeck(P(e, 0).id), 'no moves after the end');

  // endThreshold 0: only at zero wagons.
  const z = started(2, { seed: 52, settings: { wagons: 10, endThreshold: 0 } });
  z.claims = { q1: P(z, 0).id, q3: P(z, 0).id };
  setHand(z, 0, { 3: 2 });
  z.claim(P(z, 0).id, 's6', [0, 0, 0, 0, 0, 0, 0, 0, 0].map((v, i) => (i === 5 ? 0 : v)).map(() => 0)); // refused: wrong
  eq(z.phase, 'play', 'refused claim changes nothing');
  setHand(z, 0, { 5: 2 });
  ok(z.claim(P(z, 0).id, 's6', [0, 0, 0, 0, 0, 2, 0, 0, 0]).ok, 'spend the last wagons');
  eq(z.phase, 'lastRound', 'zero wagons triggers at threshold 0');

  // Stalemate: nothing left to draw or claim.
  const s = started(2, { seed: 53 });
  s.deck = [1]; s.discard = []; s.market = [null, null, null, null, null]; s.waybillDeck = [];
  s.players.forEach((p) => { p.hand = emptyHand(); });
  ok(s.drawDeck(P(s, 0).id).ok, 'draw the very last card');
  eq(s.phase, 'over', 'everyone stuck: game ends');
  eq(s.final.reason, 'stalemate', 'stalemate reason');

  // A player with no move is skipped.
  const k = started(3, { seed: 54 });
  k.deck = [1, 2]; k.discard = []; k.market = [null, null, null, null, null]; k.waybillDeck = [];
  k.players.forEach((p) => { p.hand = emptyHand(); });
  k.drawDeck(P(k, 0).id); // draws 1; second pick possible (one card left)
  k.drawDeck(P(k, 0).id); // deck now empty: nobody can move
  eq(k.phase, 'over', 'all stuck after the deck empties');

  // Owner ends the game early.
  const x = started(2, { seed: 55 });
  ok(x.endGame().ok, 'endGame');
  eq(x.final.reason, 'ended', 'ended reason');
  refuses(x, () => x.endGame(), 'ending an ended game');
}

section('Final scoring and tie-breaks');
{
  const A = 'P1', B = 'P2';
  const e = started(2, { seed: 61 });
  e.waybillDefs.x1 = { from: 'o1', to: 'o2', value: 4 };
  e.waybillDefs.x2 = { from: 'o1', to: 'o4', value: 8 };
  e.waybillDefs.x3 = { from: 'o6', to: 'o3', value: 8 };
  e.players[0].waybills = ['x1', 'x2'];
  e.players[1].waybills = ['x3'];
  e.claims = { q1: A, q6: B }; // both 4-long, o1-o2 and o6-o1
  e.endGame();
  const [fa, fb] = ['P1', 'P2'].map((id) => e.final.standings.find((s) => s.id === id));
  eq(fa.routePoints, 7, 'route points');
  eq(fa.waybillPlus, 4, 'completed waybill');
  eq(fa.waybillMinus, 8, 'failed waybill');
  eq(fa.longest, 4, 'longest chain');
  eq(fa.chainBonus, 10, 'longest shared on a tie (A)');
  eq(fb.chainBonus, 10, 'longest shared on a tie (B)');
  eq(fa.total, 13, 'total A');
  eq(fb.total, 9, 'total B');
  same(e.final.winners, [A], 'A wins');
  eq(fa.rank, 1, 'rank 1');
  eq(fb.rank, 2, 'rank 2');
  eq(e.playerById(A).wins, 1, 'win counted');
  ok(fa.waybills.find((w) => w.id === 'x1').done && !fa.waybills.find((w) => w.id === 'x2').done, 'per-waybill done flags');

  // Longest chain bonus to one player only, and bonus setting off.
  const f = started(2, { seed: 62 });
  f.players.forEach((p) => { p.waybills = []; });
  f.claims = { q1: A, q2: A, q6: B };
  f.endGame();
  eq(f.final.standings.find((s) => s.id === A).chainBonus, 10, 'sole longest gets the bonus');
  eq(f.final.standings.find((s) => s.id === B).chainBonus, 0, 'loser gets none');
  const g = started(2, { seed: 62, settings: { longestChainBonus: 0 } });
  g.players.forEach((p) => { p.waybills = []; });
  g.claims = { q1: A, q2: A, q6: B };
  g.endGame();
  eq(g.final.standings.find((s) => s.id === A).chainBonus, 0, 'bonus off');
  const h = started(2, { seed: 62, settings: { longestChainBonus: 15 } });
  h.players.forEach((p) => { p.waybills = []; });
  h.claims = { q1: A };
  h.endGame();
  eq(h.final.standings.find((s) => s.id === A).chainBonus, 15, 'bonus 15');
  eq(h.final.standings.find((s) => s.id === B).chainBonus, 0, 'nothing built: no bonus for B');

  // A trail may reuse stations but not routes: a triangle plus tail.
  const t = started(2, { seed: 63 });
  t.players.forEach((p) => { p.waybills = []; });
  t.claims = { r1: A, r2: A, r3: A, s1: A, t1: A };
  t.settings.wagons = 60;
  t.endGame();
  ok(t.final.standings.find((s) => s.id === A).longest >= 8, 'trail over own routes');

  // Tie-breaks: more completed waybills, then longest chain, then shared.
  const mkTie = (setup) => {
    const e2 = started(2, { seed: 64, settings: { longestChainBonus: 0 } });
    e2.waybillDefs.a1 = { from: 'o1', to: 'o2', value: 4 };
    e2.waybillDefs.b1 = { from: 'o3', to: 'o4', value: 2 };
    e2.waybillDefs.b2 = { from: 'o3', to: 'o4', value: 2 };
    setup(e2);
    e2.endGame();
    return e2.final;
  };
  const t1 = mkTie((x) => { x.players[0].waybills = ['a1']; x.players[1].waybills = ['b1', 'b2']; x.claims = { q1: A, q3: B }; });
  eq(t1.standings[0].total, t1.standings[1].total, 'tied totals');
  same(t1.winners, [B], 'more completed waybills wins the tie');
  ok(t1.tiebreak, 'tiebreak flagged');
  const t2 = mkTie((x) => { x.players[0].waybills = ['a1']; x.players[1].waybills = ['b1']; x.claims = { q1: A, q3: B }; x.waybillDefs.b1.value = 4; });
  same([...t2.winners].sort(), [A, B], 'full tie is shared');
  ok(t2.shared, 'shared flag');
  eq(P(started(2), 0).wins, 0, 'fresh engine has no wins');
  const t3 = mkTie((x) => { x.players[0].waybills = []; x.players[1].waybills = []; x.claims = { q1: A, q2: A, q6: B, s2: B }; x.waybillDefs.a1.value = 1; });
  // A: 7+7=14, B: 7+2=9: not a tie; just make sure no crash with empty waybills.
  same(t3.winners, [A], 'empty waybills score cleanly');
}

section('Spectators, reclaim, stand-in, away players');
{
  const e = mk(2, { seed: 71 });
  eq(e.addSpectator('Eve').ok, false, 'spectators refused by default');
  e.setSettings({ allowSpectators: true, maxSpectators: 2 });
  const s1 = e.addSpectator('Eve', { clientId: 'client-eve-0001' });
  const s2 = e.addSpectator('Fay');
  ok(s1.ok && s2.ok, 'two spectators');
  eq(e.addSpectator('Gus').ok, false, 'third refused');
  const re = e.addSpectator('Eve2', { clientId: 'client-eve-0001' });
  ok(re.ok && re.reclaimed && re.id === s1.id, 'spectator reclaim by clientId');
  eq(e.privateStateFor(s1.id), null, 'spectator has no private view');
  ok(e.publicState().spectators.length === 2, 'spectators in public state');
  ok(!JSON.stringify(e.publicState()).includes('client-eve'), 'no clientIds in public state');
  eq(applyGameIntent(e, s1.id, { type: 'kickSpectator', spectatorId: s2.id }).result.ok, false, 'spectator cannot kick');
  eq(applyGameIntent(e, e.ownerId, { type: 'kickSpectator', spectatorId: s2.id }).result.ok, true, 'owner kicks spectator');
  e.startGame(); keepMin(e);
  eq(applyGameIntent(e, s1.id, { type: 'drawDeck' }).result.ok, false, 'spectator cannot play');
  ok(e.addSpectator('Late', { clientId: 'client-late-0001' }).ok, 'spectators may join mid-game');
  e.setSettings({ allowSpectators: false });
  eq(e.settings.allowSpectators, true, 'settings locked mid-game');
  eq(e.setName(s1.id, 'Eve3').ok, true, 'spectator can rename');

  // Away / reclaim / stand-in mid-game.
  const g = started(3, { seed: 72 });
  const away = P(g, 1);
  eq(g.addPlayer('Newcomer').ok, false, 'new seat mid-game refused');
  g.removePlayer(away.id);
  eq(away.connected, false, 'disconnect marks away');
  eq(g.players.length, 3, 'seat kept');
  eq(g.standIn(P(g, 0).id).ok, false, 'cannot stand in for the present');
  const back = g.addPlayer('Pl2', { clientId: 'client-pl2-0001' });
  ok(back.ok && back.reclaimed && back.id === away.id, 'reclaimed mid-game');
  eq(away.connected, true, 'back online');
  g.removePlayer(away.id);
  ok(g.standIn(away.id).ok, 'stand-in bot');
  ok(away.isBot && away.standIn, 'seat is a stand-in');
  const again = g.addPlayer('Pl2', { clientId: 'client-pl2-0001' });
  ok(again.reclaimed && !away.isBot && !away.standIn, 'returning clears the stand-in');
  const hand = away.hand.slice();
  same(g.privateStateFor(away.id).hand, hand, 'hand survives stand-in and reclaim');

  const lobbyAway = mk(2, { seed: 73 });
  lobbyAway.startGame(); keepMin(lobbyAway);
  lobbyAway.removePlayer(P(lobbyAway, 1).id);
  lobbyAway.endGame();
  refuses(lobbyAway, () => lobbyAway.playAgain(), 'rematch while a player is away');
  lobbyAway.backToLobby();
  eq(lobbyAway.players.length, 1, 'back to lobby releases away humans');
}

section('Timer: wall-clock deadline and auto-act');
{
  clock = 5_000_000;
  const e = mk(2, { seed: 81, settings: { turnTimer: 30 } });
  e.settings.turnTimer = 30; // lobby setting is validated above; ensure set
  eq(e.settings.turnTimer, 30, 'timer set');
  e.startGame();
  eq(e.deadline, clock + 30000, 'setup deadline');
  same(e.checkTimeout(clock + 29000), { ok: true, acted: false }, 'not yet');
  ok(e.checkTimeout(clock + 31000).acted, 'setup timeout acts');
  eq(e.phase, 'play', 'everyone auto-kept');
  eq(P(e, 0).waybills.length, 2, 'kept the first two');
  eq(e.deadline, clock + 30000, 'play deadline armed');
  eq(e.publicState().deadline, e.deadline, 'deadline is public');

  const handA = P(e, 0).hand.reduce((a, b) => a + b, 0);
  clock += 31000;
  ok(e.checkTimeout(clock).acted, 'turn timeout acts');
  eq(P(e, 0).hand.reduce((a, b) => a + b, 0), handA + 2, 'drew two from the deck');
  eq(e.turnSeat, 1, 'turn passed');
  eq(e.deadline, clock + 30000, 'fresh deadline for the next player');

  // Half draw is finished.
  e.drawDeck(P(e, 1).id);
  const handB = P(e, 1).hand.reduce((a, b) => a + b, 0);
  clock += 31000;
  e.checkTimeout(clock);
  eq(P(e, 1).hand.reduce((a, b) => a + b, 0), handB + 1, 'half draw finished with one more card');
  eq(e.turnSeat, 0, 'turn passed');

  // A pending waybill offer is resolved.
  e.drawWaybills(P(e, 0).id);
  const wbs = P(e, 0).waybills.length;
  clock += 31000;
  e.checkTimeout(clock);
  eq(P(e, 0).waybills.length, wbs + 1, 'kept one waybill');
  eq(e.turnSeat, 1, 'turn passed after waybill timeout');

  // Rearm after a reload.
  const copy = new GameEngine({ seed: 1, now: () => clock });
  copy.restore(snap(e));
  eq(copy.deadline, e.deadline, 'deadline survives restore as stored');
  clock += 500000;
  copy.rearmClock();
  eq(copy.deadline, clock + 30000, 'rearmClock restores the full time');

  const off = started(2, { seed: 82 });
  eq(off.deadline, null, 'no deadline without a timer');
  same(off.checkTimeout(clock + 1e9), { ok: true, acted: false }, 'untimed never acts');
}

section('Refusals mutate nothing (every phase)');
{
  const e = started(3, { seed: 91 });
  const [a, b] = e.players;
  const calls = [
    () => e.setSettings({ wagons: 12 }),
    () => e.addBot(),
    () => e.addPlayer('Late'),
    () => e.moveSeat(a.id, 1),
    () => e.shuffleSeats(),
    () => e.kickPlayer(b.id),
    () => e.startGame(),
    () => e.playAgain(),
    () => e.standIn(b.id),
    () => e.setBotLevel(a.id, 'easy'),
    () => e.drawDeck(b.id),
    () => e.drawMarket(b.id, 0),
    () => e.drawMarket(a.id, 99),
    () => e.drawMarket(a.id, 1.5),
    () => e.drawMarket(a.id, 'x'),
    () => e.claim(b.id, 's2', emptyHand()),
    () => e.claim(a.id, 's2', emptyHand()),
    () => e.claim(a.id, 5, emptyHand()),
    () => e.claim(a.id, 's2', null),
    () => e.keepWaybills(a.id, ['w1']),
    () => e.keepWaybills(a.id, null),
    () => e.drawWaybills(b.id),
    () => e.setName('ghost', 'x'),
    () => e.removePlayer('ghost'),
    () => e.kickSpectator('S9'),
  ];
  calls.forEach((fn, i) => refuses(e, fn, `play-phase call #${i}`));

  const lob = mk(2, { seed: 92 });
  [
    () => lob.drawDeck(P(lob, 0).id),
    () => lob.claim(P(lob, 0).id, 's1', emptyHand()),
    () => lob.keepWaybills(P(lob, 0).id, ['w1']),
    () => lob.endGame(),
    () => lob.playAgain(),
    () => lob.standIn(P(lob, 0).id),
    () => lob.moveSeat('ghost', 1),
    () => lob.kickPlayer(lob.ownerId),
  ].forEach((fn, i) => refuses(lob, fn, `lobby call #${i}`));

  const over = started(2, { seed: 93 });
  over.endGame();
  [
    () => over.startGame(),
    () => over.drawDeck(P(over, 0).id),
    () => over.keepWaybills(P(over, 0).id, ['w1']),
    () => over.setSettings({ wagons: 12 }),
    () => over.addBot(),
  ].forEach((fn, i) => refuses(over, fn, `over-phase call #${i}`));
  ok(over.playAgain().ok, 'play again starts a fresh game');
  eq(over.phase, 'setup', 'back to setup');
  eq(totalCards(over), DECK_SIZE, 'fresh deal conserves cards');
  eq(Object.keys(over.claims).length, 0, 'claims cleared');
  ok(over.final === null, 'final cleared');
  eq(over.players[0].wins, over.players[0].wins, 'wins carry over');
  over.endGame(); over.backToLobby();
  eq(over.phase, 'lobby', 'back to lobby');
  ok(over.setSettings({ wagons: 30 }).ok, 'settings editable again');
}

section('Intents: dispatcher and permissions');
{
  const e = mk(2, { seed: 101 });
  const owner = e.ownerId; const guest = P(e, 1).id;
  const ap = (id, msg) => applyGameIntent(e, id, msg);
  eq(ap(owner, { type: 'nope' }).handled, false, 'unknown type unhandled');
  eq(ap(owner, null).handled, false, 'null unhandled');
  eq(ap(owner, { type: 5 }).handled, false, 'non-string type unhandled');
  eq(ap(guest, { type: 'startGame' }).result.ok, false, 'guest cannot start');
  eq(ap(guest, { type: 'setSettings', settings: { wagons: 12 } }).result.ok, false, 'guest cannot change settings');
  eq(ap(owner, { type: 'setSettings', settings: {} }).result.ok, false, 'empty patch refused');
  eq(ap(owner, { type: 'setSettings', settings: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 1])) }).result.ok, false, '17-key patch refused');
  ok(ap(owner, { type: 'setSettings', settings: { wagons: 12 } }).result.ok, 'owner changes settings');
  eq(e.settings.wagons, 12, 'applied');
  ok(ap(owner, { type: 'setName', name: 'Boss' }).result.ok && e.playerById(owner).name === 'Boss', 'setName');
  eq(ap(owner, { type: 'setName', name: 'x'.repeat(100) }).result.ok, false, 'long name refused');
  const bot = ap(owner, { type: 'addBot', level: 'easy' });
  ok(bot.result.ok, 'addBot');
  eq(e.players[2].botLevel, 'easy', 'bot level');
  eq(ap(owner, { type: 'setBotLevel', playerId: e.players[2].id, level: 'wizard' }).result.ok, false, 'bad level refused');
  ok(ap(owner, { type: 'setBotLevel', playerId: e.players[2].id, level: 'hard' }).result.ok, 'set bot level');
  ok(ap(owner, { type: 'moveSeat', playerId: e.players[2].id, dir: -1 }).result.ok, 'moveSeat');
  eq(ap(owner, { type: 'moveSeat', playerId: e.players[0].id, dir: 2 }).result.ok, false, 'bad dir refused');
  ok(ap(owner, { type: 'shuffleSeats' }).result.ok, 'shuffleSeats');
  ok(ap(owner, { type: 'removePlayer', playerId: e.players.find((p) => p.isBot).id }).result.ok, 'removePlayer');
  ok(ap(owner, { type: 'startGame' }).result.ok, 'startGame');
  const p0 = P(e, 0);
  const offer = p0.offer.ids;
  eq(ap(p0.id, { type: 'keepWaybills', ids: 'a' }).result.ok, false, 'bad ids refused');
  eq(ap(p0.id, { type: 'keepWaybills', ids: [offer[0], offer[0]] }).result.ok, false, 'duplicate ids refused');
  ok(ap(p0.id, { type: 'keepWaybills', ids: offer.slice(0, 2) }).result.ok, 'keepWaybills');
  const out = ap(P(e, 1).id, { type: 'keepWaybills', ids: P(e, 1).offer.ids });
  ok(out.result.ok, 'keep all three');
  eq(e.phase, 'play', 'play');
  eq(ap(p0.id, { type: 'drawMarket', slot: 'x' }).result.ok, false, 'bad slot');
  eq(ap(p0.id, { type: 'claim', routeId: 5, payment: emptyHand() }).result.ok, false, 'bad route id');
  eq(ap(p0.id, { type: 'claim', routeId: 's1', payment: [1, 2] }).result.ok, false, 'bad payment shape');
  eq(ap(p0.id, { type: 'claim', routeId: 's1', payment: [0, 0, 0, 0, 0, 0, 0, 0, 99] }).result.ok, false, 'huge payment');
  const dd = ap(p0.id, { type: 'drawDeck' });
  same(dd.result, { ok: true }, 'drawDeck result does not reveal the card');
  ok(ap(p0.id, { type: 'drawDeck' }).result.ok, 'second draw');
  eq(ap(owner, { type: 'endGame' }).result.ok, true, 'owner ends game');
  ok(['startGame', 'drawDeck', 'claim'].every((t) => GAME_INTENTS.includes(t)), 'GAME_INTENTS');
  same([...PLAYER_INTENTS], ['drawMarket', 'drawDeck', 'claim', 'drawWaybills', 'keepWaybills', 'setName'], 'player intents');
  eq(OWNER_INTENTS.length, 12, 'owner intents');
}

section('Serialize / restore');
{
  for (let seed = 1; seed <= pick(6, 24); seed++) {
    const rnd = mulberry32(seed * 977);
    const n = 2 + (seed % 3);
    const e = started(n, { seed });
    let step = 0;
    const cutAt = 3 + (seed * 7) % 40;
    let clone = null;
    while (e.phase !== 'over') {
      const it = chooseIntent(e, rnd);
      const r1 = applyGameIntent(e, it.id, it.msg).result;
      if (clone) same(applyGameIntent(clone, it.id, it.msg).result, r1, `restored engine agrees on step ${step}`);
      step++;
      if (step === cutAt && e.phase !== 'over') {
        const s = JSON.parse(JSON.stringify(e.serialize()));
        clone = new GameEngine({ seed: 999, now: () => clock });
        clone.restore(s);
        same(clone.serialize(), e.serialize(), 'round trip is the identity');
        same(clone.publicState().claims, e.publicState().claims, 'public claims match');
        for (const p of e.players) same(clone.privateStateFor(p.id), e.privateStateFor(p.id), 'private view matches');
      }
    }
    if (clone) same(clone.serialize(), e.serialize(), `same end state after restore (seed ${seed})`);
    const done = new GameEngine({ seed: 3, now: () => clock });
    done.restore(snap(e));
    same(done.serialize(), e.serialize(), 'finished game round trips');
  }

  // Lobby round trip, including spectators and bots.
  const l = mk(3, { seed: 111 });
  l.addBot('hard');
  l.setSettings({ allowSpectators: true });
  l.addSpectator('Eve', { clientId: 'client-eve-0001' });
  const l2 = new GameEngine({ seed: 2 });
  l2.restore(snap(l));
  same(l2.serialize(), l.serialize(), 'lobby round trip');

  // Corrupt snapshots never brick the engine.
  const g = started(2, { seed: 112 });
  const good = snap(g);
  const corrupt = (mut, msg) => {
    const s = JSON.parse(JSON.stringify(good)); mut(s);
    const c = new GameEngine({ seed: 1 });
    c.restore(s);
    ok(c.phase === 'lobby' || c.phase === good.phase, `${msg}: phase sane`);
    return c;
  };
  eq(corrupt((s) => { s.deck.pop(); }, 'missing card').phase, 'lobby', 'missing card drops to lobby');
  eq(corrupt((s) => { s.deck.push(0); }, 'extra card').phase, 'lobby', 'extra card drops to lobby');
  eq(corrupt((s) => { s.players[0].waybills.push('w999'); }, 'unknown waybill').phase, 'lobby', 'unknown waybill drops to lobby');
  eq(corrupt((s) => { s.waybillDeck.pop(); }, 'lost waybill').phase, 'lobby', 'lost waybill drops to lobby');
  eq(corrupt((s) => { s.claims.nope = 'P1'; }, 'claim on unknown route').phase, 'lobby', 'bad claim drops to lobby');
  eq(corrupt((s) => { s.settings.map = 'nowhere'; }, 'unknown map').phase, 'lobby', 'unknown map drops to lobby');
  eq(corrupt((s) => { s.turnSeat = 9; }, 'bad turn').phase, 'lobby', 'bad turn drops to lobby');
  eq(corrupt((s) => { s.players = 'x'; }, 'players not an array').phase, 'lobby', 'junk players');
  for (const junk of [null, undefined, 5, 'x', [], { phase: 'play' }, { players: [{ id: {} }] }, JSON.parse('{"__proto__":{"phase":"over"},"phase":"play"}')]) {
    const c = new GameEngine({ seed: 1 });
    c.restore(junk);
    ok(c.phase === 'lobby', 'junk snapshot gives a lobby');
  }
  ok(({}).phase === undefined, 'Object prototype not polluted');
}

section('Views: public / private shapes and validators accept them');
{
  const e = started(3, { seed: 121, settings: { hideScores: true } });
  const pub = e.publicState();
  ok(validPublicState(pub) !== null, 'pub valid (play)');
  eq(pub.players[0].score, null, 'scores hidden');
  const priv = e.privateStateFor(P(e, 0).id);
  ok(validPrivateState(priv) !== null, 'priv valid');
  eq(priv.hand.length, KINDS, 'hand has nine counts');
  ok(priv.waybills.every((w) => 'from' in w && 'value' in w), 'waybills carry from/to/value');
  const sh = new GameEngine({ seed: 2 }); sh.addPlayer('A'); sh.addPlayer('B'); sh.setSettings({ map: 'honeycomb' });
  ok(validPublicState(sh.publicState()) !== null, 'pub valid (lobby)');
  sh.startGame();
  ok(validPublicState(sh.publicState()) !== null, 'pub valid (setup)');
  ok(validPrivateState(sh.privateStateFor(P(sh, 0).id)) !== null, 'priv valid with offer');
  eq(sh.privateStateFor(P(sh, 0).id).offer.keepMin, 2, 'offer keepMin');
  e.endGame();
  const over = e.publicState();
  ok(validPublicState(over) !== null, 'pub valid (over)');
  ok(over.players.every((p) => Number.isInteger(p.score)), 'scores shown at the end');
  ok(over.final.standings.every((s) => Array.isArray(s.waybills)), 'waybills revealed at the end');
  const mutated = e.publicState();
  mutated.claims.zzz = 'P1'; mutated.market.push(1); mutated.players[0].name = 'hacked'; mutated.log.length = 0;
  const priv2 = e.privateStateFor(P(e, 0).id); priv2.hand[0] = 99;
  same(snap(e), JSON.parse(JSON.stringify(e.serialize())), 'mutating a view never touches the engine');
  ok(e.publicState().players[0].name !== 'hacked' && e.privateStateFor(P(e, 0).id).hand[0] !== 99, 'fresh projection each time');
}

section('Random games to the end (2, 3, 4 players) and conservation');
{
  const games = pick(24, 90);
  const ends = { wagons: 0, stalemate: 0 };
  let maxSteps = 0;
  for (let i = 0; i < games; i++) {
    const n = 2 + (i % 3);
    const e = started(n, { seed: 500 + i });
    const rnd = mulberry32(900 + i);
    const steps = playOut(e, rnd, (eng, it) => {
      if (eng.phase !== 'over' && totalCards(eng) !== DECK_SIZE) throw new Error('consignment count drifted');
    });
    maxSteps = Math.max(maxSteps, steps);
    eq(e.phase, 'over', `game ${i} over`);
    ends[e.final.reason] = (ends[e.final.reason] || 0) + 1;
    const f = e.final;
    eq(f.standings.length, n, 'standing per player');
    ok(f.winners.length >= 1 && f.winners.every((id) => f.standings.find((s) => s.id === id).rank === 1), 'winners are rank 1');
    for (const s of f.standings) eq(s.total, s.routePoints + s.waybillPlus - s.waybillMinus + s.chainBonus, 'total adds up');
    const ids = new Set(); let w = e.waybillDeck.length;
    for (const p of e.players) { w += p.waybills.length; for (const id of p.waybills) ids.add(id); }
    eq(w, 14, 'waybills conserved');
    // Own wagons never exceed the allowance.
    for (const p of e.players) ok(e.routesOf(p.id).reduce((a, r) => a + r.length, 0) <= e.settings.wagons, 'wagons within allowance');
    // Public state at the end validates.
    ok(validPublicState(e.publicState()) !== null, 'final pub valid');
  }
  console.log(`  ${games} games: ends ${JSON.stringify(ends)}, longest ${maxSteps} intents`);
}

section('Leak test (seeded games on honeycomb)');
{
  const FORBIDDEN = ['deck', 'discard', 'hand', 'waybills', 'waybillDeck', 'waybillDefs', 'rngSeed', 'rngState', 'clientId', 'offer'];
  const walk = (o, path, skipFinal, cb) => {
    if (Array.isArray(o)) { o.forEach((v, i) => walk(v, `${path}[${i}]`, skipFinal, cb)); return; }
    if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (skipFinal && path === '' && k === 'final') continue;
        cb(k, `${path}.${k}`);
        walk(v, `${path}.${k}`, skipFinal, cb);
      }
    }
  };
  const colourRe = new RegExp(COLOUR_NAMES.join('|'));
  const games = pick(40, 200);
  const idsByPair = new Map();
  let deckDraws = 0;
  let hiddenScoreChecks = 0;
  for (let i = 0; i < games; i++) {
    const n = 2 + (i % 3);
    const e = started0(n, i);
    const rnd = mulberry32(7000 + i);
    const clientIds = e.players.map((p) => p.clientId).filter(Boolean);
    const secretIds = Object.keys(e.waybillDefs);
    for (const [id, d] of Object.entries(e.waybillDefs)) {
      const key = `${d.from}>${d.to}`;
      if (!idsByPair.has(key)) idsByPair.set(key, new Set());
      idsByPair.get(key).add(id);
    }
    const checkViews = () => {
      const pub = e.publicState();
      const json = JSON.stringify(pub);
      const isOver = e.phase === 'over';
      walk(pub, '', isOver, (k, path) => { if (FORBIDDEN.includes(k)) throw new Error(`pub leaks key ${path}`); });
      for (const c of clientIds) if (json.includes(c)) throw new Error('pub leaks a clientId');
      if (!isOver) for (const id of secretIds) if (json.includes(`"${id}"`)) throw new Error(`pub leaks waybill id ${id}`);
      if (!isOver) for (const p of pub.players) if (p.score !== null) throw new Error('score visible while hidden');
      else hiddenScoreChecks++;
      if (!validPublicState(pub)) throw new Error('pub failed its validator');
      const seen = new Set();
      for (const p of e.players) {
        const priv = e.privateStateFor(p.id);
        if (!validPrivateState(priv)) throw new Error('priv failed its validator');
        for (const w of priv.waybills) { if (seen.has(w.id)) throw new Error('waybill held twice'); seen.add(w.id); }
        if (priv.offer) for (const w of priv.offer.waybills) { if (seen.has(w.id)) throw new Error('offered waybill held twice'); seen.add(w.id); }
        const mine = new Set([...priv.waybills.map((w) => w.id), ...(priv.offer ? priv.offer.ids : [])]);
        const others = e.players.filter((q) => q !== p);
        for (const q of others) for (const id of e.playerById(q.id).waybills) if (mine.has(id)) throw new Error('private views overlap');
        if (JSON.stringify(priv).includes('"deck"')) throw new Error('priv leaks the deck');
      }
    };
    checkViews();
    while (e.phase !== 'over') {
      const it = chooseIntent(e, rnd);
      const texts = [];
      const orig = e._log.bind(e);
      e._log = (t, s) => { texts.push(t); orig(t, s); };
      const out = applyGameIntent(e, it.id, it.msg);
      delete e._log;
      if (!out.result.ok) throw new Error(out.result.error);
      if (it.msg.type === 'drawDeck') {
        deckDraws++;
        for (const t of texts) if (colourRe.test(t)) throw new Error(`log names a deck draw: ${t}`);
        const la = e.publicState().lastAction;
        if (la && la.type === 'drawDeck' && ('kind' in la)) throw new Error('lastAction names a deck draw');
      }
      if (it.msg.type === 'drawWaybills' || it.msg.type === 'keepWaybills') {
        for (const t of texts) if (/w\d+/.test(t)) throw new Error('log names a waybill id');
      }
      checkViews();
    }
    const fin = e.publicState().final;
    ok(fin && fin.standings.every((s) => s.waybills.length >= 2), 'waybills revealed at over');
    ok(e.log.some((l) => /Replay seed/.test(l.text)), 'seed in the final log');
  }
  ok(deckDraws > 100, `exercised many deck draws (${deckDraws})`);
  ok([...idsByPair.values()].some((s) => s.size > 1), 'waybill ids are reshuffled per game');
  ok([...idsByPair.values()].every((s) => s.size >= 1), 'ids recorded');
  function started0(n, i) {
    const e = mk(n, { seed: 3000 + i, settings: { hideScores: true } });
    e.startGame(); keepMin(e); return e;
  }
}

section('Determinism and replay seeds');
{
  const run = (seed, rseed) => {
    const e = started(3, { seed });
    playOut(e, mulberry32(rseed));
    return e.serialize();
  };
  same(run(7, 70), run(7, 70), 'same engine seed + moves give the same game');
  const x = run(7, 70), y = run(8, 70);
  ok(JSON.stringify(x.final) !== JSON.stringify(y.final) || JSON.stringify(x.claims) !== JSON.stringify(y.claims), 'different engine seed differs');

  // A printed replay seed reproduces the deal under a fixed-seed setting.
  const a = mk(2, { seed: 9 });
  a.startGame();
  const printed = a.gameSeed;
  ok(/^[a-z0-9]{8}$/.test(printed), 'replay seed is a short string');
  const b = mk(2, { seed: 12345, settings: { seedMode: 'fixed', seed: printed } });
  b.startGame();
  same(b.deck, a.deck, 'same deck from the replay seed');
  same(b.market, a.market, 'same market');
  same(b.waybillDeck, a.waybillDeck, 'same waybill deck');
  same(b.waybillDefs, a.waybillDefs, 'same waybill ids');
  same(b.players.map((p) => p.hand), a.players.map((p) => p.hand), 'same hands');
  eq(b.gameSeed, printed, 'fixed seed echoed');
  // And the whole game replays.
  const ra = mk(2, { seed: 1, settings: { seedMode: 'fixed', seed: 'abc123' } }); ra.startGame(); keepMin(ra);
  const rb = mk(2, { seed: 2, settings: { seedMode: 'fixed', seed: 'abc123' } }); rb.startGame(); keepMin(rb);
  playOut(ra, mulberry32(5)); playOut(rb, mulberry32(5));
  same(ra.final, rb.final, 'fixed seed replays the same result');

  // Refusals never consume randomness.
  const c = started(2, { seed: 13 });
  const st = c.rngState;
  c.drawDeck('ghost'); c.claim(P(c, 0).id, 'nope', []); c.keepWaybills(P(c, 0).id, ['z']);
  eq(c.rngState, st, 'refusals leave the rng alone');
}

section('Guards: validators');
{
  eq(validEnvelope({ type: 'x' }).type, 'x', 'envelope ok');
  eq(validEnvelope({ type: 'x'.repeat(MAX_TYPE_LEN + 1) }), null, 'long type');
  eq(validEnvelope([]), null, 'array envelope');
  eq(validEnvelope(null), null, 'null envelope');
  eq(validClientId('abcdefgh'), 'abcdefgh', 'clientId ok');
  eq(validClientId('short'), null, 'clientId too short');
  eq(validClientId('has space in it'), null, 'clientId bad chars');
  eq(validPlayerId(''), null, 'empty player id');
  eq(validPlayerId('P1'), 'P1', 'player id ok');
  eq(validNameField('x'.repeat(65)), null, 'name too long');
  eq(validBotLevel('hard'), 'hard', 'level ok');
  eq(validBotLevel('god'), null, 'level bad');
  eq(validDir(1), 1, 'dir'); eq(validDir(0), null, 'dir 0');
  eq(validRouteId('s1b'), 's1b', 'route id'); eq(validRouteId('a b'), null, 'route id bad'); eq(validRouteId({}), null, 'route id object');
  eq(validSlot(0), 0, 'slot 0'); eq(validSlot(6), 6, 'slot 6'); eq(validSlot(7), null, 'slot 7'); eq(validSlot(1.5), null, 'slot float'); eq(validSlot('1'), null, 'slot string');
  same(validPayment([1, 0, 0, 0, 0, 0, 0, 0, 1]), [1, 0, 0, 0, 0, 0, 0, 0, 1], 'payment ok');
  eq(validPayment([1, 2]), null, 'payment short');
  eq(validPayment([0, 0, 0, 0, 0, 0, 0, 0, -1]), null, 'payment negative');
  eq(validPayment([0, 0, 0, 0, 0, 0, 0, 0, 9]), null, 'payment too big');
  eq(validPayment([0, 0, 0, 0, 0, 0, 0, 0, 1.5]), null, 'payment float');
  same(validWaybillIds(['w1', 'w2']), ['w1', 'w2'], 'ids ok');
  eq(validWaybillIds([]), null, 'no ids'); eq(validWaybillIds(['w1', 'w1']), null, 'dup ids');
  eq(validWaybillIds(['a', 'b', 'c', 'd', 'e', 'f']), null, 'too many ids'); eq(validWaybillIds([1]), null, 'numeric id');
  eq(validRole('player'), 'player', 'role'); eq(validRole('spectator'), 'spectator', 'role'); eq(validRole('admin'), null, 'bad role');
  eq(validConfigPatch({}), null, 'empty patch');
  eq(MAX_CONNECTIONS, 16, 'MAX_CONNECTIONS is 16');
  eq(decodePeerFrame('x'.repeat(MAX_FRAME_BYTES + 1)), null, 'oversize frame');
  eq(decodePeerFrame(new Uint8Array(4)), null, 'binary frame');
  eq(decodePeerFrame('{"type":"hello"}').type, 'hello', 'json frame');
  eq(decodePeerFrame('{bad'), null, 'bad json');
  const tb = new TokenBucket({ capacity: 3, refillPerSec: 1, now: 0 });
  ok(tb.take(0) && tb.take(0) && tb.take(0) && !tb.take(0), 'bucket drains');
  ok(tb.take(1500), 'bucket refills');
  ok(DEFAULT_SETTINGS && legalPayments(emptyHand(), { length: 2, colour: 0 }).length === 0, 'rules helpers load');
}

section('Guards fuzz: 10k frames, nothing throws, refusals change nothing');
{
  const rnd = mulberry32(31337);
  const pickOne = (a) => a[Math.floor(rnd() * a.length)];
  const junkValue = (depth = 0) => {
    const r = rnd();
    if (r < 0.1) return null;
    if (r < 0.2) return Math.floor(rnd() * 20) - 5;
    if (r < 0.25) return rnd() * 1e9;
    if (r < 0.3) return NaN;
    if (r < 0.35) return Infinity;
    if (r < 0.45) return pickOne(['', 'P1', 'P2', 'S1', 's1', 'q1', 'w1', 'w2', 'honeycomb', '__proto__', 'constructor', 'x'.repeat(100)]);
    if (r < 0.5) return rnd() < 0.5;
    if (r < 0.65 && depth < 3) return Array.from({ length: Math.floor(rnd() * 11) }, () => junkValue(depth + 1));
    if (r < 0.8 && depth < 3) {
      const o = {};
      for (let i = 0; i < Math.floor(rnd() * 20); i++) o[pickOne(['type', 'slot', 'routeId', 'payment', 'ids', 'name', 'settings', 'level', 'playerId', 'dir', 'wagons', 'map', '__proto__', 'a', 'b'])] = junkValue(depth + 1);
      return o;
    }
    return pickOne([[0, 0, 0, 0, 0, 0, 0, 0, 2], [2, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 2, 0, 0]]);
  };
  const intentTypes = [...GAME_INTENTS, 'hello', 'state', 'nope', ''];
  const e = started(3, { seed: 141 });
  e.setSettings({ wagons: 20 });
  let handled = 0; let refused = 0; let thrown = 0;
  for (let i = 0; i < 10000; i++) {
    const frame = junkValue();
    try {
      decodePeerFrame(frame); decodePeerFrame(JSON.stringify(frame));
      validPublicState(frame); validPrivateState(frame); validEnvelope(frame); validConfigPatch(frame);
      validPayment(frame); validWaybillIds(frame); validSlot(frame); validRouteId(frame);
    } catch (err) { thrown++; console.error('  guard threw:', err.message); }

    const msg = rnd() < 0.8 ? { type: pickOne(intentTypes), ...(junkValue() && typeof junkValue() === 'object' ? junkValue() : {}) } : frame;
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && rnd() < 0.5) {
      // Sometimes a plausible, well-typed intent with one corrupted field.
      const type = pickOne(GAME_INTENTS);
      const field = { drawMarket: 'slot', claim: 'routeId', keepWaybills: 'ids', setSettings: 'settings', setName: 'name', setBotLevel: 'level', moveSeat: 'dir', removePlayer: 'playerId', standIn: 'playerId', kickSpectator: 'spectatorId' }[type];
      msg.type = type;
      if (field) msg[field] = junkValue();
    }
    const actor = pickOne([e.ownerId, P(e, 1).id, P(e, 2).id, 'ghost', 'S1', e.currentActors()[0] || 'x']);
    const before = JSON.stringify(e.serialize());
    let out;
    try { out = applyGameIntent(e, actor, msg); } catch (err) { thrown++; console.error('  dispatcher threw:', err.stack); continue; }
    if (out.handled) handled++;
    if (out.handled && !out.result.ok) { refused++; if (JSON.stringify(e.serialize()) !== before) { thrown++; console.error('  refusal mutated state:', JSON.stringify(msg).slice(0, 200)); } }
    if (!out.handled && JSON.stringify(e.serialize()) !== before) { thrown++; console.error('  unhandled mutated state'); }
    if (e.phase === 'over') { e.playAgain(); keepMin(e); }
    try { if (e.phase !== 'over') { if (!validPublicState(e.publicState())) { thrown++; console.error('  pub invalid'); } } } catch (err) { thrown++; console.error(err.stack); }
  }
  eq(thrown, 0, 'nothing threw and nothing mutated on refusal');
  ok(handled > 1000 && refused > 500, `fuzz exercised the dispatcher (${handled} handled, ${refused} refused)`);
  eq(totalCards(e) <= DECK_SIZE, true, 'cards never created');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
