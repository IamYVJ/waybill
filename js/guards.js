// ============================================================================
// guards.js — Validation for anything that arrives from another device.
//
// IMPORTS NOTHING. Every other module can depend on this one without creating
// a cycle, and it drops straight into Node for the test suite.
//
// Waybill is a HIDDEN-INFORMATION game: a guest must never be handed another
// player's hand or waybills, and the host never trusts a guest. These
// functions bound the SHAPE and SIZE of every field a peer can send, and the
// shape of the state a host sends back, so a hostile or buggy peer cannot
// crash a tab or hand the engine a million-key object. They are NOT rule
// enforcement (that lives in state.js) and NOT authentication.
// ============================================================================

export const MAX_TYPE_LEN = 40;

export function validEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.type !== 'string' || !msg.type || msg.type.length > MAX_TYPE_LEN) return null;
  return msg;
}

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export function validClientId(raw) {
  return typeof raw === 'string' && CLIENT_ID_RE.test(raw) ? raw : null;
}

export function validPlayerId(raw) {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 64 ? raw : null;
}

// Settings patches: capped at 16 keys. Contents are re-derived key by key in
// rules.js normalizeSettings; this only caps the work.
const MAX_PATCH_KEYS = 16;
export function validConfigPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (!keys.length || keys.length > MAX_PATCH_KEYS) return null;
  return raw;
}
export const validSettingsPatch = validConfigPatch;

const MAX_NAME_LEN = 64;
export function validNameField(raw) {
  return typeof raw === 'string' && raw.length <= MAX_NAME_LEN ? raw : null;
}

// --- Game fields -----------------------------------------------------------
// Hardcoded rather than imported: this file imports nothing.
const KINDS = 9;
const MAX_MARKET = 7;
const MAX_PLAYERS = 5;
const MAX_SPECTATORS = 8;
const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

/** A route id from a map file. */
export function validRouteId(raw) {
  return typeof raw === 'string' && ID_RE.test(raw) ? raw : null;
}

/** A market slot index 0..6. */
export function validSlot(raw) {
  return Number.isInteger(raw) && raw >= 0 && raw < MAX_MARKET ? raw : null;
}

/** A payment: 9 integer counts (colours 0..7 then Any), each 0..8. Returns a fresh copy. */
export function validPayment(raw) {
  if (!Array.isArray(raw) || raw.length !== KINDS) return null;
  for (const n of raw) if (!Number.isInteger(n) || n < 0 || n > 8) return null;
  return raw.slice();
}

/** 1..5 distinct waybill ids. Returns a fresh array. */
export function validWaybillIds(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) return null;
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !ID_RE.test(id) || out.includes(id)) return null;
    out.push(id);
  }
  return out;
}

export function validRole(raw) {
  return raw === 'player' || raw === 'spectator' ? raw : null;
}

const LEVEL_IDS = ['easy', 'medium', 'hard'];
export function validBotLevel(raw) {
  return typeof raw === 'string' && LEVEL_IDS.includes(raw) ? raw : null;
}

/** -1 or 1, for moveSeat. */
export function validDir(raw) {
  return raw === -1 || raw === 1 ? raw : null;
}

// A leaky-bucket rate limiter. `now` is a parameter so tests can drive it.
export class TokenBucket {
  constructor({ capacity = 40, refillPerSec = 15, now = Date.now() } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.last = now;
  }

