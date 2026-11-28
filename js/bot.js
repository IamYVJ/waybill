// ============================================================================
// bot.js — The bots. Pure choosers over a public state plus the bot's own
// private view, and the driver that paces them.
//
// chooseIntent(pub, priv, map, level, rng) returns an intent object
// ({type:'keepWaybills',ids} | {type:'drawMarket',slot} | {type:'drawDeck'} |
// {type:'claim',routeId,payment} | {type:'drawWaybills'}) or null when the bot
// has nothing to do. It reads ONLY `pub`, the bot's own `priv` and the static
// `map`; it never touches the engine and never mutates its inputs. The driver
// owns the clock: choosers take no time argument and the engine has no timers.
//
// How a bot thinks: it finds the cheapest open path for each unfinished
// waybill (its own routes cost 0; routes claimed by others, closed twins and
// dropped routes are impassable), picks which waybills it can afford with the
// wagons it has left, and turns the paths into a to-do list of routes.
//   Easy    chases one waybill at a time, claims any affordable route on its
//           path, otherwise draws a needed face-up colour or the deck.
//   Medium  plans every waybill it can afford, claims bottleneck routes first
//           (then the longest), drafts the colours its plan needs, takes a
//           face-up Any when nothing it needs is showing, and asks for new
//           waybills only when it has finished and has wagons to spare.
//   Hard    Medium plus: weighs rivals' likely needs (inferred from their
//           public claims), races or blocks them, spends spare wagons on long
//           routes and extends its longest chain late.
// ============================================================================

import {
  ANY, COLOURS, KINDS, routePoints, legalPayments, randInt, botLevelFor,
} from './rules.js';
import { dijkstra, longestTrail } from './graph.js';
import { applyGameIntent } from './intents.js';
import { PHASES } from './state.js';

export const BOT_THINK_MS = 900;          // pause before a play move
export const BOT_ROUND_START_MS = 1800;   // first move after the waybills are kept: time to look at the board
export const BOT_SET_MS = 700;            // pause per waybill choice

const HARD_STEP = 2;
const EASY_NEW_WAYBILL = 0.5;   // chance Easy asks for new waybills when it has finished
const EASY_SKIP = 0.15;         // chance Easy draws instead of claiming
const EASY_BLIND = 0.5;        // chance Easy ignores the face-up colours it needs
const MEDIUM_SKIP = 0.1;       // chance Medium draws instead of claiming
const EASY_STRAY = 0.5;        // chance Easy grabs any payable route, plan or not
const HARD_NEW_WAYBILL_WAGONS = 10;
const HARD_NEW_WAYBILL_TURNS = 8;

// --- Context ---------------------------------------------------------------

function buildContext(pub, priv, map, level) {
  const me = priv.playerId;
  const seat = pub.players.findIndex((p) => p.id === me);
  const claims = pub.claims || {};
  const closed = new Set(pub.closed || []);
  const dropped = new Set(pub.dropped || []);
  const byId = new Map(map.routes.map((r) => [r.id, r]));
  const sibs = new Map();
  for (const r of map.routes) {
    if (!r.pair) continue;
    if (!sibs.has(r.pair)) sibs.set(r.pair, []);
    sibs.get(r.pair).push(r.id);
  }
  const siblingsOf = (r) => (r.pair ? sibs.get(r.pair).filter((id) => id !== r.id) : []);
  const own = new Set();
  for (const [rid, pid] of Object.entries(claims)) if (pid === me) own.add(rid);
  const blocked = new Set();                       // open twins I may not take
  for (const id of own) for (const s of siblingsOf(byId.get(id))) if (!(s in claims)) blocked.add(s);

  const ctx = {
    pub, priv, map, me, seat, claims, closed, dropped, byId, own, siblingsOf,
    wagons: seat >= 0 ? pub.players[seat].wagons : 0,
    hand: priv.hand,
    // Roughly how many turns remain before somebody runs out of wagons (Hard only).
    turnCap: Math.max(0, Math.min(...pub.players.map((p) => p.wagons)) - ((pub.settings && pub.settings.endThreshold) || 0)) / 1.15 + priv.hand.reduce((a, b) => a + b, 0) / 2,
    handSize: priv.hand.reduce((a, b) => a + b, 0),
    // Routes anyone could still pass through, from my point of view.
    passable(r) {
      if (dropped.has(r.id)) return false;
      const c = claims[r.id];
      if (c !== undefined) return c === me;
      return !closed.has(r.id) && !blocked.has(r.id);
    },
    // Routes I could claim (ignoring cards).
    claimable(r) {
      return !dropped.has(r.id) && !(r.id in claims) && !closed.has(r.id) && !blocked.has(r.id) && r.length <= ctx.wagons;
    },
    // Hard counts every route as a turn spent claiming, so a few long routes beat many short ones.
    cost(r) { return own.has(r.id) ? 0 : r.length + (level === 'hard' ? HARD_STEP : 0); },
  };
  return ctx;
}

