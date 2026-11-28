// ============================================================================
// state.js — The authoritative game engine.
//
// Waybill is a HIDDEN-INFORMATION game: hands, waybills and both deck orders
// are secret. Three views come out of this class, and ONLY these:
//
//   serialize()          host-only snapshot: everything, incl. decks, hands,
//                        waybill ids, rng state and clientIds. Never sent.
//   publicState()        what any device (guest, spectator, bot) may see.
//   privateStateFor(id)  one player's hand, waybills and pending offer.
//
// Leak rules enforced here:
//   1. The log and lastAction never name the colour of a deck draw (market
//      draws and claim payments are public at a real table, so they may).
//   2. Waybill ids are opaque and shuffled independently of the deck order.
//   3. Every frame is a fresh projection; nothing returned aliases engine state.
//   4. Scores are null while `hideScores` is on, until the game is over.
//      Waybills of other players are revealed only at `over`.
//
// NO TIMERS in this class. The turn timer is a wall-clock `deadline` the owner
// of the engine checks by calling checkTimeout(). The RNG is engine-owned
// (rngSeed / rngState, uint32) so a reload resumes the same shuffle.
//
// Every mutating method returns { ok: true, ... } or { ok: false, error } and
// validates BEFORE it mutates, so a refusal leaves the state untouched
// (including the rng).
// ============================================================================

import {
  COLOURS, ANY, KINDS, DECK_SIZE, MIN_PLAYERS, MAX_PLAYERS,
  buildDeck, emptyHand, routePoints, paymentRefusal, legalPayments,
  normalizeSettings, seedNumber, fnv1a, cleanName, botLevelFor, DEFAULT_BOT_LEVEL,
  colourName, PROTOCOL_VERSION,
} from './rules.js';
import { connected, longestTrail } from './graph.js';
import { MAPS, getMap } from './maps/index.js';

export const PHASES = Object.freeze({
  LOBBY: 'lobby',
  SETUP: 'setup',
  PLAY: 'play',
  LAST_ROUND: 'lastRound',
  OVER: 'over',
});

export const STATE_VERSION = 1;
export const LOG_LIMIT = 40;
export const CONSIGNMENTS_DEALT = 4;
export const WAYBILL_DRAW = 3;
export const MARKET_RESET_TRIES = 3;
export const MAX_SPECTATORS_HARD = 8;

const BOT_NAMES = ['Mica', 'Orla', 'Pip', 'Quill', 'Rue', 'Tam', 'Una', 'Vik', 'Wren', 'Yara'];
const SEED_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

function fail(error, extra) { return { ok: false, error, ...(extra || {}) }; }
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
const intIn = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const sortedUnique = (a) => [...new Set(a)];

function cleanKindList(raw, max) {
  if (!Array.isArray(raw) || raw.length > max) return null;
  for (const k of raw) if (!Number.isInteger(k) || k < 0 || k >= KINDS) return null;
  return raw.slice();
}

function cleanHand(raw) {
  const h = emptyHand();
  if (Array.isArray(raw) && raw.length === KINDS) for (let i = 0; i < KINDS; i++) h[i] = intIn(raw[i], 0, DECK_SIZE, 0);
  return h;
}

function cleanIdList(raw, max = 200) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const v of raw.slice(0, max)) if (typeof v === 'string' && v && v.length <= 24 && !out.includes(v)) out.push(v);
  return out;
}

function cleanOffer(raw) {
  if (!isPlainObject(raw)) return null;
  const ids = cleanIdList(raw.ids, 5);
  if (!ids.length) return null;
  return { ids, keepMin: intIn(raw.keepMin, 1, ids.length, 1), setup: raw.setup === true };
}

function cleanLog(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => isPlainObject(e) && typeof e.text === 'string')
    .map((e) => ({ text: e.text.slice(0, 300), seat: intIn(e.seat, 0, MAX_PLAYERS - 1, null) }))
    .slice(-LOG_LIMIT);
}

function cleanLastAction(raw) {
  if (!isPlainObject(raw)) return null;
  const types = ['start', 'drawMarket', 'drawDeck', 'claim', 'drawWaybills', 'keepWaybills', 'pass', 'end'];
  if (!types.includes(raw.type)) return null;
  const out = { seq: count(raw.seq), type: raw.type, seat: intIn(raw.seat, -1, MAX_PLAYERS - 1, -1) };
  if (Number.isInteger(raw.slot)) out.slot = intIn(raw.slot, 0, 6, 0);
  if (Number.isInteger(raw.kind)) out.kind = intIn(raw.kind, 0, KINDS - 1, 0);
  if (typeof raw.routeId === 'string') out.routeId = raw.routeId.slice(0, 24);
  if (Array.isArray(raw.payment) && raw.payment.length === KINDS) out.payment = raw.payment.map((n) => intIn(n, 0, 8, 0));
  if (Number.isInteger(raw.kept)) out.kept = intIn(raw.kept, 0, 5, 0);
  if (raw.auto === true) out.auto = true;
  return out;
}

function cleanWaybillDefs(raw, map) {
  if (!isPlainObject(raw) || !map) return null;
  const stations = new Set(map.stations.map((s) => s.id));
  const out = {};
  for (const [id, w] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(id) || !isPlainObject(w)) return null;
    if (!stations.has(w.from) || !stations.has(w.to) || !Number.isInteger(w.value) || w.value < 0 || w.value > 200) return null;
    out[id] = { from: w.from, to: w.to, value: w.value };
  }
  return out;
}

function cleanFinal(raw, players) {
  if (!isPlainObject(raw) || !Array.isArray(raw.standings)) return null;
  const ids = new Set(players.map((p) => p.id));
  const standings = [];
  for (const s of raw.standings.slice(0, MAX_PLAYERS)) {
    if (!isPlainObject(s) || !ids.has(s.id)) continue;
    const waybills = (Array.isArray(s.waybills) ? s.waybills : []).slice(0, 100)
      .filter((w) => isPlainObject(w) && typeof w.id === 'string' && typeof w.from === 'string' && typeof w.to === 'string')
      .map((w) => ({ id: w.id.slice(0, 24), from: w.from.slice(0, 24), to: w.to.slice(0, 24), value: intIn(w.value, 0, 200, 0), done: w.done === true }));
    standings.push({
      id: s.id,
      routePoints: count(s.routePoints),
      waybillPlus: count(s.waybillPlus),
      waybillMinus: count(s.waybillMinus),
      completed: count(s.completed),
      failed: count(s.failed),
      waybills,
      longest: count(s.longest),
      chainBonus: count(s.chainBonus),
      total: Number.isInteger(s.total) ? s.total : 0,
      rank: intIn(s.rank, 1, MAX_PLAYERS, 1),
    });
  }
  if (!standings.length) return null;
  const reasons = ['wagons', 'stalemate', 'ended'];
  const winners = Array.isArray(raw.winners) ? raw.winners.filter((id, i, all) => ids.has(id) && all.indexOf(id) === i) : [];
  return {
    reason: reasons.includes(raw.reason) ? raw.reason : 'wagons',
    standings,
    winners,
    shared: winners.length > 1,
    tiebreak: raw.tiebreak === true,
    seed: typeof raw.seed === 'string' ? raw.seed.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) : '',
  };
}

