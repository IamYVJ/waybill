// ============================================================================
// rules.js — Constants, payment legality, settings normalisation and shared
// helpers. IMPORTS NOTHING. Pure: no DOM, no clock, no globals beyond crypto.
//
// A "hand" is an array of 9 counts indexed by colour (0..7) with ANY (8) last.
// A "payment" has the same shape: how many cards of each kind are spent.
// ============================================================================

export const PROTOCOL_VERSION = 1;

// --- Colours -----------------------------------------------------------------
export const COLOURS = 8;          // real colours 0..7
export const ANY = 8;              // wild index
export const KINDS = 9;            // length of a hand / payment array

export const COLOUR_INFO = Object.freeze([
  Object.freeze({ id: 0, name: 'Brick',  pattern: 'solid',    glyph: '■' }),
  Object.freeze({ id: 1, name: 'Ochre',  pattern: 'diagonal', glyph: '◆' }),
  Object.freeze({ id: 2, name: 'Moss',   pattern: 'dots',     glyph: '●' }),
  Object.freeze({ id: 3, name: 'Teal',   pattern: 'waves',    glyph: '≈' }),
  Object.freeze({ id: 4, name: 'Indigo', pattern: 'crosshatch', glyph: '✕' }),
  Object.freeze({ id: 5, name: 'Plum',   pattern: 'chevrons', glyph: '▲' }),
  Object.freeze({ id: 6, name: 'Chalk',  pattern: 'rings',    glyph: '○' }),
  Object.freeze({ id: 7, name: 'Soot',   pattern: 'bars',     glyph: '∥' }),
  Object.freeze({ id: 8, name: 'Any',    pattern: 'sparkle',  glyph: '✱' }),
]);
export const COLOUR_NAMES = Object.freeze(COLOUR_INFO.map((c) => c.name));
export const COLOUR_GLYPHS = Object.freeze(COLOUR_INFO.map((c) => c.glyph));
export const COLOUR_PATTERNS = Object.freeze(COLOUR_INFO.map((c) => c.pattern));

export function colourName(k) { return COLOUR_NAMES[k] || '?'; }
export function isColour(k) { return Number.isInteger(k) && k >= 0 && k < COLOURS; }
export function isKind(k) { return Number.isInteger(k) && k >= 0 && k <= ANY; }

// --- Scoring and deck --------------------------------------------------------
export const ROUTE_POINTS = Object.freeze({ 1: 1, 2: 2, 3: 4, 4: 7, 5: 10, 6: 15, 7: 18, 8: 21 });
export const MIN_ROUTE_LENGTH = 1;
export const MAX_ROUTE_LENGTH = 8;
export function routePoints(length) { return ROUTE_POINTS[length] || 0; }

export const PER_COLOUR = 12;
export const ANY_COUNT = 14;
export const DECK_SIZE = COLOURS * PER_COLOUR + ANY_COUNT;   // 110
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 5;
export const LONGEST_TIE_SHARED = true;

/** Fresh unshuffled deck: array of kind indices 0..8. */
export function buildDeck() {
  const out = [];
  for (let c = 0; c < COLOURS; c++) for (let i = 0; i < PER_COLOUR; i++) out.push(c);
  for (let i = 0; i < ANY_COUNT; i++) out.push(ANY);
  return out;
}

export function emptyHand() { return new Array(KINDS).fill(0); }
export function handSize(hand) { let n = 0; for (const x of hand) n += x; return n; }

// --- Payment -----------------------------------------------------------------
/**
 * Why `payment` cannot claim `route` from `hand`, or null if it can.
 * Route needs `route.length` cards of ONE colour (the route colour, or any single
 * colour if grey); Any substitutes freely. Never mutates.
 */
export function paymentRefusal(hand, route, payment) {
  if (!Array.isArray(hand) || hand.length !== KINDS) return 'Bad hand.';
  if (!route || !Number.isInteger(route.length)) return 'Bad route.';
  if (!Array.isArray(payment) || payment.length !== KINDS) return 'Bad payment.';
  let total = 0;
  let used = -1;
  for (let k = 0; k < KINDS; k++) {
    const n = payment[k];
    if (!Number.isInteger(n) || n < 0) return 'Bad payment.';
    if (n > hand[k]) return `You do not have ${n} ${colourName(k)}.`;
    total += n;
    if (n > 0 && k !== ANY) {
      if (used !== -1) return 'Pay with a single colour.';
      used = k;
    }
  }
  if (total !== route.length) return `This route costs ${route.length} cards.`;
  if (used !== -1 && route.colour !== null && route.colour !== undefined && route.colour !== used) {
    return `This route needs ${colourName(route.colour)}.`;
  }
  return null;
}