function pathFor(ctx, from, to, extra = null) {
  return dijkstra(ctx.map.routes, from, to, {
    filter: extra ? (r) => ctx.passable(r) && extra(r) : (r) => ctx.passable(r),
    cost: ctx.cost,
  });
}

// --- Planning --------------------------------------------------------------

/** Unfinished waybills with their cheapest path, cheapest first. Unreachable ones are dropped. */
function reachable(ctx, waybills) {
  const out = [];
  for (const w of waybills) {
    if (w.done) continue;
    const p = pathFor(ctx, w.from, w.to);
    if (p) out.push({ wb: w, path: p.path, cost: p.cost });
  }
  out.sort((a, b) => a.cost - b.cost || b.wb.value - a.wb.value);
  return out;
}

/**
 * Chooses the waybills worth chasing. Easy: the single cheapest. Others: greedy
 * by value per marginal wagon (sharing routes is free), within `budget` wagons.
 * Returns { chosen: [{wb,path,cost}], routes: Map<routeId, route>, remaining }.
 */
function makePlan(ctx, waybills, level, budget) {
  const list = reachable(ctx, waybills);
  const chosen = [];
  const routes = new Map();
  const marginal = (item) => {
    let m = 0;
    for (const id of item.path) if (!ctx.own.has(id) && !routes.has(id)) m += ctx.byId.get(id).length;
    return m;
  };
  const add = (item) => {
    chosen.push(item);
    for (const id of item.path) if (!ctx.own.has(id)) routes.set(id, ctx.byId.get(id));
  };
  if (level === 'easy') {
    const order = new Map(waybills.map((w, i) => [w.id, i]));
    const pick = list.filter((it) => it.cost <= budget).sort((a, b) => order.get(a.wb.id) - order.get(b.wb.id))[0];
    if (pick) add(pick);
  } else {
    const left = list.slice();
    while (left.length) {
      let bi = -1, bs = -Infinity, bm = 0;
      for (let i = 0; i < left.length; i++) {
        const m = marginal(left[i]);
        const total = [...routes.values()].reduce((a, r) => a + r.length, 0);
        if (total + m > budget) continue;
        if (level === 'hard') {
          let t = 0;
          for (const r of routes.values()) t += r.length / 2 + 1;
          for (const id of left[i].path) if (!ctx.own.has(id) && !routes.has(id)) t += ctx.byId.get(id).length / 2 + 1;
          if (t > ctx.turnCap) continue;
        }
        let gain = left[i].wb.value;
        let turns = m;
        if (level === 'hard') {
          turns = 0;
          for (const id of left[i].path) {
            if (ctx.own.has(id) || routes.has(id)) continue;
            const len = ctx.byId.get(id).length;
            gain += routePoints(len);
            turns += len / 2 + 1;
          }
        }
        const s = m === 0 ? 1e6 + left[i].wb.value : gain / turns;
        if (s > bs) { bs = s; bi = i; bm = m; }
      }
      if (bi < 0) break;
      add(left[bi]);
      left.splice(bi, 1);
      void bm;
    }
  }
  let remaining = 0;
  for (const r of routes.values()) remaining += r.length;
  return { chosen, routes, remaining };
}