function cleanPlayers(raw) {
  const players = [];
  if (!Array.isArray(raw)) return players;
  for (const p of raw) {
    if (players.length >= MAX_PLAYERS) break;
    if (!isPlainObject(p) || typeof p.id !== 'string' || !p.id || p.id.length > 64) continue;
    if (players.some((q) => q.id === p.id)) continue;
    const isBot = p.isBot === true;
    players.push({
      id: p.id,
      name: cleanName(p.name) || (isBot ? 'Bot' : 'Player'),
      isBot,
      botLevel: isBot ? botLevelFor(p.botLevel) : null,
      connected: typeof p.connected === 'boolean' ? p.connected : true,
      standIn: isBot && p.standIn === true,
      clientId: typeof p.clientId === 'string' && p.clientId ? p.clientId.slice(0, 64) : null,
      wins: count(p.wins),
      hand: cleanHand(p.hand),
      waybills: cleanIdList(p.waybills),
      offer: cleanOffer(p.offer),
    });
  }
  return players;
}

function cleanSpectators(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const s of raw) {
    if (out.length >= MAX_SPECTATORS_HARD) break;
    if (!isPlainObject(s) || typeof s.id !== 'string' || !s.id || s.id.length > 64) continue;
    if (out.some((q) => q.id === s.id)) continue;
    out.push({
      id: s.id,
      name: cleanName(s.name) || 'Spectator',
      connected: typeof s.connected === 'boolean' ? s.connected : true,
      clientId: typeof s.clientId === 'string' && s.clientId ? s.clientId.slice(0, 64) : null,
    });
  }
  return out;
}

function cleanOwner(id, players) {
  if (id === null || id === undefined) return null;
  const named = typeof id === 'string' && players.find((p) => p.id === id && !p.isBot);
  if (named) return id;
  const first = players.find((p) => !p.isBot);
  return first ? first.id : null;
}

export class GameEngine {
  /**
   * @param {object} [opts]
   * @param {number} [opts.seed]  uint32 to seed the engine's own rng (tests).
   * @param {() => number} [opts.now]  wall clock in ms (tests inject a fake).
   */
  constructor({ seed = null, now = null } = {}) {
    this.now = typeof now === 'function' ? now : () => Date.now();
    let s = seed;
    if (!Number.isInteger(s)) {
      const c = globalThis.crypto;
      if (c && c.getRandomValues) { const b = new Uint32Array(1); c.getRandomValues(b); s = b[0]; } else s = Math.floor(Math.random() * 4294967296);
    }
    this.rngSeed = s >>> 0;
    this.rngState = this.rngSeed;
    this.rng = () => this._u32() / 4294967296;
    this.reset();
  }