  take(now = Date.now()) {
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// 64KB. The largest legitimate message is a full public state broadcast.
export const MAX_FRAME_BYTES = 65536;

// The only place a raw PeerJS payload becomes an object. Binary rejected.
export function decodePeerFrame(raw, { maxBytes = MAX_FRAME_BYTES } = {}) {
  if (typeof raw === 'string') {
    if (raw.length > maxBytes) return null;
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return null; }
    return validEnvelope(msg);
  }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return null;
  return validEnvelope(raw);
}

// Simultaneous peer connections the host holds open (players, spectators, and
// reconnecting devices that are briefly present twice).
export const MAX_CONNECTIONS = 16;

const MAX_LOG = 60;
const PHASES = ['lobby', 'setup', 'play', 'lastRound', 'over'];

function isPlainObject(raw) {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}
function intIn(n, lo, hi) {
  return Number.isInteger(n) && n >= lo && n <= hi;
}
function boundedArray(raw, max) {
  return Array.isArray(raw) && raw.length <= max;
}
function str(s, max) {
  return typeof s === 'string' && s.length <= max;
}
function waybillOk(w) {
  return isPlainObject(w) && str(w.id, 24) && str(w.from, 24) && str(w.to, 24) && intIn(w.value, 0, 200);
}

/**
 * The host's public broadcast, as received by a guest. Shape and bounds only: a
 * guest has no engine and cannot verify legality. Returns the object or null.
 * Never throws, whatever it is given.
 */
export function validPublicState(raw) {
  try {
    if (!isPlainObject(raw)) return null;
    if (!PHASES.includes(raw.phase)) return null;
    if (!isPlainObject(raw.settings) || !str(raw.settings.map, 24)) return null;

    if (!Array.isArray(raw.players) || raw.players.length > MAX_PLAYERS) return null;
    for (const p of raw.players) {
      if (!isPlainObject(p) || !str(p.id, 64) || !p.id || !str(p.name, 64)) return null;
      if (!intIn(p.handCount, 0, 400) || !intIn(p.waybillCount, 0, 100)) return null;
      if (!intIn(p.wagons, 0, 100) || !intIn(p.routeCount, 0, 200)) return null;
      if (p.score !== null && !intIn(p.score, -2000, 2000)) return null;
      if (!intIn(p.wins, 0, 100000)) return null;
    }
    const n = raw.players.length;

    if (!Array.isArray(raw.spectators) || raw.spectators.length > MAX_SPECTATORS) return null;
    for (const s of raw.spectators) {
      if (!isPlainObject(s) || !str(s.id, 64) || !str(s.name, 64)) return null;
    }

    if (!Array.isArray(raw.market) || raw.market.length > MAX_MARKET) return null;
    for (const k of raw.market) if (k !== null && !intIn(k, 0, KINDS - 1)) return null;
    if (!intIn(raw.deckCount, 0, 200) || !intIn(raw.discardCount, 0, 200)) return null;
    if (!intIn(raw.waybillDeckCount, 0, 200)) return null;

    if (!isPlainObject(raw.claims)) return null;
    const claimKeys = Object.keys(raw.claims);
    if (claimKeys.length > 250) return null;
    for (const k of claimKeys) if (!str(raw.claims[k], 64)) return null;
    if (!boundedArray(raw.closed, 250) || !boundedArray(raw.dropped, 250)) return null;
    for (const id of raw.closed) if (!str(id, 24)) return null;
    for (const id of raw.dropped) if (!str(id, 24)) return null;

    if (raw.turn !== null) {
      if (!isPlainObject(raw.turn)) return null;
      if (!intIn(raw.turn.seat, 0, Math.max(0, n - 1)) || !intIn(raw.turn.drawn, 0, 2)) return null;
    }
    if (raw.deadline !== null && !(Number.isFinite(raw.deadline) && raw.deadline >= 0)) return null;
    if (!intIn(raw.seq, 0, 1e9)) return null;

    if (!Array.isArray(raw.log) || raw.log.length > MAX_LOG) return null;
    for (const e of raw.log) if (!isPlainObject(e) || !str(e.text, 400)) return null;

    if (raw.currentActors !== undefined) {
      if (!boundedArray(raw.currentActors, MAX_PLAYERS)) return null;
      for (const id of raw.currentActors) if (typeof id !== 'string') return null;
    }
    if (raw.lastAction !== null && raw.lastAction !== undefined && !isPlainObject(raw.lastAction)) return null;

    if (raw.final !== null && raw.final !== undefined) {
      const f = raw.final;
      if (!isPlainObject(f) || !boundedArray(f.standings, MAX_PLAYERS) || !boundedArray(f.winners, MAX_PLAYERS)) return null;
      for (const s of f.standings) {
        if (!isPlainObject(s) || !str(s.id, 64) || !boundedArray(s.waybills, 100)) return null;
        for (const w of s.waybills) if (!waybillOk(w)) return null;
      }
    }
    return raw;
  } catch (_) { return null; }
}

/** A guest's private view: { hand, waybills[], offer|null }. Shape and bounds only. */
export function validPrivateState(raw) {
  try {
    if (!isPlainObject(raw)) return null;
    if (!Array.isArray(raw.hand) || raw.hand.length !== KINDS) return null;
    for (const c of raw.hand) if (!intIn(c, 0, 400)) return null;
    if (!boundedArray(raw.waybills, 100)) return null;
    for (const w of raw.waybills) if (!waybillOk(w)) return null;
    if (raw.offer !== null) {
      if (!isPlainObject(raw.offer) || !boundedArray(raw.offer.waybills, 5)) return null;
      for (const w of raw.offer.waybills) if (!waybillOk(w)) return null;
      if (!intIn(raw.offer.keepMin, 1, 5)) return null;
    }
    return raw;
  } catch (_) { return null; }
}