// How badly the plan suffers if route `r` is lost: extra wagons on the best detour.
function criticality(ctx, plan, r) {
  let worst = 0;
  for (const it of plan.chosen) {
    if (!it.path.includes(r.id)) continue;
    const alt = pathFor(ctx, it.wb.from, it.wb.to, (x) => x.id !== r.id);
    const delta = alt ? Math.max(0, alt.cost - it.cost) : 12;
    if (delta > worst) worst = delta;
  }
  return worst;
}

// Routes a rival probably wants: cheap links between stations they already touch.
// Returns Map<routeId, impact>: how many extra wagons the rival would need if it lost the route.
function contestedRoutes(ctx) {
  const out = new Map();
  const routes = ctx.map.routes;
  ctx.pub.players.forEach((p, seat) => {
    if (seat === ctx.seat) return;
    const theirs = routes.filter((r) => ctx.claims[r.id] === p.id);
    if (theirs.length < 2) return;
    const stations = [...new Set(theirs.flatMap((r) => [r.from, r.to]))];
    if (stations.length > 14) return;
    const ownedSet = new Set(theirs.map((r) => r.id));
    const parent = new Map(stations.map((s) => [s, s]));
    const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
    for (const r of theirs) parent.set(find(r.from), find(r.to));
    const theirFilter = (r) => !ctx.dropped.has(r.id) && (ownedSet.has(r.id) || (!(r.id in ctx.claims) && !ctx.closed.has(r.id)));
    const theirCost = (r) => (ownedSet.has(r.id) ? 0 : r.length);
    const found = [];
    for (let i = 0; i < stations.length; i++) {
      for (let j = i + 1; j < stations.length; j++) {
        if (find(stations[i]) === find(stations[j])) continue;
        const d = dijkstra(routes, stations[i], stations[j], { filter: theirFilter, cost: theirCost });
        if (d && d.cost > 0 && d.cost <= 8) found.push(d);
      }
    }
    found.sort((x, y) => x.cost - y.cost);
    for (const d of found.slice(0, 24)) {
      for (const id of d.path) {
        if (ownedSet.has(id)) continue;
        const a = d.stations[0], z = d.stations[d.stations.length - 1];
        const alt = dijkstra(routes, a, z, { filter: (r) => r.id !== id && theirFilter(r), cost: theirCost });
        const impact = alt ? Math.max(0, alt.cost - d.cost) : 12;
        if (impact > (out.get(id) || 0) || !out.has(id)) out.set(id, impact);
      }
    }
  });
  return out;
}

// --- Offers ----------------------------------------------------------------

function subsets(items, minSize) {
  const out = [];
  const n = items.length;
  for (let mask = 1; mask < (1 << n); mask++) {
    const s = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) s.push(items[i]);
    if (s.length >= minSize) out.push(s);
  }
  return out;
}