  _u32() {
    this.rngState = (this.rngState + 0x6D2B79F5) >>> 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  _randInt(n) { return n <= 1 ? 0 : Math.min(n - 1, Math.floor(this.rng() * n)); }

  _shuffle(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this._randInt(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  reset() {
    this.phase = PHASES.LOBBY;
    this.ownerId = null;
    this.idCounter = 0;
    this.spectatorCounter = 0;
    this.botCounter = 0;
    this.players = [];       // { id, name, isBot, botLevel, connected, standIn, clientId, wins, hand, waybills, offer }
    this.spectators = [];    // { id, name, connected, clientId }
    this.settings = normalizeSettings({}, MAPS);
    this.gamesPlayed = 0;
    this.log = [];
    this.seq = 0;
    this.lastAction = null;
    this.final = null;
    this.gameSeed = '';
    this._resetTable();
  }

  _resetTable() {
    this.deck = [];
    this.discard = [];
    this.market = [];
    this.waybillDeck = [];
    this.waybillDefs = {};
    this.claims = {};        // routeId -> playerId
    this.turnSeat = 0;
    this.drawn = 0;          // cards already drawn in a half-finished draw turn
    this.turnNo = 0;
    this.deadline = null;
    this.endSeat = null;     // seat that triggered the last round
    this.passCount = 0;      // consecutive players with no legal move
    this._ctxKey = null;
    this._ctx = null;
    for (const p of this.players) { p.hand = emptyHand(); p.waybills = []; p.offer = null; }
  }

  // --- Lookups -------------------------------------------------------------

  get n() { return this.players.length; }
  get map() { return getMap(this.settings.map); }
  playerById(id) { return this.players.find((p) => p.id === id) || null; }
  spectatorById(id) { return this.spectators.find((s) => s.id === id) || null; }
  seatOf(id) { return this.players.findIndex((p) => p.id === id); }
  isOwner(id) { return !!id && id === this.ownerId; }
  get playing() { return this.phase === PHASES.PLAY || this.phase === PHASES.LAST_ROUND; }
  get currentPlayer() { return this.playing ? this.players[this.turnSeat] || null : null; }

  /** Ids that can act right now: pending setup keepers, or the player on turn. */
  currentActors() {
    if (this.phase === PHASES.SETUP) return this.players.filter((p) => p.offer).map((p) => p.id);
    if (this.playing) { const p = this.players[this.turnSeat]; return p ? [p.id] : []; }
    return [];
  }

  _name(seat) {
    const p = this.players[seat];
    return p && p.name ? p.name : `Player ${seat + 1}`;
  }

  _log(text, seat = null) {
    this.log.push({ text, seat });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }

  _act(a) {
    this.seq += 1;
    this.lastAction = cleanLastAction({ seat: -1, ...a, seq: this.seq });
  }

  _newId() { this.idCounter += 1; return `P${this.idCounter}`; }

  _absentPlayer() { return this.players.find((p) => !p.isBot && p.connected === false) || null; }

  // Route context cached per (map, doubles) pair: route lookup, dropped
  // doubles and sibling lists.
  _context() {
    const key = `${this.settings.map}|${this.settings.doubleRoutes}`;
    if (this._ctx && this._ctxKey === key) return this._ctx;
    const map = this.map;
    const byId = new Map();
    const dropped = new Set();
    const groups = new Map();
    if (map) {
      for (const r of map.routes) {
        byId.set(r.id, r);
        if (r.pair) { if (!groups.has(r.pair)) groups.set(r.pair, []); groups.get(r.pair).push(r.id); }
      }
      if (!this.settings.doubleRoutes) for (const ids of groups.values()) for (const id of ids.slice(1)) dropped.add(id);
    }
    const siblings = new Map();
    for (const ids of groups.values()) for (const id of ids) siblings.set(id, ids.filter((x) => x !== id));
    this._ctxKey = key;
    this._ctx = { map, byId, dropped, siblings };
    return this._ctx;
  }

  _closesDoubles() { return this.settings.doubleRoutes && this.n <= this.settings.doubleRoutesMinPlayers; }

  /** Route ids closed by a claimed sibling (low player counts only). */
  closedRoutes() {
    const { siblings, dropped } = this._context();
    const out = [];
    if (!this._closesDoubles()) return out;
    for (const rid of Object.keys(this.claims)) {
      for (const s of siblings.get(rid) || []) if (!(s in this.claims) && !dropped.has(s) && !out.includes(s)) out.push(s);
    }
    return out;
  }

  routesOf(playerId) {
    const { byId } = this._context();
    const out = [];
    for (const [rid, pid] of Object.entries(this.claims)) if (pid === playerId) out.push(byId.get(rid));
    return out.filter(Boolean);
  }

  wagonsLeft(playerId) {
    let used = 0;
    for (const r of this.routesOf(playerId)) used += r.length;
    return Math.max(0, this.settings.wagons - used);
  }

  routePointsOf(playerId) {
    let pts = 0;
    for (const r of this.routesOf(playerId)) pts += routePoints(r.length);
    return pts;
  }

  _waybillOf(id) {
    const d = this.waybillDefs[id];
    return d ? { id, from: d.from, to: d.to, value: d.value } : null;
  }

  // --- Lobby ---------------------------------------------------------------

  addPlayer(name, { clientId = null } = {}) {
    if (clientId) {
      const known = this.players.find((p) => p.clientId === clientId);
      if (known) {
        const clean = cleanName(name);
        if (clean) known.name = clean;
        known.connected = true;
        if (known.standIn) { known.isBot = false; known.standIn = false; known.botLevel = null; }
        return { ok: true, id: known.id, reclaimed: true };
      }
    }
    if (this.phase !== PHASES.LOBBY) return fail('That game has already started.', { reason: 'in-progress' });
    if (this.players.length >= MAX_PLAYERS) return fail('This game is full.', { reason: 'full' });
    const id = this._newId();
    this.players.push({
      id, name: cleanName(name) || `Player ${this.players.length + 1}`, isBot: false, botLevel: null,
      connected: true, standIn: false, clientId: clientId || null, wins: 0,
      hand: emptyHand(), waybills: [], offer: null,
    });
    if (!this.ownerId) this.ownerId = id;
    return { ok: true, id, reclaimed: false };
  }

  addBot(level = DEFAULT_BOT_LEVEL) {
    if (this.phase !== PHASES.LOBBY) return fail('Bots can only be added in the lobby.');
    if (this.players.length >= MAX_PLAYERS) return fail('This game is full.', { reason: 'full' });
    let name;
    let i = this.botCounter;
    do {
      name = BOT_NAMES[i % BOT_NAMES.length] + (i >= BOT_NAMES.length ? ` ${Math.floor(i / BOT_NAMES.length) + 1}` : '');
      i++;
    } while (this.players.some((p) => p.name === name));
    this.botCounter = i;
    const id = this._newId();
    this.players.push({
      id, name, isBot: true, botLevel: botLevelFor(level), connected: true, standIn: false,
      clientId: null, wins: 0, hand: emptyHand(), waybills: [], offer: null,
    });
    return { ok: true, id };
  }

  /**
   * Spectators watch with the public view only. Refused unless the host allows
   * them and there is room. A known clientId reclaims its spectator slot.
   */
  addSpectator(name, { clientId = null } = {}) {
    if (clientId) {
      const known = this.spectators.find((s) => s.clientId === clientId);
      if (known) {
        const clean = cleanName(name);
        if (clean) known.name = clean;
        known.connected = true;
        return { ok: true, id: known.id, reclaimed: true };
      }
    }
    if (!this.settings.allowSpectators) return fail('This game does not allow spectators.', { reason: 'no-spectators' });
    if (this.spectators.length >= Math.min(this.settings.maxSpectators, MAX_SPECTATORS_HARD)) {
      return fail('The spectator seats are full.', { reason: 'full' });
    }
    this.spectatorCounter += 1;
    const id = `S${this.spectatorCounter}`;
    this.spectators.push({ id, name: cleanName(name) || `Spectator ${this.spectatorCounter}`, connected: true, clientId: clientId || null });
    return { ok: true, id, reclaimed: false };
  }

  removeSpectator(id) {
    const i = this.spectators.findIndex((s) => s.id === id);
    if (i < 0) return fail('No such spectator.');
    this.spectators.splice(i, 1);
    return { ok: true };
  }

  kickSpectator(id) { return this.removeSpectator(id); }

  /** A disconnect. Lobby frees the seat; mid-game only marks the player away. */
  removePlayer(id) {
    const i = this.players.findIndex((p) => p.id === id);
    if (i < 0) {
      const s = this.spectatorById(id);
      if (s) return this.removeSpectator(id);
      return fail('No such player.');
    }
    if (this.phase !== PHASES.LOBBY) {
      if (!this.players[i].isBot) this.players[i].connected = false;
      return { ok: true };
    }
    this.players.splice(i, 1);
    this._reassignOwner();
    return { ok: true };
  }

  _reassignOwner() {
    if (this.ownerId && this.playerById(this.ownerId)) return;
    const heir = this.players.find((p) => !p.isBot);
    this.ownerId = heir ? heir.id : null;
  }

  kickPlayer(id) {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    const p = this.playerById(id);
    if (!p) return fail('No such player.');
    if (id === this.ownerId) return fail('The host cannot be removed.');
    return this.removePlayer(id);
  }

  setName(actorId, raw) {
    const p = this.playerById(actorId);
    if (p) { p.name = cleanName(raw) || `Player ${this.seatOf(actorId) + 1}`; return { ok: true }; }
    const s = this.spectatorById(actorId);
    if (s) { s.name = cleanName(raw) || 'Spectator'; return { ok: true }; }
    return fail('You are not in this game.');
  }

  setSettings(patch) {
    if (this.phase !== PHASES.LOBBY) return fail('Settings are locked once play starts.');
    if (!isPlainObject(patch)) return fail('Those settings make no sense.');
    this.settings = normalizeSettings(patch, MAPS, this.settings);
    // Fewer spectator seats than watchers: the newest are released.
    const cap = this.settings.allowSpectators ? Math.min(this.settings.maxSpectators, MAX_SPECTATORS_HARD) : 0;
    if (this.spectators.length > cap) this.spectators.splice(cap);
    return { ok: true };
  }

  setBotLevel(id, level) {
    const p = this.playerById(id);
    if (!p || !p.isBot) return fail('No such bot.');
    p.botLevel = botLevelFor(level);
    return { ok: true };
  }

  moveSeat(id, dir) {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    const i = this.seatOf(id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0) return fail('No such player.');
    if (j < 0 || j >= this.players.length) return fail('Cannot move further.');
    [this.players[i], this.players[j]] = [this.players[j], this.players[i]];
    return { ok: true };
  }

  shuffleSeats() {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    this.players = this._shuffle(this.players);
    return { ok: true };
  }

  standIn(id) {
    if (this.phase === PHASES.LOBBY) return fail('Nobody to stand in for yet.');
    const p = this.playerById(id);
    if (!p || p.isBot || p.connected !== false) return fail('That player is not away.');
    p.isBot = true;
    p.standIn = true;
    p.botLevel = DEFAULT_BOT_LEVEL;
    return { ok: true };
  }

  // --- Starting ------------------------------------------------------------

  startGame() {
    if (this.phase !== PHASES.LOBBY) return fail('Already playing.');
    return this._begin();
  }

  playAgain() {
    if (this.phase !== PHASES.OVER) return fail('Finish this game first.');
    return this._begin();
  }

  _begin() {
    const map = this.map;
    const n = this.players.length;
    if (!map) return fail('That map is not available.');
    if (n < MIN_PLAYERS) return fail('Add at least one more player.');
    if (n > MAX_PLAYERS) return fail('Too many players.');
    if (n < map.players.min || n > map.players.max) {
      return fail(`${map.name} seats ${map.players.min} to ${map.players.max} players.`);
    }
    const s = this.settings;
    if (map.waybills.length < n * s.waybillsDealt) return fail('This map has too few waybills for that many players.');
    const away = this._absentPlayer();
    if (away) return fail(`Waiting for ${away.name} to reconnect.`);

    // Seed: fixed seeds replay exactly; otherwise draw a fresh seed string from
    // the engine's own stream so it can be printed and replayed.
    let seedStr = s.seed;
    if (seedNumber(s) === null) {
      seedStr = '';
      for (let i = 0; i < 8; i++) seedStr += SEED_CHARS[this._randInt(SEED_CHARS.length)];
    }
    this.gameSeed = seedStr;
    this.rngSeed = fnv1a(seedStr);
    this.rngState = this.rngSeed;

    this._resetTable();
    this.final = null;
    this.log = [];
    this.lastAction = null;

    // Opaque waybill ids: a permutation drawn independently of the deck order.
    const defs = map.waybills;
    const perm = this._shuffle(defs.map((_, i) => i + 1));
    const ids = defs.map((w, i) => {
      const id = `w${perm[i]}`;
      this.waybillDefs[id] = { from: w.from, to: w.to, value: w.value };
      return id;
    });
    this.waybillDeck = this._shuffle(ids);

    this.deck = this._shuffle(buildDeck());
    this.discard = [];
    for (const p of this.players) {
      p.hand = emptyHand();
      p.waybills = [];
      for (let i = 0; i < CONSIGNMENTS_DEALT; i++) p.hand[this.deck.pop()]++;
      p.offer = {
        ids: this.waybillDeck.splice(0, s.waybillsDealt),
        keepMin: Math.min(s.waybillsKeepMin, s.waybillsDealt),
        setup: true,
      };
    }
    this.market = [];
    for (let i = 0; i < s.marketSize; i++) this.market.push(this._drawCard());
    this._marketCheck();

    this.phase = PHASES.SETUP;
    this.turnSeat = 0;
    this.drawn = 0;
    this.turnNo = 0;
    this.endSeat = null;
    this.passCount = 0;
    this._armClock();
    this._act({ type: 'start', seat: -1 });
    this._log(`Game on at ${map.name}. Everyone chooses their waybills.`);
    return { ok: true };
  }

  _armClock() {
    const t = this.settings.turnTimer;
    this.deadline = t > 0 && this.phase !== PHASES.LOBBY && this.phase !== PHASES.OVER ? this.now() + t * 1000 : null;
  }

  /** After a host reload: give the running turn its full time back. */
  rearmClock() { this._armClock(); }

  // --- Card supply ---------------------------------------------------------

  _deckAvailable() { return this.deck.length + this.discard.length > 0; }

  /** Pops a consignment card, reshuffling the discard pile if needed; null when none left. */
  _drawCard() {
    if (this.deck.length === 0) {
      if (this.discard.length === 0) return null;
      this.deck = this._shuffle(this.discard);
      this.discard = [];
      this._log('The deck was reshuffled.');
    }
    return this.deck.pop();
  }

  _marketCheck() {
    if (!this.settings.anyLimitReshuffle) return;
    for (let t = 0; t < MARKET_RESET_TRIES; t++) {
      if (this.market.filter((k) => k === ANY).length < 3) return;
      for (const k of this.market) if (k !== null) this.discard.push(k);
      this.market = this.market.map(() => null);
      for (let i = 0; i < this.market.length; i++) this.market[i] = this._drawCard();
      this._log('Three or more Any were face up: the market was reset.');
    }
  }

  _refill(slot) {
    this.market[slot] = this._drawCard();
    this._marketCheck();
  }

  // --- Turn actions --------------------------------------------------------

  _turnRefusal(actorId) {
    if (!this.playing) return 'It is not time to play.';
    const seat = this.seatOf(actorId);
    if (seat < 0) return 'You are not in this game.';
    if (seat !== this.turnSeat) return 'It is not your turn.';
    if (this.players[seat].offer) return 'Choose your waybills first.';
    return null;
  }

  _secondPickPossible() {
    return this._deckAvailable() || this.market.some((k) => k !== null && k !== ANY);
  }

  drawMarket(actorId, slot) {
    const why = this._turnRefusal(actorId);
    if (why) return fail(why);
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.market.length) return fail('That is not a market slot.');
    const kind = this.market[slot];
    if (kind === null) return fail('That slot is empty.');
    if (kind === ANY && this.drawn > 0) return fail('A face-up Any cannot be your second card.');
    const seat = this.turnSeat;
    const p = this.players[seat];
    p.hand[kind]++;
    this._refill(slot);
    this._act({ type: 'drawMarket', seat, slot, kind });
    if (kind === ANY) {
      this._log(`${p.name} took a face-up Any.`, seat);
      this._endTurn();
    } else {
      this._log(`${p.name} took a face-up ${colourName(kind)}.`, seat);
      this._afterDraw();
    }
    return { ok: true, kind };
  }

  drawDeck(actorId) {
    const why = this._turnRefusal(actorId);
    if (why) return fail(why);
    if (!this._deckAvailable()) return fail('The deck is empty.');
    const seat = this.turnSeat;
    const p = this.players[seat];
    const kind = this._drawCard();
    p.hand[kind]++;
    this._act({ type: 'drawDeck', seat });
    this._log(`${p.name} drew from the deck.`, seat);
    this._afterDraw();
    return { ok: true, kind };
  }

  _afterDraw() {
    this.drawn += 1;
    if (this.drawn >= 2 || !this._secondPickPossible()) this._endTurn();
  }

  claim(actorId, routeId, payment) {
    const why = this._turnRefusal(actorId);
    if (why) return fail(why);
    if (this.drawn > 0) return fail('You are in the middle of drawing cards.');
    const { byId, dropped, siblings } = this._context();
    const route = typeof routeId === 'string' ? byId.get(routeId) : null;
    if (!route || dropped.has(route.id)) return fail('That is not a route on this map.');
    if (route.id in this.claims) return fail('That route is already claimed.');
    if (this.closedRoutes().includes(route.id)) return fail('That route is closed: its twin is claimed.');
    const seat = this.turnSeat;
    const p = this.players[seat];
    for (const sib of siblings.get(route.id) || []) {
      if (this.claims[sib] === p.id) return fail('You cannot claim both routes of a double.');
    }
    if (this.wagonsLeft(p.id) < route.length) return fail('You do not have enough wagons.');
    const refusal = paymentRefusal(p.hand, route, payment);
    if (refusal) return fail(refusal);

    for (let k = 0; k < KINDS; k++) {
      p.hand[k] -= payment[k];
      for (let i = 0; i < payment[k]; i++) this.discard.push(k);
    }
    this.claims[route.id] = p.id;
    const map = this.map;
    const a = map.stations.find((s) => s.id === route.from);
    const b = map.stations.find((s) => s.id === route.to);
    this._act({ type: 'claim', seat, routeId: route.id, payment: payment.slice() });
    this._log(`${p.name} claimed ${a ? a.name : route.from} to ${b ? b.name : route.to} (${route.length}) for ${routePoints(route.length)}.`, seat);
    this._endTurn();
    return { ok: true, points: routePoints(route.length) };
  }

  drawWaybills(actorId) {
    const why = this._turnRefusal(actorId);
    if (why) return fail(why);
    if (this.drawn > 0) return fail('You are in the middle of drawing cards.');
    if (this.waybillDeck.length === 0) return fail('There are no waybills left.');
    const seat = this.turnSeat;
    const p = this.players[seat];
    p.offer = { ids: this.waybillDeck.splice(0, WAYBILL_DRAW), keepMin: 1, setup: false };
    this._act({ type: 'drawWaybills', seat });
    this._log(`${p.name} drew waybills.`, seat);
    return { ok: true, ids: p.offer.ids.slice() };
  }

  keepWaybills(actorId, ids) {
    const p = this.playerById(actorId);
    if (!p) return fail('You are not in this game.');
    const offer = p.offer;
    if (!offer) return fail('You have no waybills to choose from.');
    if (!Array.isArray(ids)) return fail('Choose which waybills to keep.');
    const keep = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !offer.ids.includes(id) || keep.includes(id)) return fail('That waybill is not on offer.');
      keep.push(id);
    }
    if (keep.length < Math.min(offer.keepMin, offer.ids.length)) {
      return fail(`Keep at least ${Math.min(offer.keepMin, offer.ids.length)}.`);
    }
    const seat = this.seatOf(actorId);
    if (!offer.setup) {
      if (!this.playing || seat !== this.turnSeat) return fail('It is not your turn.');
    } else if (this.phase !== PHASES.SETUP) return fail('It is not time to choose.');

    for (const id of offer.ids) if (!keep.includes(id)) this.waybillDeck.push(id);
    p.waybills.push(...keep);
    p.offer = null;
    this._act({ type: 'keepWaybills', seat, kept: keep.length });
    this._log(`${p.name} kept ${keep.length} of ${offer.ids.length} waybills.`, seat);
    if (offer.setup) {
      if (this.players.every((q) => !q.offer)) this._startPlay();
    } else {
      this._endTurn();
    }
    return { ok: true, kept: keep.length };
  }

