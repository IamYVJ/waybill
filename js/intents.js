// ============================================================================
// intents.js — The single dispatcher. THE ONLY PLACE A MOVE IS APPLIED.
//
// Pass & play, bots and online (peer-to-peer) all go through
// applyGameIntent(). Transport-neutral on purpose: no sockets, no peer ids, no
// broadcasting. Connection lifecycle (join, leave, reconnect, spectators
// arriving) belongs to the transport and calls engine.addPlayer / addSpectator
// / removePlayer directly.
//
// Two ideas kept separate from day one:
//   isHost   this tab runs the engine (decides local apply vs send over wire).
//   isOwner  this player holds the room's controls (gates OWNER_INTENTS).
//
// Every field is validated by a guards.js function before the engine sees it;
// the engine then enforces turn order and the rules. A refusal returns
// { ok: false, error } with text meant for the player.
//
//   Player intents  (actor must be a seated player; spectators are refused)
//     drawMarket     { slot }
//     drawDeck
//     claim          { routeId, payment: [9 ints] }
//     drawWaybills
//     keepWaybills   { ids: [waybillId..] }
//     setName        { name }
//   Owner intents
//     setSettings    { settings: {..patch..} }
//     addBot         { level }
//     removePlayer   { playerId }
//     setBotLevel    { playerId, level }
//     moveSeat       { playerId, dir: -1|1 }
//     shuffleSeats
//     standIn        { playerId }
//     kickSpectator  { spectatorId }
//     startGame / endGame / playAgain / backToLobby
// ============================================================================

import {
  validConfigPatch, validNameField, validPlayerId, validBotLevel, validDir,
  validRouteId, validSlot, validPayment, validWaybillIds,
} from './guards.js';

export const PLAYER_INTENTS = Object.freeze([
  'drawMarket', 'drawDeck', 'claim', 'drawWaybills', 'keepWaybills', 'setName',
]);

export const OWNER_INTENTS = Object.freeze([
  'setSettings', 'addBot', 'removePlayer', 'setBotLevel', 'moveSeat', 'shuffleSeats',
  'standIn', 'kickSpectator', 'startGame', 'endGame', 'playAgain', 'backToLobby',
]);

export const GAME_INTENTS = Object.freeze([...PLAYER_INTENTS, ...OWNER_INTENTS]);

const NEEDS_OWNER = new Set(OWNER_INTENTS);
const PLAY_ONLY = new Set(['drawMarket', 'drawDeck', 'claim', 'drawWaybills', 'keepWaybills']);

function done(result) { return { handled: true, result: result || { ok: true } }; }
// Own-card details (a deck draw's colour, offered waybill ids) are read through
// privateStateFor, never echoed in a result a transport might relay.
function plain(r) { return r && r.ok ? { ok: true } : r; }
function refuse(error) { return done({ ok: false, error }); }
const UNHANDLED = Object.freeze({ handled: false, result: null });

/**
 * Applies one intent from one actor id (a player or, for refusals, a spectator).
 * Returns { handled, result }: `handled:false` = not ours (transport business);
 * `handled:true` with `result.ok === false` = understood and refused.
 */
export function applyGameIntent(engine, actorId, msg) {
  const type = msg && typeof msg === 'object' ? msg.type : undefined;
  if (typeof type !== 'string') return UNHANDLED;
  if (!GAME_INTENTS.includes(type)) return UNHANDLED;

  if (NEEDS_OWNER.has(type) && !engine.isOwner(actorId)) return refuse('Only the host can change the game.');
  if (PLAY_ONLY.has(type) && !engine.playerById(actorId)) return refuse('Spectators cannot play.');

  switch (type) {
    case 'drawMarket': {
      const slot = validSlot(msg.slot);
      if (slot === null) return refuse('That is not a market slot.');
      return done(plain(engine.drawMarket(actorId, slot)));
    }
    case 'drawDeck':
      return done(plain(engine.drawDeck(actorId)));

    case 'claim': {
      const routeId = validRouteId(msg.routeId);
      if (routeId === null) return refuse('That is not a route.');
      const payment = validPayment(msg.payment);
      if (payment === null) return refuse('That is not a valid payment.');
      return done(engine.claim(actorId, routeId, payment));
    }
    case 'drawWaybills':
      return done(plain(engine.drawWaybills(actorId)));

    case 'keepWaybills': {
      const ids = validWaybillIds(msg.ids);
      if (ids === null) return refuse('Choose which waybills to keep.');
      return done(engine.keepWaybills(actorId, ids));
    }
    case 'setName': {
      const name = validNameField(msg.name);
      if (name === null) return refuse('That name is too long.');
      return done(engine.setName(actorId, name));
    }

    case 'setSettings': {
      const patch = validConfigPatch(msg.settings);
      if (!patch) return refuse('Those settings make no sense.');
      return done(engine.setSettings(patch));
    }
    case 'addBot':
      return done(engine.addBot(validBotLevel(msg.level) || undefined));

    case 'removePlayer': {
      const id = validPlayerId(msg.playerId);
      if (id === null) return refuse('No such player.');
      return done(engine.kickPlayer(id));
    }
    case 'setBotLevel': {
      const id = validPlayerId(msg.playerId);
      const level = validBotLevel(msg.level);
      if (id === null || level === null) return refuse('No such bot.');
      return done(engine.setBotLevel(id, level));
    }
    case 'moveSeat': {
      const id = validPlayerId(msg.playerId);
      const dir = validDir(msg.dir);
      if (id === null || dir === null) return refuse('Cannot move that seat.');
      return done(engine.moveSeat(id, dir));
    }
    case 'shuffleSeats':
      return done(engine.shuffleSeats());

    case 'standIn': {
      const id = validPlayerId(msg.playerId);
      if (id === null) return refuse('No such player.');
      return done(engine.standIn(id));
    }
    case 'kickSpectator': {
      const id = validPlayerId(msg.spectatorId);
      if (id === null) return refuse('No such spectator.');
      return done(engine.kickSpectator(id));
    }
    case 'startGame': return done(engine.startGame());
    case 'endGame': return done(engine.endGame());
    case 'playAgain': return done(engine.playAgain());
    case 'backToLobby': return done(engine.backToLobby());
    default: return UNHANDLED;
  }
}