function chooseKeep(ctx, level, rng) {
  const offer = ctx.priv.offer;
  const min = Math.max(1, Math.min(offer.keepMin, offer.waybills.length));
  const wbs = offer.waybills;
  if (level === 'easy') {
    const scored = wbs.map((w) => {
      const p = pathFor(ctx, w.from, w.to);
      return { w, cost: p ? p.cost : 99 };
    }).sort((a, b) => a.cost - b.cost || b.w.value - a.w.value);
    return { type: 'keepWaybills', ids: scored.slice(0, min).map((s) => s.w.id) };
  }
  const existing = ctx.priv.waybills.filter((w) => !w.done);
  const pace = level === 'hard' ? 1.0 : 0.3;
  let best = null, bestScore = -Infinity;
  for (const sub of subsets(wbs, min)) {
    const plan = makePlan(ctx, [...existing, ...sub], level, ctx.wagons * 0.95);
    const planned = new Set(plan.chosen.map((c) => c.wb.id));
    let score = 0;
    for (const w of sub) {
      if (planned.has(w.id)) {
        const it = plan.chosen.find((c) => c.wb.id === w.id);
        score += w.value - pace * it.cost;
      } else score -= w.value;
    }
    score += rng() * 0.01;
    if (score > bestScore) { bestScore = score; best = sub; }
  }
  return { type: 'keepWaybills', ids: best.map((w) => w.id) };
}

// --- Claiming --------------------------------------------------------------

function affordableRoutes(ctx) {
  const out = [];
  for (const r of ctx.map.routes) {
    if (!ctx.claimable(r)) continue;
    const payments = legalPayments(ctx.hand, r);
    if (payments.length) out.push({ route: r, payments });
  }
  return out;
}

// Colours the plan still wants: want[c] = cards short for coloured routes.
function wantedColours(ctx, planRoutes) {
  const want = new Array(COLOURS).fill(0);
  for (const r of planRoutes) if (r.colour !== null && r.colour !== undefined) want[r.colour] += r.length;
  for (let c = 0; c < COLOURS; c++) want[c] = Math.max(0, want[c] - ctx.hand[c]);
  return want;
}

// Cheapest payment: fewest Any, then the colour the plan wants least (keeps useful cards).
function bestPayment(payments, want) {
  let best = payments[0], bs = Infinity;
  for (const p of payments) {
    let c = -1;
    for (let k = 0; k < COLOURS; k++) if (p[k] > 0) c = k;
    const s = p[ANY] * 1000 + (c >= 0 ? want[c] * 10 - p[c] * 0.01 : 0);
    if (s < bs) { bs = s; best = p; }
  }
  return best;
}

function claimIntent(ctx, item, want, easyRng = null) {
  // Easy pays with whatever comes first at random, wild cards included.
  if (easyRng) return { type: 'claim', routeId: item.route.id, payment: item.payments[randInt(easyRng, item.payments.length)].slice() };
  return { type: 'claim', routeId: item.route.id, payment: bestPayment(item.payments, want).slice() };
}

// --- Drawing ---------------------------------------------------------------

function deckAvailable(pub) { return (pub.deckCount || 0) + (pub.discardCount || 0) > 0; }

function drawChoice(ctx, level, rng, targets, want, drawn) {
  const market = ctx.pub.market;
  const hand = ctx.hand;
  const slotOf = (pred) => market.findIndex((k, i) => k !== null && k !== undefined && pred(k, i));
  const wantColours = [];
  for (const r of targets) {
    let c;
    if (r.colour !== null && r.colour !== undefined) c = r.colour;
    else {
      c = 0;
      for (let k = 1; k < COLOURS; k++) if (hand[k] > hand[c] || (hand[k] === hand[c] && market.includes(k) && !market.includes(c))) c = k;
    }
    if (!wantColours.includes(c) && hand[c] + hand[ANY] < r.length + (drawn ? 0 : 0)) wantColours.push(c);
  }
  for (let c = 0; c < COLOURS; c++) if (want[c] > 0 && !wantColours.includes(c)) wantColours.push(c);


  if (level === 'easy') {
    if (rng() > EASY_BLIND) {
      for (const c of wantColours) {
        const s = slotOf((k) => k === c);
        if (s >= 0) return { type: 'drawMarket', slot: s };
      }
    }
    return deckAvailable(ctx.pub) ? { type: 'drawDeck' } : fallbackDraw(ctx, drawn);
  }
  for (const c of wantColours) {
    const s = slotOf((k) => k === c);
    if (s >= 0) return { type: 'drawMarket', slot: s };
  }
  if (!drawn && wantColours.length) {
    const s = slotOf((k) => k === ANY);
    if (s >= 0) return { type: 'drawMarket', slot: s };
  }
  if (!wantColours.length) {
    // Nothing planned: bank the colour we hold most of.
    let c = 0;
    for (let k = 1; k < COLOURS; k++) if (hand[k] > hand[c]) c = k;
    const s = slotOf((k) => k === c);
    if (s >= 0 && hand[c] > 0) return { type: 'drawMarket', slot: s };
  }
  return deckAvailable(ctx.pub) ? { type: 'drawDeck' } : fallbackDraw(ctx, drawn);
}