export function canPay(hand, route, payment) { return paymentRefusal(hand, route, payment) === null; }

/**
 * Every distinct legal payment for `route` from `hand`, as 9-count arrays.
 * Ordered: fewest Any first, then lowest colour. An all-Any payment appears once.
 */
export function legalPayments(hand, route) {
  const out = [];
  if (!Array.isArray(hand) || hand.length !== KINDS || !route) return out;
  const len = route.length;
  const colours = route.colour === null || route.colour === undefined
    ? Array.from({ length: COLOURS }, (_, i) => i)
    : [route.colour];
  const maxAny = Math.min(hand[ANY], len);
  for (let a = 0; a <= maxAny; a++) {
    const need = len - a;
    if (need === 0) {
      const p = emptyHand(); p[ANY] = len; out.push(p);
      continue;
    }
    for (const c of colours) {
      if (hand[c] >= need) {
        const p = emptyHand(); p[c] = need; p[ANY] = a; out.push(p);
      }
    }
  }
  return out;
}

export function canAfford(hand, route) { return legalPayments(hand, route).length > 0; }

// --- Randomness --------------------------------------------------------------
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cryptoRng() {
  return function rng() {
    const source = globalThis.crypto || (typeof window !== 'undefined' ? window.crypto : null);
    if (!source || !source.getRandomValues) return Math.random();
    const buf = new Uint32Array(1);
    source.getRandomValues(buf);
    return buf[0] / 4294967296;
  };
}

/** Uniform integer in [0, n). */
export function randInt(rng, n) {
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(n - 1, Math.floor(rng() * n));
}

/** Fisher-Yates on a copy. */
export function shuffle(arr, rng = cryptoRng()) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(rng, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 32-bit FNV-1a of a string (UTF-16 code units). */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    const hi = s.charCodeAt(i) >>> 8;
    if (hi) { h ^= hi; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h >>> 0;
}

export const NAME_MAX = 16;
export function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

// --- Bot levels --------------------------------------------------------------
export const BOT_LEVELS = Object.freeze([
  Object.freeze({ id: 'easy', name: 'Easy', blurb: 'Chases one waybill at a time.' }),
  Object.freeze({ id: 'medium', name: 'Medium', blurb: 'Plans several waybills and claims bottlenecks first.' }),
  Object.freeze({ id: 'hard', name: 'Hard', blurb: 'Replans every turn, races the clock and blocks rivals.' }),
]);
export const DEFAULT_BOT_LEVEL = 'medium';
export function botLevelFor(level) {
  return BOT_LEVELS.some((l) => l.id === level) ? level : DEFAULT_BOT_LEVEL;
}

// --- Settings ----------------------------------------------------------------
export const WAGONS_MIN = 10;
export const WAGONS_MAX = 60;
export const DEFAULT_WAGONS = 45;
export const TURN_TIMERS = Object.freeze([0, 30, 60, 90, 120]);
export const CHAIN_BONUSES = Object.freeze([0, 10, 15]);
export const SEED_RE = /^[A-Za-z0-9]{0,12}$/;
export const SEED_MODES = Object.freeze(['random', 'fixed']);
export const MAX_PATCH_KEYS = 16;

export const DEFAULT_SETTINGS = Object.freeze({
  map: 'usa',
  wagons: DEFAULT_WAGONS,
  doubleRoutes: true,
  doubleRoutesMinPlayers: 3,
  waybillsDealt: 3,
  waybillsKeepMin: 2,
  longestChainBonus: 10,
  marketSize: 5,
  anyLimitReshuffle: true,
  endThreshold: 2,
  turnTimer: 0,
  hideScores: false,
  seedMode: 'random',
  seed: '',
  allowSpectators: false,
  maxSpectators: 4,
  previews: true,
  showRouteLengths: true,
});
export const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS));

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}
function bool(v, fallback) { return typeof v === 'boolean' ? v : fallback; }
function oneOf(v, list, fallback) { return list.includes(v) ? v : fallback; }