  _startPlay() {
    this.phase = PHASES.PLAY;
    this.turnSeat = 0;
    this.drawn = 0;
    this.turnNo = 1;
    this.passCount = 0;
    this._armClock();
    this._log(`${this._name(0)} leads.`, 0);
    this._settleTurn(0, false);
  }

  // --- Turn flow -----------------------------------------------------------

  _hasMove(seat) {
    const p = this.players[seat];
    if (p.offer) return true;
    if (this._deckAvailable()) return true;
    if (this.market.some((k) => k !== null)) return true;
    if (this.waybillDeck.length > 0) return true;
    return this.legalClaims(p.id).length > 0;
  }

  _endTurn() {
    const seat = this.turnSeat;
    this.drawn = 0;
    this.passCount = 0;
    if (this.phase === PHASES.PLAY && this.wagonsLeft(this.players[seat].id) <= this.settings.endThreshold) {
      this.phase = PHASES.LAST_ROUND;
      this.endSeat = seat;
      this._log(`${this._name(seat)} is nearly out of wagons: one last turn for everyone.`, seat);
    }
    this._settleTurn((seat + 1) % this.n, true);
  }

  // Hands the turn to `seat`, skipping players with no legal move, and ends the
  // game when the last round has come round or everybody is stuck.
  _settleTurn(seat, checkEnd) {
    for (let tries = 0; tries < this.n; tries++) {
      if (checkEnd && this.phase === PHASES.LAST_ROUND && seat === this.endSeat) { this._finish('wagons'); return; }
      if (this._hasMove(seat)) {
        this.turnSeat = seat;
        this.drawn = 0;
        this.turnNo += 1;
        this._armClock();
        return;
      }
      this.passCount += 1;
      this._act({ type: 'pass', seat });
      this._log(`${this._name(seat)} has no move and passes.`, seat);
      checkEnd = true;
      seat = (seat + 1) % this.n;
    }
    this._finish('stalemate');
  }