function fallbackDraw(ctx, drawn) {
  const market = ctx.pub.market;
  let s = market.findIndex((k) => k !== null && k !== undefined && k !== ANY);
  if (s < 0 && !drawn) s = market.findIndex((k) => k === ANY);
  if (s >= 0) return { type: 'drawMarket', slot: s };
  return deckAvailable(ctx.pub) ? { type: 'drawDeck' } : null;
}

// --- Turn ------------------------------------------------------------------

function playTurn(ctx, level, rng) {
  const { pub, hand } = ctx;
  const drawn = pub.turn ? pub.turn.drawn : 0;
  const endThreshold = (pub.settings && pub.settings.endThreshold) || 0;

  // Second card of a draw: the only legal moves are draws.
  const waybills = ctx.priv.waybills;
  const budget = ctx.wagons;
  const plan = makePlan(ctx, waybills, level, budget);
  const planRoutes = [...plan.routes.values()];
  const want = wantedColours(ctx, planRoutes);

  if (drawn > 0) {
    const targets = prioritise(ctx, plan, level, null, hand);
    return drawChoice(ctx, level, rng, targets, want, drawn);
  }

  const afford = affordableRoutes(ctx);
  const affordById = new Map(afford.map((a) => [a.route.id, a]));

  // Prioritise plan routes: bottlenecks first, then the longest.
  const contested = level === 'hard' ? contestedRoutes(ctx) : new Map();
  const ordered = prioritise(ctx, plan, level, contested, hand);

  const endgame = !!pub.endTrigger || ctx.wagons <= endThreshold + 3;

  const planAfford = ordered.filter((r) => affordById.has(r.id));
  if (level === 'easy') {
    // Easy sometimes grabs whatever route it can pay for, plan or not.
    if (afford.length && rng() < EASY_STRAY) return claimIntent(ctx, afford[randInt(rng, afford.length)], want, rng);
    // Easy is easily distracted: now and then it draws instead of claiming.
    if (planAfford.length && rng() >= EASY_SKIP) return claimIntent(ctx, affordById.get(planAfford[randInt(rng, planAfford.length)].id), want, rng);
  } else if (planAfford.length && !(level === 'medium' && rng() < MEDIUM_SKIP)) {
    return claimIntent(ctx, affordById.get(planAfford[0].id), want);
  }

  const slack = ctx.wagons - plan.remaining;
  const idle = plan.chosen.length === 0;
  const finished = !waybills.some((w) => !w.done && pathFor(ctx, w.from, w.to));
  const canWaybills = pub.waybillDeckCount > 0;

  // Nothing left to chase: get new waybills while there are wagons to use.
  if (finished && canWaybills) {
    const need = level === 'easy' ? 8 : level === 'medium' ? 12 : HARD_NEW_WAYBILL_WAGONS;
    if (ctx.wagons > need && (level !== 'easy' || rng() < EASY_NEW_WAYBILL) && (level !== 'hard' || ctx.turnCap >= HARD_NEW_WAYBILL_TURNS)) return { type: 'drawWaybills' };
  }
  // Spend spare cards on points: always when idle, when hoarding, or racing the end.
  const spendExtra = idle || ctx.handSize >= (level === 'easy' ? 16 : 11) || endgame;
  if (spendExtra && afford.length) {
    const cands = afford.filter((a) => idle || endgame || a.route.length <= slack);
    if (cands.length) {
      const pick = pickExtra(ctx, cands, level, contested, idle || endgame);
      if (pick) return claimIntent(ctx, pick, want);
    }
  }
  // Hard: wagons are the scarce thing, so spend spare ones on long routes as soon as they are payable.
  if (level === 'hard' && afford.length) {
    const cands = afford.filter((a) => a.route.length >= 4 && a.route.length <= slack);
    if (cands.length) {
      const pick = pickExtra(ctx, cands, level, contested, true);
      if (pick) return claimIntent(ctx, pick, want);
    }
  }
  // Hard: block a contested route when the cards are in hand and it scores anyway.
  if (level === 'hard' && afford.length && rng() < 0.6) {
    const cands = afford.filter((a) => (contested.get(a.route.id) || 0) >= 3 && a.route.length <= slack);
    if (cands.length) {
      cands.sort((a, b) => contested.get(b.route.id) - contested.get(a.route.id) || b.route.length - a.route.length);
      return claimIntent(ctx, cands[0], want);
    }
  }

  const unmet = ordered.filter((r) => !affordById.has(r.id));
  return drawChoice(ctx, level, rng, unmet, want, 0);
}

