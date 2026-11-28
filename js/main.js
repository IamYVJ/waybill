// ============================================================================
// main.js — The controller. Owns `app` (what ui.js draws), the engine (on the
// tab that runs it), the network, and every user intent.
//
// Three ways to play share ONE path: an intent goes through dispatchIntent(),
// which either applies it locally (applyGameIntent) or, for an online guest,
// sends it to the host. After any change the host calls hostSync(): project the
// public state, save the snapshot, send each connection its OWN projection
// (pub + that player's priv; spectators get pub only), then draw.
//
//   isHost   this tab runs the engine (pass & play, bots, and an online host)
//   isOwner  this player holds the room's controls (read from pub.ownerId)
//
// Waybill hides information, so nothing here ever broadcasts one shared frame:
// a guest never sees another player's hand or waybills. In pass & play the
// curtain (app.ui.curtain) keeps the next player's hand off screen until the
// device has been handed over.
// ============================================================================

import { GameEngine } from './state.js';
import { applyGameIntent, PLAYER_INTENTS } from './intents.js';
import { createBotDriver } from './bot.js';
import { createHost, joinHost, describePeerError, isFatalPeerError } from './net.js';
import {
  validEnvelope, validClientId, validNameField, validPlayerId, validPublicState, validPrivateState, validRole,
} from './guards.js';
import { render, paintCountdown, viewCtx, routeClaimState, turnGate } from './ui.js';
import {
  clientId, saveSession, loadSession, clearSession, saveEngineSnapshot, loadEngineSnapshot,
  generateRoomCode, normalizeCode, CODE_LENGTH, copyText, inviteUrl, loadName, saveName,
  loadCode, saveCode, readRoomParam, captureFocus, restoreFocus,
} from './util.js';
import { PROTOCOL_VERSION, DEFAULT_BOT_LEVEL, cleanName, colourName } from './rules.js';
import { getMap } from './maps/index.js';
import { serverConfigured } from './config.js';
import { keepAwake } from './wakelock.js';

const BOT_TICK_MS = 120;
const CLOCK_TICK_MS = 1000;
const RECLAIM_DELAYS_MS = [2000, 4000, 8000, 8000];
const SEED_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

const NET_NOTE = {
  retrying: 'Connection dropped. Trying again…',
  lost: 'Connection lost. Open the menu and leave to go back home.',
};

const VERSION_TEXT = 'This game is on a different version. Refresh the page (Ctrl+Shift+R) and try again.';
const REFUSED_TEXT = {
  full: 'That game is full.',
  'in-progress': 'That game has already started. If spectators are allowed, use Watch instead.',
  'no-spectators': 'That game does not allow spectators.',
  version: VERSION_TEXT,
  removed: 'The host removed you from the game.',
  own: 'That is your own game. Open the link on another device or in another browser.',
};

// --- State ------------------------------------------------------------------------

const app = {
  screen: 'home',            // 'home' | 'lobby' | 'game'
  mode: null,                // 'hotseat' | 'bots' | 'p2p'
  pub: null,
  priv: null,
  me: { id: null, name: loadName(), isHost: false, isOwner: false, role: 'player', specId: null },
  net: '',
  code: '',
  notice: '',
  thinking: false,
  copied: '',
  joinCode: '',
  nameDrafts: {},
  skew: 0,                   // host clock minus ours, from pub.serverTime
  ui: {},
};

function resetUi() {
  app.ui = {
    viewerId: null, curtain: false, revealedId: null,
    selRoute: null, selWaybill: null, keep: null, keepSig: '',
    sheet: null, dockOpen: false, logOpen: true, showClaimable: true,
    newBotLevel: DEFAULT_BOT_LEVEL, seedDraft: undefined, finalOpen: {},
  };
}
resetUi();

let engine = null;             // only on the tab that runs the game
let host = null;               // online host: the createHost handle
let guest = null;              // online guest: the joinHost handle
const conns = new Map();       // host: connId -> { id, role: 'player'|'spectator' }
const botDriver = createBotDriver();
let botTimer = null;
let clockTimer = null;
let paintTimer = null;
let lastSeenSeq;               // undefined until the first state is adopted
let lastHand = null;
let reclaiming = false;
let reclaimAttempt = 0;
let rerolled = false;
let reclaimTimer = null;
let lastPeerError = null;
let welcomed = false;
let netNotice = '';
let softTimer = null;
let sheetReturn = null;
let wasSheet = false;
let wasCurtain = false;
let wasScreen = '';
let freshTimer = null;