  // --- Timer ---------------------------------------------------------------

  /**
   * Call about once a second. If the deadline has passed, acts for whoever is
   * holding things up: setup keepers keep their first waybills; the player on
   * turn finishes a half draw from the deck, else draws two from the deck.
   * Returns { ok, acted }.
   */
  checkTimeout(now = this.now()) {
    if (this.deadline === null || now < this.deadline) return { ok: true, acted: false };
    if (this.phase === PHASES.SETUP) {
      for (const p of this.players) {
        if (p.offer) this.keepWaybills(p.id, p.offer.ids.slice(0, p.offer.keepMin));
      }
      return { ok: true, acted: true };
    }
    if (this.playing) return this.autoAct();
    return { ok: true, acted: false };
  }

  /** What the timer does for the player on turn. */
  autoAct() {
    if (!this.playing) return fail('Nothing to do.');
    const p = this.players[this.turnSeat];
    if (p.offer) {
      const r = this.keepWaybills(p.id, p.offer.ids.slice(0, p.offer.keepMin));
      return { ...r, acted: r.ok };
    }
    const tryDeck = () => (this._deckAvailable() ? this.drawDeck(p.id) : fail('empty'));
    const tryMarket = () => {
      const slot = this.market.findIndex((k) => k !== null && (k !== ANY || this.drawn === 0));
      return slot >= 0 ? this.drawMarket(p.id, slot) : fail('empty');
    };
    let r = tryDeck();
    if (!r.ok) r = tryMarket();
    if (r.ok && this.turnSeat === this.seatOf(p.id) && this.drawn === 1 && this.playing) {
      // Finish the half draw.
      const r2 = tryDeck();
      if (!r2.ok) tryMarket();
    }
    if (!r.ok && this.waybillDeck.length > 0) {
      r = this.drawWaybills(p.id);
      if (r.ok) this.keepWaybills(p.id, p.offer.ids.slice(0, 1));
    }
    if (!r.ok) { this._act({ type: 'pass', seat: this.turnSeat }); this._endTurn(); }
    if (this.lastAction) this.lastAction.auto = true;
    return { ok: true, acted: true };
  }