function prioritise(ctx, plan, level, contested, hand) {
  const rs = [...plan.routes.values()];
  if (level === 'easy') return rs;
  const scored = rs.map((r) => {
    const crit = criticality(ctx, plan, r);
    let s = crit * 3 + r.length;
    if (contested && contested.has(r.id)) s += 0.7 * contested.get(r.id);
    // Prefer routes we are nearer to paying for, so draws are not scattered.
    if (hand) {
      const have = r.colour === null ? Math.max(...hand.slice(0, COLOURS)) : hand[r.colour];
      s += 0.05 * Math.min(r.length, have + hand[ANY]);
    }
    return { r, s };
  });
  scored.sort((a, b) => b.s - a.s || (a.r.id < b.r.id ? -1 : 1));
  return scored.map((x) => x.r);
}

function pickExtra(ctx, cands, level, contested, racing) {
  let best = null, bs = -Infinity;
  const trailNow = level === 'hard' && ctx.own.size ? longestTrail([...ctx.own].map((id) => ctx.byId.get(id))) : 0;
  const trailBonus = level === 'hard' ? (ctx.pub.settings.longestChainBonus || 0) : 0;
  const sorted = cands.slice().sort((a, b) => b.route.length - a.route.length);
  sorted.forEach((c, i) => {
    let s = routePoints(c.route.length) + (racing ? 0 : -0.1 * c.route.length) - c.payments[0][ANY] * 0.8;
    if (level === 'hard') {
      if (contested.has(c.route.id)) s += 0.3 * contested.get(c.route.id);
      if (trailBonus && i < 6 && ctx.own.size && ctx.own.size <= 14) {
        const t = longestTrail([...[...ctx.own].map((id) => ctx.byId.get(id)), c.route]);
        s += (t - trailNow) * (trailBonus / 12);
      }
    }
    if (s > bs) { bs = s; best = c; }
  });
  return best;
}

// --- Public entry ----------------------------------------------------------

/**
 * Picks the next intent for the bot whose private view is `priv`. Pure.
 * Returns an intent object or null when the bot has nothing to do.
 */
export function chooseIntent(pub, priv, map, level, rng = Math.random) {
  if (!pub || !priv || !map) return null;
  level = botLevelFor(level);
  const ctx = buildContext(pub, priv, map, level);
  if (ctx.seat < 0) return null;

  if (priv.offer) {
    const ok = priv.offer.setup ? pub.phase === PHASES.SETUP : (pub.turn && pub.turn.playerId === ctx.me);
    return ok ? chooseKeep(ctx, level, rng) : null;
  }
  if (pub.phase !== PHASES.PLAY && pub.phase !== PHASES.LAST_ROUND) return null;
  if (!pub.turn || pub.turn.playerId !== ctx.me) return null;
  return playTurn(ctx, level, rng) || (pub.waybillDeckCount > 0 && (pub.turn.drawn || 0) === 0 ? { type: 'drawWaybills' } : null);
}