/** The registry may be a plain {id: map} object or a Map. */
function lookupMap(registry, id) {
  if (!registry) return null;
  if (registry instanceof Map) return registry.get(id) || null;
  return Object.prototype.hasOwnProperty.call(registry, id) ? registry[id] : null;
}
function firstMapId(registry) {
  if (!registry) return DEFAULT_SETTINGS.map;
  const ids = registry instanceof Map ? [...registry.keys()] : Object.keys(registry);
  return ids.includes(DEFAULT_SETTINGS.map) ? DEFAULT_SETTINGS.map : (ids[0] || DEFAULT_SETTINGS.map);
}

/**
 * Rebuilds a full settings object from `raw` (never copies unknown keys).
 * `mapRegistry`: {id: map} (or Map). `prev`: optional previous settings; when
 * given and the map changed without an explicit wagons value, wagons resets to
 * the new map's default. Without `prev`, missing/invalid wagons also takes the
 * map default. Idempotent.
 */
export function normalizeSettings(raw, mapRegistry, prev = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const old = prev && typeof prev === 'object' ? prev : null;

  let map = typeof src.map === 'string' && lookupMap(mapRegistry, src.map) ? src.map : null;
  if (map === null) {
    map = old && typeof old.map === 'string' && lookupMap(mapRegistry, old.map) ? old.map : firstMapId(mapRegistry);
  }
  const mapDef = lookupMap(mapRegistry, map);
  const mapWagons = clampInt(mapDef && mapDef.wagons, WAGONS_MIN, WAGONS_MAX, DEFAULT_WAGONS);

  const mapChanged = !!old && old.map !== map;
  let wagons;
  if (typeof src.wagons === 'number' && Number.isFinite(src.wagons)) {
    wagons = clampInt(src.wagons, WAGONS_MIN, WAGONS_MAX, mapWagons);
  } else if (mapChanged || !old || typeof old.wagons !== 'number') {
    wagons = mapWagons;
  } else {
    wagons = clampInt(old.wagons, WAGONS_MIN, WAGONS_MAX, mapWagons);
  }

  const get = (k) => (k in src ? src[k] : (old ? old[k] : undefined));
  const D = DEFAULT_SETTINGS;

  const waybillsDealt = clampInt(get('waybillsDealt'), 2, 5, D.waybillsDealt);
  const waybillsKeepMin = Math.min(waybillsDealt, clampInt(get('waybillsKeepMin'), 1, 5, D.waybillsKeepMin));

  let seedMode = oneOf(get('seedMode'), SEED_MODES, D.seedMode);
  let seed = get('seed');
  seed = typeof seed === 'string' ? seed.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) : '';
  if (seedMode === 'fixed' && seed === '') seedMode = 'random';

  return {
    map,
    wagons,
    doubleRoutes: bool(get('doubleRoutes'), D.doubleRoutes),
    doubleRoutesMinPlayers: clampInt(get('doubleRoutesMinPlayers'), 2, 4, D.doubleRoutesMinPlayers),
    waybillsDealt,
    waybillsKeepMin,
    longestChainBonus: oneOf(get('longestChainBonus'), CHAIN_BONUSES, D.longestChainBonus),
    marketSize: clampInt(get('marketSize'), 3, 7, D.marketSize),
    anyLimitReshuffle: bool(get('anyLimitReshuffle'), D.anyLimitReshuffle),
    endThreshold: clampInt(get('endThreshold'), 0, 5, D.endThreshold),
    turnTimer: oneOf(get('turnTimer'), TURN_TIMERS, D.turnTimer),
    hideScores: bool(get('hideScores'), D.hideScores),
    seedMode,
    seed,
    allowSpectators: bool(get('allowSpectators'), D.allowSpectators),
    maxSpectators: clampInt(get('maxSpectators'), 0, 8, D.maxSpectators),
    previews: bool(get('previews'), D.previews),
    showRouteLengths: bool(get('showRouteLengths'), D.showRouteLengths),
  };
}

/** A settings patch must be a plain object of 1..16 keys; returns it or null. */
export function validConfigPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (!keys.length || keys.length > MAX_PATCH_KEYS) return null;
  return raw;
}

/** Seed used by the engine: numeric seed for the rng from settings. null = random. */
export function seedNumber(settings) {
  return settings && settings.seedMode === 'fixed' && settings.seed !== '' ? fnv1a(settings.seed) : null;
}

export function describeSettings(s) {
  const out = [];
  out.push(`${s.wagons} wagons`);
  out.push(s.doubleRoutes ? 'Double routes' : 'Single routes');
  if (s.longestChainBonus) out.push(`Longest chain +${s.longestChainBonus}`);
  if (s.turnTimer) out.push(`${s.turnTimer}s timer`);
  return out;
}