  // --- Legal moves (bots and UI) --------------------------------------------

  /**
   * Routes `playerId` could claim with their current hand and wagons, each with
   * every legal payment: [{ routeId, length, payments: [9-count arrays] }].
   * Ignores whose turn it is (use legalActions for a turn-aware view).
   */
  legalClaims(playerId) {
    const p = this.playerById(playerId);
    if (!p || !(this.playing)) return [];
    const { map, dropped, siblings } = this._context();
    if (!map) return [];
    const closed = new Set(this.closedRoutes());
    const wagons = this.wagonsLeft(playerId);
    const out = [];
    for (const r of map.routes) {
      if (dropped.has(r.id) || r.id in this.claims || closed.has(r.id) || r.length > wagons) continue;
      if ((siblings.get(r.id) || []).some((s) => this.claims[s] === playerId)) continue;
      const payments = legalPayments(p.hand, r);
      if (payments.length) out.push({ routeId: r.id, length: r.length, payments });
    }
    return out;
  }

  /** Turn-aware: everything `playerId` may do right now. */
  legalActions(playerId) {
    const none = { keep: null, marketSlots: [], deck: false, claims: [], waybills: false };
    const p = this.playerById(playerId);
    if (!p) return none;
    if (p.offer) {
      const ok = p.offer.setup ? this.phase === PHASES.SETUP : (this.playing && this.players[this.turnSeat] === p);
      return ok ? { ...none, keep: { ids: p.offer.ids.slice(), min: Math.min(p.offer.keepMin, p.offer.ids.length) } } : none;
    }
    if (!this.playing || this.players[this.turnSeat] !== p) return none;
    const slots = [];
    this.market.forEach((k, i) => { if (k !== null && (k !== ANY || this.drawn === 0)) slots.push(i); });
    return {
      keep: null,
      marketSlots: slots,
      deck: this._deckAvailable(),
      claims: this.drawn === 0 ? this.legalClaims(playerId) : [],
      waybills: this.drawn === 0 && this.waybillDeck.length > 0,
    };
  }

  // --- Ending ----------------------------------------------------------------

  _computeFinal(reason) {
    const { map } = this._context();
    const bonus = this.settings.longestChainBonus;
    const rows = this.players.map((p) => {
      const routes = this.routesOf(p.id);
      const owned = new Set(routes.map((r) => r.id));
      const wbs = p.waybills.map((id) => {
        const w = this._waybillOf(id);
        return { ...w, done: connected(map.routes, owned, w.from, w.to) };
      });
      const plus = wbs.filter((w) => w.done).reduce((a, w) => a + w.value, 0);
      const minus = wbs.filter((w) => !w.done).reduce((a, w) => a + w.value, 0);
      const routePts = routes.reduce((a, r) => a + routePoints(r.length), 0);
      return {
        id: p.id, routePoints: routePts, waybillPlus: plus, waybillMinus: minus,
        completed: wbs.filter((w) => w.done).length, failed: wbs.filter((w) => !w.done).length,
        waybills: wbs, longest: longestTrail(routes), chainBonus: 0, total: 0, rank: 1,
      };
    });
    const maxLongest = Math.max(0, ...rows.map((r) => r.longest));
    for (const r of rows) {
      r.chainBonus = bonus > 0 && maxLongest > 0 && r.longest === maxLongest ? bonus : 0;
      r.total = r.routePoints + r.waybillPlus - r.waybillMinus + r.chainBonus;
    }
    const better = (a, b) => a.total > b.total
      || (a.total === b.total && (a.completed > b.completed || (a.completed === b.completed && a.longest > b.longest)));
    for (const r of rows) r.rank = 1 + rows.filter((o) => better(o, r)).length;
    const winners = rows.filter((r) => r.rank === 1).map((r) => r.id);
    const topTotal = rows.find((r) => r.rank === 1).total;
    const tiebreak = rows.some((r) => r.total === topTotal && r.rank > 1);
    const standings = [...rows].sort((a, b) => a.rank - b.rank || b.total - a.total);
    return { reason, standings, winners, shared: winners.length > 1, tiebreak, seed: this.gameSeed };
  }