// --- Driver ----------------------------------------------------------------

/**
 * Paces the bots. `tick(engine, now)` is called on a short interval by the
 * tab that runs the engine; it acts for the first bot that is an actor, once
 * its pause has elapsed. The clock is a parameter so tests drive it by hand.
 *
 * The pause in progress is deliberately not serialized: a reload rebuilds it
 * from the engine's own state, so the worst a refresh mid-pause costs is that
 * the bot thinks again.
 */
export function createBotDriver({ rng = Math.random, thinkMs = BOT_THINK_MS, roundStartMs = BOT_ROUND_START_MS, setMs = BOT_SET_MS } = {}) {
  let pending = null;

  function target(engine) {
    if (!engine || (engine.phase !== PHASES.SETUP && engine.phase !== PHASES.PLAY && engine.phase !== PHASES.LAST_ROUND)) return null;
    for (const id of engine.currentActors()) {
      const p = engine.playerById(id);
      if (p && p.isBot) return { player: p, key: `${engine.seq}:${p.id}:${engine.phase}` };
    }
    return null;
  }

  function delayFor(engine) {
    if (engine.phase === PHASES.SETUP) return setMs;
    return engine.turnNo <= 1 ? roundStartMs : thinkMs;
  }

  function fallback(engine, player) {
    const acts = engine.legalActions(player.id);
    if (acts.keep) return { type: 'keepWaybills', ids: acts.keep.ids.slice(0, acts.keep.min) };
    if (acts.deck) return { type: 'drawDeck' };
    if (acts.marketSlots.length) return { type: 'drawMarket', slot: acts.marketSlots[0] };
    if (acts.waybills) return { type: 'drawWaybills' };
    return null;
  }

  function act(engine, player) {
    const pub = engine.publicState();
    const priv = engine.privateStateFor(player.id);
    let intent = null;
    try { intent = chooseIntent(pub, priv, engine.map, player.botLevel, rng); } catch (err) { console.warn('[bot] chooseIntent threw', err); }
    if (!intent) intent = fallback(engine, player);
    if (!intent) return false;
    let { result } = applyGameIntent(engine, player.id, intent);
    if (result && result.ok) return true;
    console.warn('[bot] intent refused:', intent.type, result && result.error);
    const alt = fallback(engine, player);
    if (alt) {
      ({ result } = applyGameIntent(engine, player.id, alt));
      if (result && result.ok) return true;
    }
    return false;
  }

  return {
    /** @returns true if the engine changed and the caller should re-render. */
    tick(engine, now = Date.now()) {
      const t = target(engine);
      if (!t) { pending = null; return false; }
      if (!pending || pending.key !== t.key) pending = { key: t.key, dueAt: now + delayFor(engine), acted: false };
      if (pending.acted || now < pending.dueAt) return false;
      // Set before acting: whatever happens below (a refusal, a throw) this
      // turn gets exactly one attempt, so an unsatisfiable bot costs one tick
      // rather than spinning forever.
      pending.acted = true;
      return act(engine, t.player);
    },

    /** True while a bot is waiting out its pause: the UI's "thinking" cue. */
    isThinking(engine, now = Date.now()) {
      const t = target(engine);
      if (!t) return false;
      // The key has to be checked, not just the deadline: a pending left over
      // from the PREVIOUS bot turn is already past its due time.
      return !pending || pending.key !== t.key || now < pending.dueAt;
    },

    /** Forget the pause in progress. For a host that has just taken over. */
    reset() { pending = null; },
  };
}