const root = () => document.getElementById('app');

// --- Drawing --------------------------------------------------------------------------

function announce(text) {
  const n = document.getElementById('announce');
  if (n && text) n.textContent = text;
}

function markFresh() {
  const r = root();
  if (!r) return;
  r.classList.add('fresh');
  clearTimeout(freshTimer);
  freshTimer = setTimeout(() => r.classList.remove('fresh'), 450);
}

function draw() {
  const r = root();
  if (!r) return;
  if (app.screen !== wasScreen) { wasScreen = app.screen; markFresh(); }
  const focus = captureFocus();
  const before = document.activeElement;
  if (app.ui.sheet && !wasSheet) sheetReturn = before && before !== document.body ? before : null;
  render(r, app, I);
  restoreFocus(focus);
  const open = !!app.ui.sheet;
  if (open && !wasSheet) {
    const s = document.getElementById('sheet');
    if (s) s.focus({ preventScroll: true });
  } else if (!open && wasSheet) {
    const back = sheetReturn && document.contains(sheetReturn) ? sheetReturn : null;
    if (back) { try { back.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
    sheetReturn = null;
  }
  wasSheet = open;
  const curtain = !!app.ui.curtain && app.screen === 'game';
  if (curtain && !wasCurtain) {
    const b = document.getElementById('curtain-go');
    if (b) b.focus({ preventScroll: true });
  }
  wasCurtain = curtain;
  keepAwake(app.screen !== 'home');
  syncPaint();
}

function softNotice(text) {
  app.notice = text;
  announce(text);
  draw();
  clearTimeout(softTimer);
  softTimer = setTimeout(() => { if (app.notice === text) { app.notice = ''; draw(); } }, 4500);
}

// Countdown: one cheap interval on every device, painted without a redraw.
function syncPaint() {
  const on = app.screen === 'game' && app.pub && app.pub.deadline !== null && app.pub.deadline !== undefined;
  if (on && !paintTimer) paintTimer = setInterval(paintTick, 1000);
  else if (!on && paintTimer) { clearInterval(paintTimer); paintTimer = null; }
}

function paintTick() {
  const s = paintCountdown(app);
  if (s === 10 && app.pub && !app.ui.curtain) {
    const c = viewCtx(app);
    if (c.myTurn || (c.setup && c.hasOffer)) announce('Ten seconds left.');
  }
}

// What a screen-reader user hears for each thing that happens at the table.
function announceFor(pub, la) {
  const name = (seat) => (pub.players[seat] && pub.players[seat].name) || `Player ${seat + 1}`;
  const map = getMap(pub.settings.map);
  const st = (id) => { const s = map && map.stations.find((x) => x.id === id); return s ? s.name : id; };
  let text = '';
  switch (la.type) {
    case 'start': text = 'Game on. Choose your waybills.'; break;
    case 'drawMarket': text = `${name(la.seat)} took a face-up ${colourName(la.kind)}.`; break;
    case 'drawDeck': text = `${name(la.seat)} drew from the deck.`; break;
    case 'claim': {
      const r = map && map.routes.find((x) => x.id === la.routeId);
      text = r ? `${name(la.seat)} claimed ${st(r.from)} to ${st(r.to)}.` : `${name(la.seat)} claimed a route.`;
      break;
    }
    case 'drawWaybills': text = `${name(la.seat)} drew waybills.`; break;
    case 'keepWaybills': text = `${name(la.seat)} kept ${la.kept} waybills.`; break;
    case 'pass': text = `${name(la.seat)} has no move and passes.`; break;
    case 'end': text = 'Game over.'; break;
    default: break;
  }
  if (la.auto) text = `Time ran out. ${text}`;
  // A deck draw is public as "drew from the deck"; the viewer alone hears the colour.
  if (la.type === 'drawDeck' && app.mode !== 'hotseat' && la.seat === mySeat() && app.priv && lastHand) {
    const k = app.priv.hand.findIndex((n, i) => n > lastHand[i]);
    if (k >= 0) text += ` You drew ${colourName(k)}.`;
  }
  const c = app.pub && app.ui.viewerId ? viewCtx(app) : null;
  if (pub.phase === 'play' || pub.phase === 'lastRound') {
    const cur = pub.turn ? pub.players[pub.turn.seat] : null;
    if (cur && app.mode === 'hotseat') text += ` ${cur.name}, your turn.`;
    else if (c && c.myTurn) text += c.hasOffer ? ' Choose your waybills.' : (pub.turn.drawn === 1 ? ' Draw one more card.' : ' Your turn.');
  }
  announce(text.trim());
}

function mySeat() {
  return app.pub && app.ui.viewerId ? app.pub.players.findIndex((p) => p.id === app.ui.viewerId) : -1;
}

// The player whose hand this screen shows. Pass & play: whoever is up (a human).
function computeViewer() {
  const pub = app.pub;
  if (!pub) return null;
  if (app.mode === 'hotseat') {
    if (pub.phase !== 'setup' && pub.phase !== 'play' && pub.phase !== 'lastRound') return null;
    const id = (pub.currentActors || []).find((a) => { const p = pub.players.find((x) => x.id === a); return p && !p.isBot; });
    return id || null;
  }
  return app.me.role === 'spectator' ? null : app.me.id;
}

// Settle the pass & play curtain for the (new) viewer.
function settleCurtain() {
  const ui = app.ui;
  const pub = app.pub;
  const humans = pub ? pub.players.filter((p) => !p.isBot).length : 0;
  if (app.mode !== 'hotseat' || !ui.viewerId) { ui.curtain = false; if (!ui.viewerId) ui.revealedId = null; return; }
  ui.curtain = humans >= 2 && ui.viewerId !== ui.revealedId;
}

function syncKeep() {
  const ui = app.ui;
  const offer = app.priv && !ui.curtain ? app.priv.offer : null;
  if (!offer) { ui.keep = null; ui.keepSig = ''; return; }
  const sig = offer.ids.join(',');
  if (ui.keepSig !== sig) { ui.keepSig = sig; ui.keep = new Set(offer.ids); }
}

// Take a new public state (own engine or from the host) and make it current.
// app.pub and app.priv are already set by the caller.
function adopt(pub) {
  app.ui.viewerId = computeViewer();
  settleCurtain();
  if (app.mode === 'hotseat' || app.mode === 'bots') {
    app.priv = engine && app.ui.viewerId && !app.ui.curtain ? engine.privateStateFor(app.ui.viewerId) : null;
  }
  app.me.isOwner = !!app.me.id && pub.ownerId === app.me.id;
  const screen = pub.phase === 'lobby' ? 'lobby' : 'game';
  if (screen !== app.screen) {
    app.screen = screen;
    app.ui.selRoute = null;
    app.ui.selWaybill = null;
    app.ui.sheet = app.ui.sheet === 'how' ? 'how' : null;
    app.ui.finalOpen = {};
    app.ui.dockOpen = false;
  }
  if (typeof pub.serverTime === 'number') app.skew = pub.serverTime - Date.now();
  const la = pub.lastAction;
  const seq = la ? la.seq : null;
  if (seq !== lastSeenSeq) {
    const first = lastSeenSeq === undefined;
    lastSeenSeq = seq;
    app.ui.selRoute = null;
    if (app.ui.sheet === 'pay') app.ui.sheet = null;
    if (!first && la && pub.phase !== 'lobby') announceFor(pub, la);
  }
  // Selections that no longer make sense.
  if (app.ui.selWaybill && app.priv) {
    const all = [...app.priv.waybills, ...(app.priv.offer ? app.priv.offer.waybills : [])];
    if (!all.some((w) => w.id === app.ui.selWaybill)) app.ui.selWaybill = null;
  }
  syncKeep();
  if (app.priv) lastHand = app.priv.hand.slice();
  if (app.notice && app.notice === netNotice && !NET_NOTE[app.net]) { app.notice = ''; netNotice = ''; }
}

// --- Timers: bots and the turn clock (the tab that runs the engine only) -----------------

function botIsActor() {
  if (!engine || engine.phase === 'lobby' || engine.phase === 'over') return false;
  return engine.currentActors().some((id) => {
    const p = engine.playerById(id);
    return !!(p && p.isBot);
  });
}

function stopBots() {
  if (botTimer) { clearInterval(botTimer); botTimer = null; }
  app.thinking = false;
}

function stopClock() {
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
}

function botTick() {
  if (!engine) { stopBots(); return; }
  if (botDriver.tick(engine, Date.now())) { hostSync(); return; }
  const thinking = botDriver.isThinking(engine, Date.now());
  if (thinking !== app.thinking) { app.thinking = thinking; draw(); }
}

function clockTick() {
  if (!engine) { stopClock(); return; }
  const r = engine.checkTimeout(Date.now());
  if (r && r.acted) hostSync();
}

function syncTimers() {
  if (botIsActor()) {
    if (!botTimer) botTimer = setInterval(botTick, BOT_TICK_MS);
    app.thinking = botDriver.isThinking(engine, Date.now());
  } else stopBots();
  if (engine && engine.deadline !== null) {
    if (!clockTimer) clockTimer = setInterval(clockTick, CLOCK_TICK_MS);
  } else stopClock();
}

// --- Host side: sync, dispatch --------------------------------------------------------------

function persist() {
  if (engine) saveEngineSnapshot(engine.serialize());
}

// A player or spectator who is gone from the engine (the host removed them) is
// told so, and their channel is closed after the message has had time to go.
function sweepRemoved() {
  if (!host) return;
  for (const [connId, c] of [...conns]) {
    const here = c.role === 'spectator' ? engine.spectatorById(c.id) : engine.playerById(c.id);
    if (here) continue;
    conns.delete(connId);
    host.sendTo(connId, { type: 'refused', reason: 'removed' });
    const h = host;
    setTimeout(() => h.dropConnection(connId), 250);
  }
}

function sendState(connId, c, pub) {
  const frame = { type: 'state', pub };
  if (c.role === 'player') frame.priv = engine.privateStateFor(c.id);
  host.sendTo(connId, frame);
}

function hostSync() {
  if (!engine) return;
  const pub = engine.publicState();
  app.pub = pub;
  if (app.mode === 'p2p') app.priv = engine.privateStateFor(app.me.id);
  adopt(pub);
  persist();
  if (host) {
    sweepRemoved();
    for (const [connId, c] of conns) sendState(connId, c, pub);
  }
  syncTimers();
  draw();
}

// Who is acting. Online, always this tab's own seat. Pass & play has several
// humans at one screen: a game move is made by whoever is up; a rename names
// its player; owner controls belong to the owner.
function actorFor(msg) {
  if (msg.type === 'setName') return (app.mode !== 'p2p' && msg.playerId) || app.me.id;
  if (app.mode === 'hotseat' && PLAYER_INTENTS.includes(msg.type)) return app.ui.viewerId || app.me.id;
  return app.me.id;
}

function dispatchIntent(msg) {
  if (app.mode === 'p2p' && !app.me.isHost) {
    if (!guest || !guest.isOpen()) { softNotice('Not connected to the host right now.'); return; }
    guest.send(msg);
    return;
  }
  if (!engine) return;
  if (app.ui.curtain) return;
  const { handled, result } = applyGameIntent(engine, actorFor(msg), msg);
  if (!handled) return;
  app.notice = result && !result.ok ? (result.error || 'That did not work.') : '';
  hostSync();
}

// --- Leaving ---------------------------------------------------------------------------------

function closeNetwork() {
  clearTimeout(reclaimTimer);
  reclaimTimer = null;
  if (host) { try { host.destroy(); } catch (_) { /* gone */ } host = null; }
  if (guest) { try { guest.destroy(); } catch (_) { /* gone */ } guest = null; }
  conns.clear();
}

function leave(notice) {
  closeNetwork();
  stopBots();
  stopClock();
  engine = null;
  botDriver.reset();
  clearSession();
  resetUi();
  lastSeenSeq = undefined;
  lastHand = null;
  reclaiming = false; reclaimAttempt = 0; rerolled = false;
  welcomed = false; netNotice = '';
  app.screen = 'home';
  app.mode = null;
  app.pub = null;
  app.priv = null;
  app.code = '';
  app.net = '';
  app.copied = '';
  app.nameDrafts = {};
  app.skew = 0;
  app.me.id = null;
  app.me.isHost = false;
  app.me.isOwner = false;
  app.me.role = 'player';
  app.me.specId = null;
  app.notice = typeof notice === 'string' ? notice : '';
  draw();
}

// --- Local modes (this tab runs everything) ------------------------------------------------------

function beginLocal(mode) {
  leave();
  engine = new GameEngine();
  app.mode = mode;
  const first = engine.addPlayer(app.me.name || 'Player 1');
  if (mode === 'hotseat') engine.addPlayer('');
  else engine.addBot(DEFAULT_BOT_LEVEL);
  app.me.id = first.id;
  app.me.isHost = true;
  saveSession({ mode, role: 'host' });
  hostSync();
}

function resumeLocal(session) {
  const snap = loadEngineSnapshot();
  if (!snap) return false;
  const e = new GameEngine();
  e.restore(snap);
  if (e.players.length < 2) return false;
  engine = e;
  if (engine.deadline !== null) engine.rearmClock();
  app.mode = session.mode;
  app.me.id = e.ownerId;
  app.me.isHost = true;
  hostSync();
  return true;
}

// --- Online: host -------------------------------------------------------------------------------

function openRoom(code) {
  app.code = code;
  app.net = 'opening';
  try {
    host = createHost(code, {
      onOpen: () => {
        reclaiming = false;
        app.net = 'waiting';
        saveCode(code);
        saveSession({ mode: 'p2p', role: 'host', code });
        draw();
      },
      onData: onHostData,
      onDisconnect: (connId) => {
        const c = conns.get(connId);
        conns.delete(connId);
        if (c && engine) {
          if (c.role === 'spectator') engine.removeSpectator(c.id);
          else engine.removePlayer(c.id);
          hostSync();
        }
      },
      onBrokerDown: () => { app.net = 'broker'; draw(); },
      onBrokerUp: () => { app.net = 'waiting'; draw(); },
      onBrokerLost: () => { app.net = 'broker'; draw(); },
      onError: onHostError,
    });
  } catch (err) {
    host = null;
    app.net = 'lost';
    app.notice = err && err.message ? err.message : describePeerError(err);
    draw();
  }
}

function dropHostPeer() {
  if (host) { try { host.destroy(); } catch (_) { /* gone */ } host = null; }
  conns.clear();
}

function onHostError(err) {
  if (err && err.type === 'unavailable-id') {
    // After a reload the broker may still hold the old peer id for a moment.
    if (reclaiming && reclaimAttempt < RECLAIM_DELAYS_MS.length) {
      const delay = RECLAIM_DELAYS_MS[reclaimAttempt++];
      app.net = 'opening';
      dropHostPeer();
      clearTimeout(reclaimTimer);
      reclaimTimer = setTimeout(() => openRoom(app.code), delay);
      draw();
      return;
    }
    if (!rerolled) {
      rerolled = true;
      const was = reclaiming;
      reclaiming = false;
      dropHostPeer();
      openRoom(generateRoomCode());
      if (was) app.notice = 'The old code was taken, so this room has a new one. Share it again.';
      draw();
      return;
    }
  }
  if (isFatalPeerError(err)) {
    app.net = 'lost';
    app.notice = describePeerError(err);
  } else if (err && /^(network|server-error|socket-error|socket-closed)$/.test(err.type)) {
    app.net = 'broker';
  } else {
    app.notice = describePeerError(err);
  }
  draw();
}

function onHostData(connId, raw) {
  const msg = validEnvelope(raw);
  if (!msg || !engine) return;
  if (msg.type === 'hello') { handleJoin(connId, msg); return; }
  const c = conns.get(connId);
  if (!c || c.role !== 'player') return;      // spectators watch; their intents are dropped
  try {
    const { handled, result } = applyGameIntent(engine, c.id, msg);
    if (!handled) return;
    if (result && !result.ok) host.sendTo(connId, { type: 'notice', text: result.error || 'That did not work.' });
    else hostSync();
  } catch (err) {
    console.warn('[waybill] dropped an unprocessable message', err);
  }
}

function handleJoin(connId, msg) {
  const cid = validClientId(msg.clientId);
  const name = validNameField(msg.name);
  if (!cid || name === null) return;
  const role = validRole(msg.role) || 'player';
  if (msg.v !== PROTOCOL_VERSION) { host.sendTo(connId, { type: 'refused', reason: 'version' }); return; }
  if (cid === clientId()) { host.sendTo(connId, { type: 'refused', reason: 'own' }); return; }
  const res = role === 'spectator'
    ? engine.addSpectator(name, { clientId: cid })
    : engine.addPlayer(name, { clientId: cid });
  if (!res.ok) { host.sendTo(connId, { type: 'refused', reason: res.reason || 'full' }); return; }
  // The same person on a fresh connection (a reload): the old one is retired
  // first, with its mapping removed so closing it does not mark them away.
  for (const [other, c] of [...conns]) {
    if (c.id === res.id && c.role === role && other !== connId) { conns.delete(other); host.dropConnection(other); }
  }
  conns.set(connId, { id: res.id, role });
  host.sendTo(connId, {
    type: 'welcome', role,
    playerId: role === 'player' ? res.id : null,
    spectatorId: role === 'spectator' ? res.id : null,
  });
  hostSync();
}

function startHosting() {
  leave();
  engine = new GameEngine();
  app.mode = 'p2p';
  const me = engine.addPlayer(app.me.name || 'Player 1', { clientId: clientId() });
  app.me.id = me.id;
  app.me.isHost = true;
  openRoom(generateRoomCode());
  hostSync();
}

function resumeHost(session) {
  const snap = loadEngineSnapshot();
  if (!snap || !session.code) return false;
  const e = new GameEngine();
  e.restore(snap);
  const me = e.players.find((p) => p.clientId === clientId());
  if (!me) return false;
  // Everyone else has to dial back in; until they do they are away.
  for (const p of e.players) if (p.id !== me.id && !p.isBot) p.connected = false;
  e.spectators = [];
  if (e.deadline !== null) e.rearmClock();
  engine = e;
  app.mode = 'p2p';
  app.me.id = me.id;
  app.me.isHost = true;
  reclaiming = true;
  openRoom(session.code);
  botDriver.reset();
  hostSync();
  return true;
}

// --- Online: guest ---------------------------------------------------------------------------------

function setNet(state) {
  app.net = state;
  if (NET_NOTE[state] && app.screen === 'game') { app.notice = NET_NOTE[state]; netNotice = app.notice; }
}

function onGuestData(msg) {
  const m = validEnvelope(msg);
  if (!m) return;
  if (m.type === 'welcome') {
    if (m.role === 'spectator') {
      const sid = validPlayerId(m.spectatorId);
      if (!sid) return;
      app.me.id = null;
      app.me.specId = sid;
      app.me.role = 'spectator';
    } else {
      const id = validPlayerId(m.playerId);
      if (!id) return;
      app.me.id = id;
      app.me.specId = null;
      app.me.role = 'player';
    }
    welcomed = true;
    app.notice = '';
    saveSession({ mode: 'p2p', role: 'guest', code: app.code, asRole: app.me.role });
    saveCode(app.code);
  } else if (m.type === 'state') {
    const pub = validPublicState(m.pub);
    if (!pub || !welcomed) return;
    const priv = app.me.role === 'player' ? validPrivateState(m.priv) : null;
    const present = app.me.role === 'spectator'
      ? (pub.spectators || []).some((s) => s.id === app.me.specId)
      : pub.players.some((p) => p.id === app.me.id);
    if (!present) { leave(REFUSED_TEXT.removed); return; }
    if (app.net === 'retrying' || app.net === 'lost') app.net = 'waiting';
    app.mode = 'p2p';
    app.pub = pub;
    app.priv = priv;
    adopt(pub);
    draw();
  } else if (m.type === 'notice') {
    softNotice(String(m.text || '').slice(0, 200));
  } else if (m.type === 'refused') {
    leave(REFUSED_TEXT[m.reason] || String(m.reason || 'The host turned you away.').slice(0, 200));
  }
}

function joinRoom(raw, role = 'player') {
  const code = normalizeCode(raw || '');
  if (code.length !== CODE_LENGTH) { app.notice = 'Enter the four-letter code.'; draw(); return; }
  if (typeof globalThis.Peer !== 'function') {
    app.notice = 'Online play failed to load. Check your connection and reload the page.';
    draw();
    return;
  }
  const name = app.me.name;
  leave();
  app.me.name = name;
  app.me.role = role === 'spectator' ? 'spectator' : 'player';
  app.mode = 'p2p';
  app.me.isHost = false;
  app.code = code;
  app.net = 'dialling';
  lastPeerError = null;
  app.notice = 'Looking for that game…';
  netNotice = app.notice;
  draw();
  try {
    guest = joinHost(code, {
      onOpen: () => {
        app.net = 'waiting';
        guest.send({ type: 'hello', v: PROTOCOL_VERSION, clientId: clientId(), name: app.me.name || '', role: app.me.role });
      },
      onData: onGuestData,
      onRetry: () => { setNet('retrying'); draw(); },
      onBrokerDown: () => { if (guest && !guest.isOpen()) { app.net = 'broker'; draw(); } },
      onBrokerUp: () => { if (guest && guest.isOpen()) { app.net = 'waiting'; draw(); } },
      onBrokerLost: () => { if (guest && !guest.isOpen()) { app.net = 'broker'; draw(); } },
      onError: (err) => { lastPeerError = err; },
      onClose: () => {
        if (!welcomed || !app.pub) {
          leave(describePeerError(lastPeerError || { type: 'peer-unavailable' }));
        } else {
          setNet('lost');
          app.notice = NET_NOTE.lost;
          netNotice = app.notice;
          draw();
        }
      },
    });
  } catch (err) {
    leave(err && err.message ? err.message : 'Peer-to-peer is not available here.');
  }
}

function resumeGuest(session) {
  if (!session.code) return false;
  joinRoom(session.code, session.asRole === 'spectator' ? 'spectator' : 'player');
  return true;
}

// --- What the screen can ask for ---------------------------------------------------------------------

function flash(key) {
  app.copied = key;
  draw();
  setTimeout(() => { if (app.copied === key) { app.copied = ''; draw(); } }, 1600);
}

function freshSeed() {
  let s = '';
  const a = new Uint32Array(6);
  (globalThis.crypto || window.crypto).getRandomValues(a);
  for (const n of a) s += SEED_CHARS[n % SEED_CHARS.length];
  return s;
}

const I = {
  send: (msg) => dispatchIntent(msg),
  freshSeed,

  goHome: () => leave(),
  startHotseat: () => beginLocal('hotseat'),
  startBots: () => beginLocal('bots'),
  startP2P: () => {
    if (typeof globalThis.Peer !== 'function') {
      app.notice = 'Online play failed to load. Check your connection and reload the page.';
      draw();
      return;
    }
    startHosting();
  },
  joinRoom: (code, role) => joinRoom(code, role),
  setJoinCode: (v) => { app.joinCode = normalizeCode(v || ''); },

  setMyName: (v) => {
    app.me.name = String(v || '').slice(0, 16);
    saveName(app.me.name);
  },
  setPlayerName: (id, text) => { app.nameDrafts[id] = String(text || '').slice(0, 64); },
  commitPlayerName: (id) => {
    const draft = app.nameDrafts[id];
    if (draft === undefined) return;
    delete app.nameDrafts[id];
    if (app.mode === 'p2p' && id === app.me.id) {
      app.me.name = cleanName(draft);
      saveName(app.me.name);
    }
    dispatchIntent({ type: 'setName', name: draft, playerId: id });
    draw();
  },

  copyCode: async () => { if (await copyText(app.code)) flash('code'); },
  copyLink: async () => { if (await copyText(inviteUrl(app.code))) flash('link'); },
  copySeed: async (seed) => { if (await copyText(seed)) flash('seed'); },
  setNewBotLevel: (level) => { app.ui.newBotLevel = level; draw(); },

  setSettings: (patch) => { app.ui.seedDraft = undefined; dispatchIntent({ type: 'setSettings', settings: patch }); },
  setSeedDraft: (v) => { app.ui.seedDraft = String(v || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12); },
  commitSeed: () => {
    const v = app.ui.seedDraft;
    if (v === undefined) return;
    app.ui.seedDraft = undefined;
    dispatchIntent({ type: 'setSettings', settings: v ? { seedMode: 'fixed', seed: v } : { seedMode: 'random', seed: '' } });
  },

  openSheet: (name) => { app.ui.sheet = name; draw(); },
  closeSheet: () => {
    if (app.ui.sheet === 'pay') app.ui.selRoute = null;
    app.ui.sheet = null;
    draw();
  },

  toggleLog: () => { app.ui.logOpen = app.ui.logOpen === false; draw(); },
  toggleDock: () => { app.ui.dockOpen = !app.ui.dockOpen; draw(); },
  toggleClaimable: () => { app.ui.showClaimable = app.ui.showClaimable === false; draw(); },
  toggleFinal: (id) => { app.ui.finalOpen = { ...app.ui.finalOpen, [id]: !app.ui.finalOpen[id] }; draw(); },
  dismissNotice: () => { app.notice = ''; netNotice = ''; draw(); },

  // Pass & play: the next player has taken the device.
  reveal: () => {
    if (!app.ui.curtain) return;
    app.ui.revealedId = app.ui.viewerId;
    app.ui.curtain = false;
    if (engine) app.priv = engine.privateStateFor(app.ui.viewerId);
    syncKeep();
    if (app.priv) lastHand = app.priv.hand.slice();
    const pub = app.pub;
    if (pub && pub.phase === 'setup') announce('Choose your waybills.');
    else announce('Your turn.');
    draw();
  },

  // Board: pick a route, then choose how to pay.
  routeClick: (rid) => {
    if (!app.pub || app.ui.curtain || app.ui.sheet) return;
    const st = routeClaimState(app, rid);
    if (!st.ok) { softNotice(st.reason); return; }
    app.ui.selRoute = rid;
    app.ui.sheet = 'pay';
    draw();
  },
  choosePayment: (payment) => {
    const rid = app.ui.selRoute;
    app.ui.selRoute = null;
    app.ui.sheet = null;
    if (!rid) { draw(); return; }
    dispatchIntent({ type: 'claim', routeId: rid, payment });
    draw();
  },

  drawDeck: () => { const g = gate(); if (g) softNotice(g); else dispatchIntent({ type: 'drawDeck' }); },
  drawMarket: (slot) => { const g = gate(); if (g) softNotice(g); else dispatchIntent({ type: 'drawMarket', slot }); },
  drawWaybills: () => { const g = gate(); if (g) softNotice(g); else dispatchIntent({ type: 'drawWaybills' }); },

  selectWaybill: (id) => { app.ui.selWaybill = app.ui.selWaybill === id ? null : id; draw(); },
  toggleKeep: (id) => {
    if (!app.ui.keep) return;
    const next = new Set(app.ui.keep);
    if (next.has(id)) next.delete(id); else next.add(id);
    app.ui.keep = next;
    draw();
  },
  confirmKeep: () => {
    const offer = app.priv && app.priv.offer;
    if (!offer || !app.ui.keep) return;
    const ids = offer.ids.filter((id) => app.ui.keep.has(id));
    app.ui.selWaybill = null;
    dispatchIntent({ type: 'keepWaybills', ids });
  },
};

function gate() {
  if (!app.pub || app.ui.curtain) return 'Take the device first.';
  return turnGate(app);
}

// "+ Player" in a local lobby: a plain engine call, not a game intent.
I.addLocalHuman = () => {
  if (!engine || app.mode === 'p2p') return;
  const res = engine.addPlayer('');
  app.notice = res.ok ? '' : res.error || '';
  hostSync();
};

// --- Keyboard ----------------------------------------------------------------------------------------
// D deck, 1-7 market slot, W draw waybills, Esc cancels. Typing in a field is
// never intercepted.

function trapTab(e) {
  const sheet = document.getElementById('sheet');
  if (!sheet) return;
  const items = [...sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((n) => !n.disabled && n.offsetParent !== null);
  if (!items.length) { e.preventDefault(); sheet.focus(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === sheet)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  else if (!sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
}

function onKey(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  const tag = t && t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;

  if (app.ui.sheet) {
    if (e.key === 'Escape') { e.preventDefault(); I.closeSheet(); }
    else if (e.key === 'Tab') trapTab(e);
    return;
  }
  if (app.screen !== 'game' || !app.pub || app.ui.curtain) return;
  if (e.key === 'Escape') {
    if (app.ui.selWaybill || app.ui.selRoute) { e.preventDefault(); app.ui.selWaybill = null; app.ui.selRoute = null; draw(); }
    return;
  }
  const k = e.key;
  if (k === 'd' || k === 'D') { e.preventDefault(); I.drawDeck(); }
  else if (k === 'w' || k === 'W') { e.preventDefault(); I.drawWaybills(); }
  else if (/^[1-7]$/.test(k)) {
    const slot = Number(k) - 1;
    if (slot < app.pub.market.length) { e.preventDefault(); I.drawMarket(slot); }
  }
}

// --- Boot ---------------------------------------------------------------------------------------------------

function boot() {
  const room = readRoomParam();
  app.joinCode = room || loadCode();
  if (room) {
    try { history.replaceState(null, '', location.pathname); } catch (_) { /* ignore */ }
  }
  document.addEventListener('keydown', onKey);
  window.addEventListener('pagehide', persist);

  let resumed = false;
  const session = loadSession();
  if (session && !room) {
    try {
      if (session.mode === 'hotseat' || session.mode === 'bots') resumed = resumeLocal(session);
      else if (session.mode === 'p2p' && session.role === 'host') resumed = resumeHost(session);
      else if (session.mode === 'p2p' && session.role === 'guest') resumed = resumeGuest(session);
    } catch (err) {
      console.warn('[waybill] could not resume', err);
      resumed = false;
    }
    if (!resumed) { clearSession(); engine = null; }
  } else if (session && room) {
    clearSession();
  }
  if (!resumed) draw();

  if (serverConfigured()) console.info('[waybill] a server is configured but this build has no server transport');

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* offline mode is optional */ });
    });
  }
}

boot();