  _finish(reason) {
    this.final = this._computeFinal(reason);
    for (const w of this.final.winners) this.playerById(w).wins++;
    for (const p of this.players) p.offer = null;
    this.phase = PHASES.OVER;
    this.deadline = null;
    this.gamesPlayed++;
    this._act({ type: 'end', seat: -1 });
    const names = this.final.winners.map((id) => this.playerById(id).name);
    this._log(this.final.winners.length > 1 ? `Shared victory: ${names.join(' & ')}.` : `${names[0]} wins.`);
    if (this.gameSeed) this._log(`Replay seed: ${this.gameSeed}`);
  }

  endGame() {
    if (this.phase !== PHASES.SETUP && !this.playing) return fail('Nothing to end.');
    this._log('The host ended the game.');
    this._finish('ended');
    return { ok: true };
  }

  backToLobby() {
    this.players = this.players.filter((p) => p.isBot || p.connected !== false);
    this.spectators = this.spectators.filter((s) => s.connected !== false);
    this._reassignOwner();
    this.phase = PHASES.LOBBY;
    this._resetTable();
    this.lastAction = null;
    this.final = null;
    this.log = [];
    this.gameSeed = '';
    return { ok: true };
  }

  // --- Persistence ---------------------------------------------------------

  /** Host-only snapshot. JSON-safe. Contains secrets: never send it. */
  serialize() {
    return {
      v: STATE_VERSION,
      phase: this.phase,
      settings: { ...this.settings },
      ownerId: this.ownerId,
      idCounter: this.idCounter,
      spectatorCounter: this.spectatorCounter,
      botCounter: this.botCounter,
      gamesPlayed: this.gamesPlayed,
      rngSeed: this.rngSeed,
      rngState: this.rngState,
      gameSeed: this.gameSeed,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, isBot: p.isBot, botLevel: p.botLevel, connected: p.connected,
        standIn: p.standIn, clientId: p.clientId, wins: p.wins,
        hand: p.hand.slice(), waybills: p.waybills.slice(),
        offer: p.offer ? { ids: p.offer.ids.slice(), keepMin: p.offer.keepMin, setup: p.offer.setup } : null,
      })),
      spectators: this.spectators.map((s) => ({ ...s })),
      deck: this.deck.slice(),
      discard: this.discard.slice(),
      market: this.market.slice(),
      waybillDeck: this.waybillDeck.slice(),
      waybillDefs: JSON.parse(JSON.stringify(this.waybillDefs)),
      claims: { ...this.claims },
      turnSeat: this.turnSeat,
      drawn: this.drawn,
      turnNo: this.turnNo,
      deadline: this.deadline,
      endSeat: this.endSeat,
      passCount: this.passCount,
      seq: this.seq,
      lastAction: this.lastAction ? JSON.parse(JSON.stringify(this.lastAction)) : null,
      final: this.final ? JSON.parse(JSON.stringify(this.final)) : null,
      log: this.log.map((e) => ({ ...e })),
    };
  }

  /**
   * Copies only fields serialize() writes, each validated. A game in progress is
   * resumed only if it still adds up (110 consignments, every waybill once,
   * claims on real routes, wagons not overspent); otherwise falls back to the
   * lobby with the players kept.
   */
  restore(snap) {
    const keepNow = this.now;
    this.reset();
    this.now = keepNow;
    if (!isPlainObject(snap)) return this;

    this.settings = normalizeSettings(snap.settings, MAPS);
    this.players = cleanPlayers(snap.players);
    this.spectators = cleanSpectators(snap.spectators);
    this.ownerId = cleanOwner(snap.ownerId, this.players);
    let maxId = 0;
    for (const p of this.players) { const m = /^P(\d+)$/.exec(p.id); if (m) maxId = Math.max(maxId, Number(m[1])); }
    this.idCounter = Math.max(count(snap.idCounter), maxId);
    let maxS = 0;
    for (const s of this.spectators) { const m = /^S(\d+)$/.exec(s.id); if (m) maxS = Math.max(maxS, Number(m[1])); }
    this.spectatorCounter = Math.max(count(snap.spectatorCounter), maxS);
    this.botCounter = count(snap.botCounter);
    this.gamesPlayed = count(snap.gamesPlayed);
    this.rngSeed = Number.isInteger(snap.rngSeed) ? snap.rngSeed >>> 0 : this.rngSeed;
    this.rngState = Number.isInteger(snap.rngState) ? snap.rngState >>> 0 : this.rngSeed;
    this.gameSeed = typeof snap.gameSeed === 'string' ? snap.gameSeed.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) : '';
    this.seq = count(snap.seq);
    this.log = cleanLog(snap.log);
    this.lastAction = cleanLastAction(snap.lastAction);

    const phase = Object.values(PHASES).includes(snap.phase) ? snap.phase : PHASES.LOBBY;
    if (phase === PHASES.LOBBY) { this._dropToLobby(true); return this; }

    const map = getMap(this.settings.map);
    const n = this.players.length;
    const deck = cleanKindList(snap.deck, DECK_SIZE);
    const discard = cleanKindList(snap.discard, DECK_SIZE);
    const market = Array.isArray(snap.market) && snap.market.length === this.settings.marketSize
      ? snap.market.map((k) => (k === null ? null : (Number.isInteger(k) && k >= 0 && k < KINDS ? k : undefined))) : null;
    const defs = cleanWaybillDefs(snap.waybillDefs, map);
    const wbDeck = cleanIdList(snap.waybillDeck);
    const live = map && n >= MIN_PLAYERS && n >= map.players.min && n <= map.players.max
      && deck && discard && market && !market.includes(undefined) && defs
      && Number.isInteger(snap.turnSeat) && snap.turnSeat >= 0 && snap.turnSeat < n && isPlainObject(snap.claims);
    if (!live) { this._dropToLobby(true); return this; }

    this.deck = deck;
    this.discard = discard;
    this.market = market;
    this.waybillDefs = defs;
    this.waybillDeck = wbDeck;
    this.claims = {};
    for (const [rid, pid] of Object.entries(snap.claims)) {
      if (typeof pid === 'string' && this.playerById(pid)) this.claims[rid] = pid;
    }
    this.turnSeat = snap.turnSeat;
    this.drawn = intIn(snap.drawn, 0, 1, 0);
    this.turnNo = count(snap.turnNo);
    this.deadline = Number.isFinite(snap.deadline) && snap.deadline >= 0 ? snap.deadline : null;
    this.endSeat = Number.isInteger(snap.endSeat) && snap.endSeat >= 0 && snap.endSeat < n ? snap.endSeat : null;
    this.passCount = count(snap.passCount);
    this.phase = phase;
    this.final = cleanFinal(snap.final, this.players);
    if (phase === PHASES.OVER && !this.final) { this._dropToLobby(true); return this; }
    if (phase === PHASES.LAST_ROUND && this.endSeat === null) { this._dropToLobby(true); return this; }

    if (!this._consistent()) this._dropToLobby(true);
    return this;
  }

  // Conservation checks used by restore().
  _consistent() {
    const { byId, dropped, siblings } = this._context();
    const kinds = new Array(KINDS).fill(0);
    for (const k of this.deck) kinds[k]++;
    for (const k of this.discard) kinds[k]++;
    for (const k of this.market) if (k !== null) kinds[k]++;
    for (const p of this.players) for (let k = 0; k < KINDS; k++) kinds[k] += p.hand[k];
    const want = buildDeck();
    const wantKinds = new Array(KINDS).fill(0);
    for (const k of want) wantKinds[k]++;
    if (kinds.some((c, k) => c !== wantKinds[k])) return false;

    const seen = new Set();
    const note = (id) => { if (seen.has(id) || !(id in this.waybillDefs)) return false; seen.add(id); return true; };
    for (const id of this.waybillDeck) if (!note(id)) return false;
    for (const p of this.players) {
      for (const id of p.waybills) if (!note(id)) return false;
      if (p.offer) for (const id of p.offer.ids) if (!note(id)) return false;
    }
    if (seen.size !== Object.keys(this.waybillDefs).length) return false;

    for (const [rid, pid] of Object.entries(this.claims)) {
      if (!byId.has(rid) || dropped.has(rid)) return false;
      for (const s of siblings.get(rid) || []) if (this.claims[s] === pid) return false;
    }
    for (const p of this.players) {
      if (this.routesOf(p.id).reduce((a, r) => a + r.length, 0) > this.settings.wagons) return false;
    }
    if (this.phase === PHASES.SETUP && this.players.every((p) => !p.offer)) return false;
    return true;
  }

  _dropToLobby() {
    this.phase = PHASES.LOBBY;
    this._resetTable();
    this.lastAction = null;
    this.final = null;
    this.log = [];
    this.gameSeed = '';
  }

  // --- Views -----------------------------------------------------------------

  /**
   * Everything a device may see. No hands, waybills, deck orders, clientIds or
   * rng state. Every call builds fresh objects.
   */
  publicState() {
    const over = this.phase === PHASES.OVER;
    const hide = this.settings.hideScores && !over;
    const { dropped } = this._context();
    const standing = this.final ? new Map(this.final.standings.map((s) => [s.id, s])) : null;
    const cur = this.playing ? this.players[this.turnSeat] : null;
    return {
      v: STATE_VERSION,
      protocol: PROTOCOL_VERSION,
      phase: this.phase,
      ownerId: this.ownerId,
      settings: { ...this.settings },
      mapId: this.settings.map,
      players: this.players.map((p, seat) => ({
        id: p.id, name: p.name, seat, isBot: p.isBot, botLevel: p.botLevel, connected: p.connected,
        standIn: p.standIn, wins: p.wins,
        handCount: p.hand.reduce((a, b) => a + b, 0),
        waybillCount: p.waybills.length,
        wagons: this.phase === PHASES.LOBBY ? this.settings.wagons : this.wagonsLeft(p.id),
        routeCount: this.routesOf(p.id).length,
        score: hide ? null : (over && standing && standing.get(p.id) ? standing.get(p.id).total : this.routePointsOf(p.id)),
        pending: !!p.offer,
      })),
      spectators: this.spectators.map((s) => ({ id: s.id, name: s.name, connected: s.connected })),
      market: this.market.slice(),
      deckCount: this.deck.length,
      discardCount: this.discard.length,
      waybillDeckCount: this.waybillDeck.length,
      claims: { ...this.claims },
      closed: this.phase === PHASES.LOBBY ? [] : this.closedRoutes(),
      dropped: this.phase === PHASES.LOBBY ? [] : [...dropped],
      turn: cur ? { seat: this.turnSeat, playerId: cur.id, drawn: this.drawn, number: this.turnNo } : null,
      deadline: this.deadline,
      turnTimer: this.settings.turnTimer,
      serverTime: this.now(),
      endTrigger: this.endSeat !== null && this.players[this.endSeat]
        ? { seat: this.endSeat, playerId: this.players[this.endSeat].id } : null,
      currentActors: this.currentActors(),
      lastAction: this.lastAction ? JSON.parse(JSON.stringify(this.lastAction)) : null,
      seq: this.seq,
      log: this.log.map((e) => ({ ...e })),
      final: over && this.final ? JSON.parse(JSON.stringify(this.final)) : null,
    };
  }

  /** One player's secrets: hand, kept waybills, and any pending offer. Null for non-players. */
  privateStateFor(playerId) {
    const p = this.playerById(playerId);
    if (!p) return null;
    const { map } = this._context();
    const owned = new Set(this.routesOf(playerId).map((r) => r.id));
    const waybills = p.waybills.map((id) => {
      const w = this._waybillOf(id);
      return { ...w, done: !!map && connected(map.routes, owned, w.from, w.to) };
    });
    return {
      playerId: p.id,
      hand: p.hand.slice(),
      waybills,
      offer: p.offer ? {
        ids: p.offer.ids.slice(),
        waybills: p.offer.ids.map((id) => this._waybillOf(id)),
        keepMin: Math.min(p.offer.keepMin, p.offer.ids.length),
        setup: p.offer.setup,
      } : null,
    };
  }
}
