// ============================================================================
// ui.js — Rendering. Builds fresh DOM from `app` on every draw and PATCHES it
// into #app (util.patch), so focused inputs and scroll positions survive. The
// SVG board lives in a data-keep host and is mounted once per map (syncBoard).
// Nothing here mutates the engine: every click is handed to the controller
// (main.js) through `I`, the intents object.
//
// `app` is the controller's state; the pieces this file reads:
//   app.screen  'home' | 'lobby' | 'game'       app.mode  'hotseat'|'bots'|'p2p'
//   app.pub     public state (null on home)     app.priv  the viewer's private view
//   app.me      { id, name, isHost, isOwner, role }
//   app.net / app.code / app.notice / app.thinking / app.copied / app.joinCode
//   app.ui      local-only view state (viewerId, curtain, selRoute, selWaybill,
//               keep, sheet, dockOpen, ...). Never sent anywhere.
//
// Colour is never the only cue: every consignment has a pattern, a glyph and a
// name, every route an aria-label, every selection a text label.
// ============================================================================

import { el, patch } from './util.js';
import {
  handRow, marketSlot, deckStack, waybillCard, payOption, consignChip, seatMark, svgEl,
} from './cards.js';
import { createBoard } from './board.js';
import { howToPlay } from './howto.js';
import { MAPS, getMap } from './maps/index.js';
import { dijkstra } from './graph.js';
import {
  ANY, BOT_LEVELS, DEFAULT_BOT_LEVEL, MIN_PLAYERS, MAX_PLAYERS, WAGONS_MIN, WAGONS_MAX,
  TURN_TIMERS, CHAIN_BONUSES, legalPayments, routePoints, colourName,
} from './rules.js';

const NET_TEXT = Object.freeze({
  opening: 'Opening the room…',
  waiting: 'Waiting for players to join…',
  dialling: 'Looking for that game…',
  retrying: 'Connection dropped. Trying again…',
  broker: 'Matchmaking is unreachable. A game already under way is unaffected.',
  lost: 'Connection lost. Go back home and try the code again.',
});

const MODE_NAME = { hotseat: 'Pass & play', bots: 'Against bots', p2p: 'Online' };

// --- Small helpers -------------------------------------------------------------

export function levelName(id) {
  return (BOT_LEVELS.find((l) => l.id === id) || BOT_LEVELS[1]).name;
}

const playerOf = (pub, id) => pub.players.find((p) => p.id === id) || null;
const seatOf = (pub, id) => pub.players.findIndex((p) => p.id === id);
const playing = (pub) => pub.phase === 'play' || pub.phase === 'lastRound';
const stationName = (map, id) => { const s = map && map.stations.find((x) => x.id === id); return s ? s.name : String(id); };
const routeTitle = (map, r) => `${stationName(map, r.from)} to ${stationName(map, r.to)}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const scoreText = (p) => (p.score === null || p.score === undefined ? '—' : String(p.score));

function seatTag(seat) {
  return el('span', { class: 'seatmark', 'data-seat': seat, 'aria-hidden': 'true' }, seatMark(seat));
}

function netLine(app) {
  if (app.mode !== 'p2p') return null;
  const text = NET_TEXT[app.net];
  if (!text) return null;
  return el('p', { class: `net-line is-${app.net}`, role: 'status' }, text);
}

function seg(options, value, onPick, { ro = false, label = '' } = {}) {
  return el('div', { class: 'seg', role: 'group', 'aria-label': label || null, 'data-ro': ro },
    options.map(([v, text]) => el('button', {
      type: 'button', 'aria-pressed': String(v === value), disabled: ro && v !== value ? true : null,
      onClick: () => { if (!ro && v !== value) onPick(v); },
    }, text)));
}

function toggle(on, text, onPick, { ro = false } = {}) {
  return el('button', {
    type: 'button', class: 'toggle', 'aria-pressed': String(!!on), disabled: ro ? true : null,
    onClick: () => { if (!ro) onPick(!on); },
  }, el('span', { class: 'knob', 'aria-hidden': 'true' }), el('span', {}, text));
}

function stepper(value, lo, hi, onSet, { ro = false, label = '', suffix = '' } = {}) {
  return el('div', { class: 'row', role: 'group', 'aria-label': label || null },
    el('button', {
      type: 'button', class: 'iconbtn', 'aria-label': `Less ${label}`.trim(), disabled: ro || value <= lo ? true : null,
      onClick: () => onSet(Math.max(lo, value - 1)),
    }, '−'),
    el('span', { class: 'val', role: 'status' }, `${value}${suffix}`),
    el('button', {
      type: 'button', class: 'iconbtn', 'aria-label': `More ${label}`.trim(), disabled: ro || value >= hi ? true : null,
      onClick: () => onSet(Math.min(hi, value + 1)),
    }, '+'));
}

function noticeBar(app, I) {
  if (!app.notice) return null;
  return el('div', { class: 'notice', role: 'alert' },
    el('span', {}, app.notice),
    el('button', { type: 'button', 'aria-label': 'Dismiss', onClick: I.dismissNotice }, '×'));
}

// --- Mini map previews (lobby) -----------------------------------------------------

const miniCache = new Map();
function miniMap(map) {
  if (!miniCache.has(map.id)) {
    const [x, y, w, h] = map.viewBox;
    const st = new Map(map.stations.map((s) => [s.id, s]));
    const svg = svgEl('svg', { class: 'minimap', viewBox: `${x} ${y} ${w} ${h}`, 'aria-hidden': 'true', focusable: 'false' });
    for (const r of map.routes) {
      const a = st.get(r.from), b = st.get(r.to);
      if (!a || !b) continue;
      const pts = [[a.x, a.y], ...(r.via || []), [b.x, b.y]].map((p) => p.join(',')).join(' ');
      svg.appendChild(svgEl('polyline', { points: pts, fill: 'none', stroke: 'currentColor', 'stroke-width': 5, 'stroke-linecap': 'round', opacity: 0.55 }));
    }
    for (const s of map.stations) svg.appendChild(svgEl('circle', { cx: s.x, cy: s.y, r: 11, fill: 'currentColor' }));
    miniCache.set(map.id, svg);
  }
  return miniCache.get(map.id).cloneNode(true);
}

// --- Home --------------------------------------------------------------------------

function heroRule() {
  return el('div', { class: 'rule', 'aria-hidden': 'true' },
    [0, 1, 2, 3, 4, 5, 6, 7].map((k) => consignChip(k, { label: false })));
}

function homeScreen(app, I) {
  return el('main', { class: 'shell', 'data-k': 'home' },
    el('header', { class: 'hero' },
      el('span', { class: 'eyebrow' }, 'Link · Claim · Deliver'),
      el('h1', { class: 'display title' }, 'Waybill'),
      el('p', { class: 'lede' },
        'Collect consignments, claim routes between stations and complete your waybills before anyone else cuts the line. Two to five players.'),
      heroRule()),
    noticeBar(app, I),
    el('div', { class: 'panel' },
      el('label', { class: 'panel-title', for: 'my-name' }, 'Your name'),
      el('input', {
        id: 'my-name', class: 'field name', type: 'text', maxlength: 16, autocomplete: 'nickname',
        placeholder: 'Player', value: app.me.name || '',
        onInput: (e) => I.setMyName(e.target.value),
      })),
    el('section', { class: 'modes' },
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Pass & play'),
        el('p', {}, 'Two to five people sharing this screen. A curtain hides each hand between turns.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startHotseat }, 'Pass & play')),
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Against bots'),
        el('p', {}, 'You and up to four bots, at Easy, Medium or Hard.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startBots }, 'Play bots')),
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Online'),
        el('p', {}, 'Host a game and share the four-letter code, or join a friend’s. No accounts, no server.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startP2P }, 'Host a game'),
        el('hr', { class: 'hair' }),
        el('label', { class: 'eyebrow', for: 'join-code' }, 'Join with a code'),
        el('input', {
          id: 'join-code', class: 'field code', type: 'text', maxlength: 4, autocomplete: 'off',
          autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD', value: app.joinCode || '',
          'aria-label': 'Room code',
          onInput: (e) => I.setJoinCode(e.target.value),
          onKeydown: (e) => { if (e.key === 'Enter') I.joinRoom(app.joinCode, 'player'); },
        }),
        el('div', { class: 'row' },
          el('button', { id: 'join-game', type: 'button', class: 'btn', onClick: () => I.joinRoom(app.joinCode, 'player') }, 'Join'),
          el('button', { id: 'watch-game', type: 'button', class: 'btn ghost', onClick: () => I.joinRoom(app.joinCode, 'spectator') }, 'Watch')))),
    el('button', { type: 'button', class: 'linkbtn', onClick: () => I.openSheet('how') }, 'How to play'));
}

// --- Lobby -------------------------------------------------------------------------

function seatRow(app, I, p, i) {
  const pub = app.pub;
  const canEditName = app.mode === 'p2p' ? p.id === app.me.id : !p.isBot;
  const lobbyOwner = app.me.isOwner;
  const draft = app.nameDrafts[p.id];
  const nameNode = canEditName
    ? el('input', {
      id: `name-${p.id}`, class: 'field name nm', type: 'text', maxlength: 16,
      'aria-label': `Name for seat ${i + 1}`, value: draft !== undefined ? draft : p.name,
      onInput: (e) => I.setPlayerName(p.id, e.target.value),
      onChange: () => I.commitPlayerName(p.id),
      onBlur: () => I.commitPlayerName(p.id),
      onKeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
    })
    : el('span', { class: 'nm' }, p.name);
  const ctl = [];
  if (p.isBot) {
    ctl.push(seg(BOT_LEVELS.map((l) => [l.id, l.name]), p.botLevel || DEFAULT_BOT_LEVEL,
      (level) => I.send({ type: 'setBotLevel', playerId: p.id, level }),
      { ro: !lobbyOwner, label: `Level for ${p.name}` }));
  }
  if (lobbyOwner) {
    ctl.push(
      el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Move ${p.name} up`, disabled: i === 0 ? true : null,
        onClick: () => I.send({ type: 'moveSeat', playerId: p.id, dir: -1 }),
      }, '▲'),
      el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Move ${p.name} down`,
        disabled: i === pub.players.length - 1 ? true : null,
        onClick: () => I.send({ type: 'moveSeat', playerId: p.id, dir: 1 }),
      }, '▼'));
    if (p.id !== pub.ownerId) {
      ctl.push(el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Remove ${p.name}`,
        onClick: () => I.send({ type: 'removePlayer', playerId: p.id }),
      }, '✕'));
    }
  }
  return el('div', { class: 'seat', 'data-k': `seat-${p.id}` },
    el('span', { class: 'no' }, String(i + 1)),
    seatTag(i),
    nameNode,
    p.isBot ? el('span', { class: 'tag' }, 'bot') : null,
    p.id === pub.ownerId && app.mode === 'p2p' ? el('span', { class: 'tag' }, 'host') : null,
    p.id === app.me.id && app.mode === 'p2p' ? el('span', { class: 'tag' }, 'you') : null,
    p.connected === false && !p.isBot ? el('span', { class: 'tag away' }, 'away') : null,
    el('div', { class: 'ctl' }, ctl));
}

function mapPicker(app, I, ro) {
  const s = app.pub.settings;
  const n = app.pub.players.length;
  return el('div', { class: 'mapgrid', role: 'group', 'aria-label': 'Map' },
    Object.values(MAPS).map((m) => {
      const on = m.id === s.map;
      const fits = n >= m.players.min && n <= m.players.max;
      return el('button', {
        type: 'button', class: `mapcard${on ? ' on' : ''}`, 'aria-pressed': String(on), disabled: ro && !on ? true : null,
        'data-map': m.id,
        onClick: () => { if (!ro && !on) I.setSettings({ map: m.id }); },
      },
      miniMap(m),
      el('span', { class: 'mc-name' }, m.name),
      el('span', { class: 'mc-info' },
        `${m.stations.length} stations · ${m.routes.length} routes`, el('br'),
        `${m.players.min}–${m.players.max} players · ${m.wagons} wagons`),
      !fits ? el('span', { class: 'tag away' }, `needs ${m.players.min}–${m.players.max}`) : null);
    }));
}

function settingsPanel(app, I) {
  const pub = app.pub;
  const s = pub.settings;
  const ro = !app.me.isOwner;
  const map = getMap(s.map);
  const set = (patchObj) => I.setSettings(patchObj);
  const row = (name, control, desc) => el('div', { class: 'setting' },
    el('span', { class: 'name' }, name), control, desc ? el('span', { class: 'desc' }, desc) : null);
  const onOff = [[true, 'On'], [false, 'Off']];

  const seedDraft = app.ui.seedDraft !== undefined ? app.ui.seedDraft : s.seed;
  return el('section', { class: 'panel settings', 'aria-label': 'Game settings', 'data-ro': ro ? true : null },
    el('h2', { class: 'panel-title' }, 'Settings'),
    row('Map', mapPicker(app, I, ro), map ? `${map.name}: ${map.kind === 'geo' ? 'a stylised geography' : 'a geometric board'}. Best with ${map.players.best.join(' or ')} players.` : ''),
    row('Wagons each',
      el('div', { class: 'row' },
        stepper(s.wagons, WAGONS_MIN, WAGONS_MAX, (v) => set({ wagons: v }), { ro, label: 'wagons' }),
        map && s.wagons !== map.wagons
          ? el('button', { type: 'button', class: 'btn sm ghost', disabled: ro ? true : null, onClick: () => set({ wagons: map.wagons }) }, `Map default (${map.wagons})`) : null),
      'Wagons are spent when claiming a route. Fewer wagons make a shorter game.'),
    row('Double routes', seg(onOff.map(([v, t]) => [v, t]), s.doubleRoutes, (v) => set({ doubleRoutes: v }), { ro, label: 'Double routes' }),
      s.doubleRoutes ? 'Parallel routes exist; a player may hold only one of a pair.' : 'Only the first route of each parallel pair is used.'),
    s.doubleRoutes ? row('Doubles close at', seg([[2, '2'], [3, '3'], [4, '4']], s.doubleRoutesMinPlayers, (v) => set({ doubleRoutesMinPlayers: v }), { ro, label: 'Doubles close at players or fewer' }),
      `With ${s.doubleRoutesMinPlayers} players or fewer, claiming one route closes its twin.`) : null,
    row('Waybills dealt', seg([[2, '2'], [3, '3'], [4, '4'], [5, '5']], s.waybillsDealt, (v) => set({ waybillsDealt: v }), { ro, label: 'Waybills dealt' }),
      'How many waybills each player is offered at the start.'),
    row('Keep at least', seg(Array.from({ length: s.waybillsDealt }, (_, i) => [i + 1, String(i + 1)]), s.waybillsKeepMin, (v) => set({ waybillsKeepMin: v }), { ro, label: 'Waybills to keep at least' }),
      'Fewest waybills a player must keep at the start.'),
    row('Longest chain bonus', seg(CHAIN_BONUSES.map((v) => [v, v ? `+${v}` : 'Off']), s.longestChainBonus, (v) => set({ longestChainBonus: v }), { ro, label: 'Longest chain bonus' }),
      'Awarded to the longest unbroken trail of routes at the end (shared on a tie).'),
    row('Market size', seg([3, 4, 5, 6, 7].map((v) => [v, String(v)]), s.marketSize, (v) => set({ marketSize: v }), { ro, label: 'Market size' }),
      'Face-up consignments available to draw.'),
    row('Reshuffle on three Any', seg(onOff, s.anyLimitReshuffle, (v) => set({ anyLimitReshuffle: v }), { ro, label: 'Reshuffle on three Any' }),
      'Clear and redeal the market when three or more Any are face up.'),
    row('Last round at', seg([0, 1, 2, 3, 4, 5].map((v) => [v, String(v)]), s.endThreshold, (v) => set({ endThreshold: v }), { ro, label: 'Last round at wagons' }),
      `When a player ends a turn with ${plural(s.endThreshold, 'wagon')} or fewer, everyone gets one last turn.`),
    row('Turn timer', seg(TURN_TIMERS.map((v) => [v, v ? `${v}s` : 'Off']), s.turnTimer, (v) => set({ turnTimer: v }), { ro, label: 'Turn timer' }),
      s.turnTimer ? 'When time runs out the game plays a safe move for you.' : 'No time limit.'),
    row('Hide scores', seg(onOff, s.hideScores, (v) => set({ hideScores: v }), { ro, label: 'Hide scores' }),
      'Hides running scores until the end. Only changes what is drawn: route points can still be worked out.'),
    row('Seed',
      el('div', { class: 'stack tight' },
        seg([['random', 'Random'], ['fixed', 'Fixed']], s.seedMode, (v) => {
          if (v === 'random') set({ seedMode: 'random' });
          else set({ seedMode: 'fixed', seed: s.seed || I.freshSeed() });
        }, { ro, label: 'Seed mode' }),
        s.seedMode === 'fixed' ? el('input', {
          id: 'seed-input', class: 'field name', type: 'text', maxlength: 12, autocomplete: 'off', spellcheck: 'false',
          'aria-label': 'Seed', value: seedDraft, disabled: ro ? true : null,
          onInput: (e) => I.setSeedDraft(e.target.value),
          onChange: () => I.commitSeed(),
          onBlur: () => I.commitSeed(),
          onKeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
        }) : null),
      'A fixed seed deals the same cards in the same order, so a game can be replayed.'),
    row('Spectators', seg(onOff, s.allowSpectators, (v) => set({ allowSpectators: v }), { ro, label: 'Allow spectators' }),
      app.mode === 'p2p' ? 'Let people watch an online game with the public view only: no hands.' : 'Used by online games only.'),
    s.allowSpectators ? row('Spectator seats', stepper(Math.max(1, s.maxSpectators), 1, 8, (v) => set({ maxSpectators: v }), { ro, label: 'spectator seats' }), null) : null,
    row('Previews', seg(onOff, s.previews, (v) => set({ previews: v }), { ro, label: 'Previews' }),
      'Select a waybill to see the shortest open path between its stations.'),
    row('Route lengths', seg(onOff, s.showRouteLengths, (v) => set({ showRouteLengths: v }), { ro, label: 'Show route lengths' }),
      'Draw the number of cars on every route.'));
}

function lobbyScreen(app, I) {
  const pub = app.pub;
  const owner = app.me.isOwner;
  const n = pub.players.length;
  const map = getMap(pub.settings.map);
  const away = pub.players.find((p) => !p.isBot && p.connected === false);
  let why = '';
  if (!owner) why = 'Waiting for the host to start.';
  else if (n < MIN_PLAYERS) why = 'Add at least one more player.';
  else if (map && (n < map.players.min || n > map.players.max)) why = `${map.name} seats ${map.players.min} to ${map.players.max} players.`;
  else if (away) why = `Waiting for ${away.name} to reconnect.`;

  const room = app.mode === 'p2p' && app.code
    ? el('section', { class: 'panel' },
      el('h2', { class: 'panel-title' }, 'Room'),
      el('div', { class: 'row between' },
        el('span', { class: 'code-chip' }, el('span', { class: 'eyebrow' }, 'Code'),
          el('b', { 'aria-label': `Room code ${[...app.code].join(' ')}` }, app.code)),
        el('div', { class: 'row' },
          app.me.isHost ? el('button', { type: 'button', class: 'btn sm', onClick: I.copyCode }, app.copied === 'code' ? 'Copied' : 'Copy code') : null,
          app.me.isHost ? el('button', { type: 'button', class: 'btn sm', onClick: I.copyLink }, app.copied === 'link' ? 'Copied' : 'Copy link') : null)),
      netLine(app))
    : null;

  const specs = pub.spectators || [];
  const seatsPanel = el('section', { class: 'panel' },
    el('h2', { class: 'panel-title' }, `Seats (${n} of ${MAX_PLAYERS})`),
    el('div', {}, pub.players.map((p, i) => seatRow(app, I, p, i))),
    owner ? el('div', { class: 'row' },
      app.mode !== 'p2p' ? el('button', {
        type: 'button', class: 'btn sm', disabled: n >= MAX_PLAYERS ? true : null, onClick: I.addLocalHuman,
      }, '+ Player') : null,
      el('button', {
        type: 'button', class: 'btn sm', disabled: n >= MAX_PLAYERS ? true : null,
        onClick: () => I.send({ type: 'addBot', level: app.ui.newBotLevel }),
      }, '+ Bot'),
      seg(BOT_LEVELS.map((l) => [l.id, l.name]), app.ui.newBotLevel, (v) => I.setNewBotLevel(v), { label: 'Level for a new bot' }),
      el('button', {
        type: 'button', class: 'btn sm ghost', disabled: n < 2 ? true : null,
        onClick: () => I.send({ type: 'shuffleSeats' }),
      }, 'Shuffle')) : null,
    el('p', { class: 'lede small' }, 'Seat order is turn order; the first seat leads. Shuffle to randomise it.'),
    specs.length ? el('div', { class: 'stack tight' },
      el('span', { class: 'eyebrow' }, `Watching (${specs.length})`),
      specs.map((sp) => el('div', { class: 'seat', 'data-k': `spec-${sp.id}` },
        el('span', { class: 'nm' }, sp.name),
        el('span', { class: 'tag' }, 'spectator'),
        owner ? el('div', { class: 'ctl' }, el('button', {
          type: 'button', class: 'iconbtn', 'aria-label': `Remove ${sp.name}`,
          onClick: () => I.send({ type: 'kickSpectator', spectatorId: sp.id }),
        }, '✕')) : null))) : null);

  return el('main', { class: 'shell', 'data-k': 'lobby' },
    el('header', { class: 'row between' },
      el('div', { class: 'stack' },
        el('span', { class: 'eyebrow' }, MODE_NAME[app.mode] || 'Lobby'),
        el('h1', { class: 'display h2' }, 'Game setup')),
      el('button', { type: 'button', class: 'btn sm ghost', onClick: I.goHome }, 'Leave')),
    noticeBar(app, I),
    room,
    seatsPanel,
    settingsPanel(app, I),
    el('button', { type: 'button', class: 'linkbtn', onClick: () => I.openSheet('how') }, 'How to play'),
    el('div', { class: 'startbar' },
      why ? el('p', { class: 'why', role: 'status' }, why) : null,
      el('button', {
        type: 'button', class: 'btn primary big', disabled: why ? true : null,
        onClick: () => I.send({ type: 'startGame' }),
      }, 'Start game')));
}

// --- Game context ------------------------------------------------------------------
// One place that turns (pub, priv, ui) into "what may this viewer do right now".

export function viewCtx(app) {
  const pub = app.pub;
  const ui = app.ui;
  const map = getMap(pub.settings.map);
  const vid = ui.viewerId || null;
  const viewer = vid ? playerOf(pub, vid) : null;
  const curtain = !!ui.curtain;
  const priv = !curtain && viewer && app.priv && app.priv.playerId === viewer.id ? app.priv : null;
  const actors = pub.currentActors || [];
  const isPlaying = playing(pub);
  const over = pub.phase === 'over';
  const isActor = !!viewer && !viewer.isBot && actors.includes(viewer.id);
  const hasOffer = !!(priv && priv.offer);
  const myTurn = isPlaying && isActor && !!priv;
  const drawn = pub.turn ? pub.turn.drawn : 0;
  const deckOk = pub.deckCount + pub.discardCount > 0;
  const free = myTurn && !hasOffer;
  return {
    pub, map, viewer, priv, curtain, isPlaying, over, isActor, hasOffer, myTurn, drawn, free,
    setup: pub.phase === 'setup',
    canSlot: (i) => free && pub.market[i] !== null && (pub.market[i] !== ANY || drawn === 0),
    canDeck: free && deckOk,
    canWaybills: free && drawn === 0 && pub.waybillDeckCount > 0,
    canClaim: free && drawn === 0,
  };
}

function claimStateWith(c, r) {
  const pub = c.pub;
  const owner = pub.claims[r.id];
  if (owner) { const p = playerOf(pub, owner); return { ok: false, reason: `${p ? p.name : 'Someone'} already claimed that route.` }; }
  if (pub.dropped.includes(r.id)) return { ok: false, reason: 'That route is not used when double routes are off.' };
  if (pub.closed.includes(r.id)) return { ok: false, reason: 'That route is closed: its twin has been claimed.' };
  if (!c.viewer) return { ok: false, reason: 'You are watching this game.' };
  if (c.over) return { ok: false, reason: 'The game is over.' };
  if (c.setup || c.hasOffer) return { ok: false, reason: 'Choose your waybills first.' };
  if (!c.myTurn) return { ok: false, reason: 'It is not your turn.' };
  if (c.drawn > 0) return { ok: false, reason: 'Finish drawing your cards first.' };
  if (c.viewer.wagons < r.length) return { ok: false, reason: `You have ${plural(c.viewer.wagons, 'wagon')} left; this route needs ${r.length}.` };
  if (r.pair && c.map.routes.some((x) => x.pair === r.pair && x.id !== r.id && pub.claims[x.id] === c.viewer.id)) {
    return { ok: false, reason: 'You already hold the other route of this double.' };
  }
  const payments = legalPayments(c.priv.hand, r);
  if (!payments.length) {
    const need = r.colour === null || r.colour === undefined ? 'cards of one colour' : colourName(r.colour);
    return { ok: false, reason: `You need ${r.length} ${need} (Any cards help).` };
  }
  return { ok: true, payments, route: r };
}

/** Can the viewer claim route `rid` now? { ok, reason } or { ok, payments, route }. */
export function routeClaimState(app, rid) {
  const c = viewCtx(app);
  const r = c.map.routes.find((x) => x.id === rid);
  if (!r) return { ok: false, reason: 'That route is not on this map.' };
  return claimStateWith(c, r);
}

/** Why the viewer may not take a draw/waybill action right now, or null. */
export function turnGate(app) {
  const c = viewCtx(app);
  if (!c.viewer) return 'You are watching this game.';
  if (c.over) return 'The game is over.';
  if (c.hasOffer || c.setup) return 'Choose your waybills first.';
  if (!c.myTurn) return 'It is not your turn.';
  return null;
}

export function remainingSeconds(app) {
  const pub = app.pub;
  if (!pub || pub.deadline === null || pub.deadline === undefined) return null;
  return Math.max(0, Math.ceil((pub.deadline - (Date.now() + (app.skew || 0))) / 1000));
}

const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** Move every countdown on screen without a full redraw. */
export function paintCountdown(app) {
  const s = remainingSeconds(app);
  if (s === null) return null;
  for (const n of document.querySelectorAll('[data-countdown]')) {
    const text = `⏱ ${clock(s)}`;
    if (n.textContent !== text) n.textContent = text;
    n.classList.toggle('low', s <= 10);
  }
  return s;
}

function selectedWaybill(c, id) {
  if (!c.priv || !id) return null;
  const list = [...c.priv.waybills, ...(c.priv.offer ? c.priv.offer.waybills : [])];
  return list.find((w) => w.id === id) || null;
}

// Shortest path over routes still open to the viewer (their own cost nothing).
function pathInfo(c, wb) {
  const pub = c.pub;
  const vid = c.viewer.id;
  const dead = new Set([...pub.closed, ...pub.dropped]);
  const res = dijkstra(c.map.routes, wb.from, wb.to, {
    filter: (r) => !dead.has(r.id) && (!(r.id in pub.claims) || pub.claims[r.id] === vid),
    cost: (r) => (pub.claims[r.id] === vid ? 0 : r.length),
  });
  if (!res) return null;
  const ids = res.path.filter((id) => pub.claims[id] !== vid);
  return { ids, cars: res.cost };
}

// --- Players ----------------------------------------------------------------------

function playersEl(app, c, cls) {
  const pub = app.pub;
  const actors = pub.currentActors || [];
  const total = pub.settings.wagons || 1;
  return el('div', { class: `opps ${cls}`, role: 'list', 'aria-label': 'Players' },
    pub.players.map((p, seat) => {
      const active = actors.includes(p.id) && (playing(pub) || p.pending);
      const me = c.viewer && c.viewer.id === p.id;
      const summary = `${p.name}${p.isBot ? ', bot' : ''}${me ? ', you' : ''}: score ${scoreText(p)}, ${plural(p.wagons, 'wagon')} left, ${plural(p.handCount, 'card')}, ${plural(p.waybillCount, 'waybill')}${active && playing(pub) ? ', on the move' : ''}`;
      return el('div', {
        class: `opp${active && playing(pub) ? ' active' : ''}${me ? ' me' : ''}`, 'data-seat': seat, 'data-k': `opp-${p.id}`,
        role: 'listitem', 'aria-label': summary,
      },
      el('div', { class: 'opp-head' },
        seatTag(seat),
        el('span', { class: 'opp-name' }, p.name),
        p.isBot ? el('span', { class: 'tag' }, p.standIn ? 'stand-in' : levelName(p.botLevel)) : null,
        p.connected === false && !p.isBot ? el('span', { class: 'tag away' }, 'away') : null,
        pub.phase === 'setup' && p.pending ? el('span', { class: 'tag' }, 'choosing') : null,
        el('span', { class: 'score sm', 'data-k': `sc-${p.id}-${p.score}` }, scoreText(p))),
      el('div', { class: 'wagon-bar', 'aria-hidden': 'true', style: `--p:${Math.max(0, Math.min(1, p.wagons / total)).toFixed(3)}` }),
      el('div', { class: 'opp-stats', 'aria-hidden': 'true' },
        el('span', {}, el('b', {}, p.wagons), ' wagons'),
        el('span', {}, el('b', {}, p.handCount), ' cards'),
        el('span', {}, el('b', {}, p.waybillCount), ' waybills'),
        el('span', {}, el('b', {}, p.routeCount), ' routes')));
    }));
}

// --- Market, hand, waybills --------------------------------------------------------------

function marketEl(app, I, c, cls) {
  const pub = app.pub;
  const la = pub.lastAction;
  const row = el('div', { class: 'market-row' },
    pub.market.map((k, i) => {
      const fresh = la && la.type === 'drawMarket' && la.slot === i;
      const node = marketSlot(k, {
        index: i, disabled: !c.canSlot(i), ok: c.canSlot(i), drawn: !!fresh,
        onClick: () => I.drawMarket(i),
      });
      if (fresh) node.setAttribute('data-k', `m${pub.seq}`);
      return node;
    }),
    deckStack(pub.deckCount, { disabled: !c.canDeck, onClick: I.drawDeck }));
  let note = '';
  if (c.myTurn && !c.hasOffer) note = c.drawn === 1 ? 'Take one more card. A face-up Any cannot be your second.' : 'Draw two cards, claim a route, or draw waybills.';
  return el('section', { class: `market ${cls || ''}`.trim(), 'aria-label': 'Market' },
    el('div', { class: 'row between' },
      el('span', { class: 'eyebrow' }, 'Market'),
      el('span', { class: 'eyebrow' }, `Deck ${pub.deckCount} · Waybills ${pub.waybillDeckCount}`)),
    row,
    el('div', { class: 'row' },
      el('button', {
        type: 'button', class: 'btn sm', disabled: c.canWaybills ? null : true, 'aria-keyshortcuts': 'W',
        onClick: I.drawWaybills,
      }, 'Draw waybills'),
      note ? el('p', { class: 'market-note' }, note) : null));
}

function handEl(app, c) {
  if (!c.viewer && app.me.role === 'spectator') {
    return el('section', { class: 'hand', 'aria-label': 'Spectating' },
      el('span', { class: 'eyebrow' }, 'Watching'), el('p', { class: 'hand-empty' }, 'Spectators see only the public table.'));
  }
  if (!c.priv) {
    if (c.over) return null;
    return el('section', { class: 'hand', 'aria-label': 'Hand hidden' },
      el('span', { class: 'eyebrow' }, 'Hand'),
      el('p', { class: 'hand-empty' }, app.mode === 'hotseat' ? 'Hands stay hidden until a player takes the device.' : 'Waiting for your hand…'));
  }
  const n = c.priv.hand.reduce((a, b) => a + b, 0);
  return el('section', { class: 'hand', 'aria-label': 'Your hand' },
    el('div', { class: 'row between' },
      el('span', { class: 'eyebrow' }, app.mode === 'hotseat' ? `${c.viewer.name}’s hand` : 'Your hand'),
      el('span', { class: 'eyebrow' }, plural(n, 'card'))),
    handRow(c.priv.hand));
}

function waybillsEl(app, I, c) {
  const ui = app.ui;
  if (!c.priv) return null;
  const list = c.priv.waybills;
  const sel = selectedWaybill(c, ui.selWaybill);
  let info = null;
  if (sel && !c.hasOffer && app.pub.settings.previews) {
    const pi = pathInfo(c, sel);
    info = el('p', { class: 'market-note', 'data-k': `pi-${sel.id}-${app.pub.seq}` },
      !pi ? 'No open path is left for this waybill.' : pi.cars === 0 ? 'Complete: your routes already link these stations.'
        : `Shortest open path: ${plural(pi.cars, 'more car')} (dotted on the board).`);
  }
  return el('section', { class: 'wbs-wrap', 'aria-label': 'Your waybills' },
    el('div', { class: 'row between' },
      el('span', { class: 'eyebrow' }, `Waybills (${list.length})`),
      list.length ? el('span', { class: 'eyebrow' }, 'Tap to show on the map') : null),
    list.length ? el('div', { class: 'wbs' }, list.map((w) => waybillCard(w, c.map, {
      state: w.done ? 'done' : (c.over ? 'fail' : ''), selected: ui.selWaybill === w.id,
      onClick: () => I.selectWaybill(w.id),
    }))) : el('p', { class: 'hand-empty' }, 'No waybills yet.'),
    info);
}

function offerEl(app, I, c) {
  if (!c.priv || !c.priv.offer) return null;
  const o = c.priv.offer;
  const ui = app.ui;
  const keep = ui.keep || new Set();
  const nKeep = o.waybills.filter((w) => keep.has(w.id)).length;
  const need = Math.min(o.keepMin, o.waybills.length);
  return el('section', { class: 'panel offer', 'aria-label': 'Choose waybills', 'data-k': `offer-${o.ids.join('-')}` },
    el('h2', { class: 'panel-title' }, o.setup ? 'Choose your waybills' : 'New waybills'),
    el('p', { class: 'lede small' },
      `Keep at least ${need} of ${o.waybills.length}. Tap a card to keep or return it${o.setup ? '' : '; returned ones go to the bottom of the pile'}. “Map” shows its stations on the board.`),
    el('div', { class: 'wbs' }, o.waybills.map((w) => {
      const on = keep.has(w.id);
      return el('div', { class: 'offer-row', 'data-k': `or-${w.id}` },
        waybillCard(w, c.map, { keep: on, selected: ui.selWaybill === w.id, onClick: () => I.toggleKeep(w.id) }),
        el('span', { class: `tag${on ? '' : ' away'}` }, on ? 'Keep' : 'Return'),
        el('button', { type: 'button', class: 'btn sm ghost', 'aria-label': `Show ${stationName(c.map, w.from)} to ${stationName(c.map, w.to)} on the map`, onClick: () => I.selectWaybill(w.id) }, 'Map'));
    })),
    el('button', {
      type: 'button', class: 'btn primary', disabled: nKeep < need ? true : null, onClick: I.confirmKeep,
    }, `Keep ${nKeep}`),
    nKeep < need ? el('p', { class: 'market-note' }, `Keep at least ${need}.`) : null);
}

// --- Board -------------------------------------------------------------------------------

function boardEl(app, I, c) {
  const ui = app.ui;
  const claimableToggle = c.canClaim ? el('button', {
    type: 'button', class: 'toggle', 'aria-pressed': String(ui.showClaimable !== false), onClick: I.toggleClaimable,
  }, el('span', { class: 'knob', 'aria-hidden': 'true' }), el('span', {}, 'Highlight routes I can claim')) : null;
  return el('section', { class: 'board-area', 'aria-label': `${c.map.name} board` },
    el('div', { id: 'board-host', 'data-keep': '1' }),
    claimableToggle ? el('div', { class: 'row' }, claimableToggle) : null);
}

let boardCtl = null;
let boardNames = '';

function legalRouteIds(c) {
  return c.map.routes.filter((r) => claimStateWith(c, r).ok).map((r) => r.id);
}

function syncBoard(app, I) {
  const host = document.getElementById('board-host');
  if (!host || app.screen !== 'game' || !app.pub) { boardCtl = null; return; }
  const pub = app.pub;
  const c = viewCtx(app);
  if (!c.map) return;
  const names = pub.players.map((p) => p.name);
  if (!boardCtl || boardCtl.host !== host || boardCtl.mapId !== c.map.id) {
    const ctl = createBoard(host, c.map, { onRouteClick: (rid) => I.routeClick(rid), seatNames: names });
    boardCtl = { host, mapId: c.map.id, ctl };
    boardNames = names.join('\u0001');
  } else if (boardNames !== names.join('\u0001')) {
    boardCtl.ctl.setSeatNames(names);
    boardNames = names.join('\u0001');
  }
  const ownership = {};
  for (const [rid, pid] of Object.entries(pub.claims)) { const s = seatOf(pub, pid); if (s >= 0) ownership[rid] = s; }
  const state = {
    ownership,
    closed: [...pub.closed, ...pub.dropped],
    showLengths: pub.settings.showRouteLengths !== false,
    selectedRouteId: app.ui.sheet === 'pay' ? app.ui.selRoute : null,
  };
  if (c.canClaim && app.ui.showClaimable !== false) state.selectable = legalRouteIds(c);
  const wb = selectedWaybill(c, app.ui.selWaybill);
  if (wb) {
    state.highlightStations = [wb.from, wb.to];
    if (pub.settings.previews && c.viewer) {
      const pi = pathInfo(c, wb);
      if (pi) state.previewPathRouteIds = pi.ids;
    }
  }
  boardCtl.ctl.update(state);
}

// --- Log -----------------------------------------------------------------------------------

function logPanel(app, I) {
  const pub = app.pub;
  const open = app.ui.logOpen !== false;
  return el('section', { class: 'panel glog', 'aria-label': 'Game log' },
    el('button', {
      type: 'button', class: 'panel-title logtoggle', 'aria-expanded': String(open), onClick: I.toggleLog,
    }, 'Log', el('span', { class: 'muted' }, open ? '▾' : '▸')),
    open ? el('ol', { class: 'loglist' }, [...pub.log].reverse().map((e, i) => el('li', { 'data-k': `log-${pub.log.length - i}` },
      e.seat !== null && e.seat !== undefined && e.seat >= 0 ? seatTag(e.seat) : null,
      el('span', {}, e.text)))) : null);
}

// --- Final standings -------------------------------------------------------------------------

function finalEl(app, I, c) {
  const pub = app.pub;
  const f = pub.final;
  if (!f) return null;
  const nameOf = (id) => { const p = playerOf(pub, id); return p ? p.name : '?'; };
  const rows = f.standings.map((s) => el('tr', { class: f.winners.includes(s.id) ? 'win' : '', 'data-k': `fr-${s.id}` },
    el('td', {}, seatTag(seatOf(pub, s.id)), ' ', nameOf(s.id)),
    el('td', {}, String(s.routePoints)),
    el('td', {}, `+${s.waybillPlus}`),
    el('td', { class: s.waybillMinus ? 'minus' : '' }, s.waybillMinus ? `−${s.waybillMinus}` : '0'),
    el('td', {}, `${s.longest}${s.chainBonus ? ` (+${s.chainBonus})` : ''}`),
    el('td', { class: 'total' }, String(s.total))));
  let headline;
  if (f.reason === 'ended') headline = 'Game ended by the host';
  else if (f.winners.length > 1) headline = `Shared victory: ${f.winners.map(nameOf).join(' & ')}`;
  else headline = `${nameOf(f.winners[0])} wins`;
  const note = f.reason === 'wagons' ? 'Someone ran low on wagons and everyone had a last turn.'
    : f.reason === 'stalemate' ? 'Nobody could make a move.' : '';
  const open = app.ui.finalOpen || {};
  const details = f.standings.map((s) => {
    const on = !!open[s.id];
    return el('div', { class: 'final-detail', 'data-k': `fd-${s.id}` },
      el('button', { type: 'button', class: 'logtoggle panel-title', 'aria-expanded': String(on), onClick: () => I.toggleFinal(s.id) },
        `${nameOf(s.id)}: ${s.completed} done, ${s.failed} not done`, el('span', { class: 'muted' }, on ? '▾' : '▸')),
      on ? el('div', { class: 'wbs' }, s.waybills.map((w) => waybillCard(w, c.map, { state: w.done ? 'done' : 'fail' }))) : null);
  });
  return el('section', { class: 'final panel', 'data-k': 'final', 'aria-label': 'Final standings' },
    el('h2', { class: 'panel-title' }, 'Final standings'),
    el('p', { class: 'display h2 winner', role: 'status' }, headline),
    el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ['Player', 'Routes', 'Waybills +', 'Waybills −', 'Chain', 'Total'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, rows))),
    f.tiebreak ? el('p', { class: 'lede small' }, 'Tiebreak: equal totals go to the player with more completed waybills, then the longest chain.') : null,
    note ? el('p', { class: 'lede small' }, note) : null,
    details,
    f.seed ? el('div', { class: 'row' },
      el('span', { class: 'mono small' }, `Replay seed: ${f.seed}`),
      el('button', { type: 'button', class: 'btn sm ghost', onClick: () => I.copySeed(f.seed) }, app.copied === 'seed' ? 'Copied' : 'Copy seed')) : null,
    f.seed ? el('p', { class: 'lede small' }, 'To replay: in the lobby set Seed to Fixed and enter it, with the same map, players and settings.') : null,
    app.me.isOwner
      ? el('div', { class: 'row' },
        el('button', { type: 'button', class: 'btn primary', onClick: () => I.send({ type: 'playAgain' }) }, 'Play again'),
        el('button', { type: 'button', class: 'btn', onClick: () => I.send({ type: 'backToLobby' }) }, 'Back to lobby'))
      : el('div', { class: 'row' },
        el('span', { class: 'muted small' }, 'Waiting for the host…'),
        el('button', { type: 'button', class: 'btn sm ghost', onClick: I.goHome }, 'Leave')));
}

// --- Game screen ---------------------------------------------------------------------------------

function turnText(app, c) {
  const pub = app.pub;
  if (pub.phase === 'over') return pub.final && pub.final.reason === 'ended' ? 'Game ended' : 'Game over';
  if (pub.phase === 'setup') return c.hasOffer ? 'Choose your waybills' : 'Waiting for waybill choices';
  const cur = pub.turn ? pub.players[pub.turn.seat] : null;
  if (!cur) return '';
  const you = app.mode !== 'hotseat' && c.viewer && cur.id === c.viewer.id;
  if (you) return c.hasOffer ? 'Choose your waybills' : (c.drawn === 1 ? 'Your turn: one more card' : 'Your turn');
  if (cur.isBot && app.thinking) return `${cur.name} is thinking…`;
  return `${cur.name}’s turn`;
}

function topbar(app, I, c) {
  const pub = app.pub;
  const mine = app.mode !== 'hotseat' && c.myTurn;
  const s = remainingSeconds(app);
  const phase = pub.phase === 'setup' ? 'Setup' : pub.phase === 'over' ? 'Final' : pub.phase === 'lastRound' ? 'Last round' : 'Play';
  return el('header', { class: 'topbar' },
    el('span', { class: 'wordmark display' }, 'Waybill'),
    el('span', { class: 'round mono' }, `${c.map.name} · ${phase}`),
    el('span', { class: `pill${mine || (c.setup && c.hasOffer) ? ' mine' : ''}`, 'data-k': 'pill', role: 'status' }, turnText(app, c)),
    pub.phase === 'lastRound' ? el('span', { class: 'pill', 'data-k': 'last' }, 'Last round') : null,
    s !== null ? el('span', { class: `pill timer${s <= 10 ? ' low' : ''}`, role: 'timer', 'data-countdown': '1', 'data-k': 'timer' }, `⏱ ${clock(s)}`) : null,
    app.me.role === 'spectator' ? el('span', { class: 'tag' }, 'spectating') : null,
    el('span', { class: 'bar-btns' },
      el('button', { type: 'button', class: 'btn sm ghost', onClick: () => I.openSheet('how') }, 'How to play'),
      el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Menu', onClick: () => I.openSheet('menu') }, '⋯')));
}

function statusLine(app, c) {
  const pub = app.pub;
  let t = '';
  if (pub.phase === 'over') t = '';
  else if (!c.viewer && app.me.role === 'spectator') t = `Watching. ${turnText(app, c)}.`;
  else if (!c.viewer) t = turnText(app, c);
  else if (c.setup) t = c.hasOffer ? 'Choose the waybills you want to keep.' : 'Waiting for the other players.';
  else if (c.hasOffer) t = 'Choose which waybills to keep.';
  else if (c.myTurn) t = c.drawn === 1 ? 'Draw one more card from the market or the deck.' : 'Tap a route to claim it, or draw cards or waybills.';
  else if (app.mode === 'hotseat') t = '';
  else t = turnText(app, c);
  if (pub.endTrigger && pub.phase === 'lastRound') {
    const p = pub.players[pub.endTrigger.seat];
    t += ` ${p ? p.name : 'A player'} is nearly out of wagons: this is the last round.`;
  }
  return t.trim() ? el('p', { class: 'market-note status-line' }, t.trim()) : null;
}

function dockEl(app, I, c) {
  const open = !!app.ui.dockOpen;
  const hand = c.priv ? c.priv.hand : null;
  const peek = hand
    ? hand.map((n, k) => (n ? consignChip(k, { count: n }) : null))
    : [el('span', { class: 'muted small' }, app.me.role === 'spectator' ? 'Watching' : 'Hand hidden')];
  return el('div', { class: `sheet-dock${open ? ' open' : ''}`, 'data-k': 'dock' },
    el('button', { type: 'button', class: 'grab', 'aria-expanded': String(open), onClick: I.toggleDock },
      open ? 'Hide hand and market' : (c.myTurn ? 'Your turn · hand and market' : 'Hand and market')),
    el('div', { class: 'dock-peek' }, peek),
    el('div', { class: 'dock-body' },
      handEl(app, c),
      marketEl(app, I, c, ''),
      waybillsEl(app, I, c)));
}

function gameScreen(app, I) {
  const pub = app.pub;
  const c = viewCtx(app);
  return el('div', { class: 'game', 'data-k': 'game', inert: app.ui.curtain ? true : null },
    topbar(app, I, c),
    noticeBar(app, I),
    el('div', { class: 'layout' },
      el('div', { class: 'main' },
        playersEl(app, c, 'only-mobile'),
        pub.phase === 'over' ? finalEl(app, I, c) : null,
        offerEl(app, I, c),
        boardEl(app, I, c),
        statusLine(app, c)),
      el('aside', { class: 'side' },
        playersEl(app, c, 'only-desktop'),
        marketEl(app, I, c, 'only-desktop'),
        el('div', { class: 'side-hand panel' }, handEl(app, c), waybillsEl(app, I, c)),
        logPanel(app, I))),
    pub.phase === 'over' ? null : dockEl(app, I, c));
}

// --- Curtain (pass & play) ------------------------------------------------------------------------

function curtainEl(app, I) {
  const pub = app.pub;
  const p = playerOf(pub, app.ui.viewerId);
  if (!p) return null;
  const last = pub.log.length ? pub.log[pub.log.length - 1].text : '';
  const setup = pub.phase === 'setup';
  return el('div', { class: 'curtain', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Hand the device to ${p.name}`, 'data-k': `curtain-${p.id}` },
    el('span', { class: 'seatmark', 'data-seat': seatOf(pub, p.id), 'aria-hidden': 'true' }, seatMark(seatOf(pub, p.id))),
    el('span', { class: 'eyebrow' }, 'Pass the device'),
    el('h2', { class: 'display' }, `${p.name}, you are up`),
    last ? el('p', { class: 'hint' }, `Last: ${last}`) : null,
    el('p', { class: 'hint' }, setup ? 'Everyone else look away. You will choose your waybills.' : 'Everyone else look away. Your hand and waybills are shown when you continue.'),
    el('button', { id: 'curtain-go', type: 'button', class: 'btn primary big', onClick: I.reveal }, `I am ${p.name}: show my hand`));
}

// --- Sheets ------------------------------------------------------------------------------------------

function sheetShell(title, body, I, label) {
  return el('div', { class: 'scrim', 'data-k': 'scrim', onClick: (e) => { if (e.target === e.currentTarget) I.closeSheet(); } },
    el('div', { class: 'sheet', id: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': label || title, tabindex: '-1' },
      el('div', { class: 'row between' },
        el('h2', { class: 'display h2' }, title),
        el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Close', onClick: I.closeSheet }, '✕')),
      body));
}

function paySheet(app, I) {
  const c = viewCtx(app);
  const rid = app.ui.selRoute;
  const st = rid ? routeClaimState(app, rid) : null;
  if (!st || !st.ok) return null;
  const r = st.route;
  const pays = st.payments;
  const colour = r.colour === null || r.colour === undefined ? 'Grey (any one colour)' : colourName(r.colour);
  const anyHeld = c.priv.hand[ANY] > 0;
  return sheetShell(`Claim ${routeTitle(c.map, r)}`, el('div', { class: 'pay' },
    el('p', { class: 'lede small' },
      `${plural(r.length, 'car')}, ${colour}. Worth ${plural(routePoints(r.length), 'point')}; uses ${plural(r.length, 'wagon')} of your ${c.viewer.wagons}.`),
    pays.length > 1 ? el('p', { class: 'lede small' }, 'Choose how to pay.') : el('p', { class: 'lede small' }, 'Confirm payment.'),
    pays.map((p, i) => {
      const anys = p[ANY];
      const note = anys ? `${plural(anys, 'Any card')} used` : (anyHeld && pays.length > 1 ? 'keeps your Any cards' : '');
      return payOption(p, { note, recommended: i === 0 && pays.length > 1, onClick: () => I.choosePayment(p) });
    }),
    el('button', { type: 'button', class: 'btn ghost', onClick: I.closeSheet }, 'Cancel')),
  I, `Claim ${routeTitle(c.map, r)}: choose payment`);
}

function menuSheet(app, I) {
  const pub = app.pub;
  const live = pub.phase === 'setup' || playing(pub);
  const away = pub.players.filter((p) => !p.isBot && p.connected === false);
  const specs = pub.spectators || [];
  return sheetShell('Menu', el('div', { class: 'menu' },
    el('button', { type: 'button', onClick: () => I.openSheet('how') }, 'How to play'),
    app.mode === 'p2p' && app.code ? el('button', { type: 'button', onClick: I.copyLink }, app.copied === 'link' ? 'Link copied' : `Copy invite link (room ${app.code})`) : null,
    app.me.isOwner && live ? el('button', { type: 'button', onClick: () => { I.closeSheet(); I.send({ type: 'endGame' }); } }, 'End game for everyone') : null,
    app.me.isOwner ? away.map((p) => el('button', {
      type: 'button', onClick: () => { I.closeSheet(); I.send({ type: 'standIn', playerId: p.id }); },
    }, `Let a bot play for ${p.name}`)) : null,
    app.me.isOwner ? specs.map((sp) => el('button', {
      type: 'button', onClick: () => I.send({ type: 'kickSpectator', spectatorId: sp.id }),
    }, `Remove spectator ${sp.name}`)) : null,
    specs.length && !app.me.isOwner ? el('p', { class: 'lede small' }, `${plural(specs.length, 'spectator')} watching.`) : null,
    el('button', { type: 'button', onClick: () => { I.closeSheet(); I.goHome(); } }, 'Leave game')), I);
}

function sheetFor(app, I) {
  const s = app.ui.sheet;
  if (!s) return null;
  if (s === 'how') return sheetShell('How to play', howToPlay(), I);
  if (!app.pub || app.screen !== 'game') return null;
  if (s === 'menu') return menuSheet(app, I);
  if (s === 'pay') return paySheet(app, I);
  return null;
}

// --- Entry ----------------------------------------------------------------------------------------------

export function render(root, app, I) {
  let view;
  let curtain = null;
  if (app.screen === 'game' && app.pub) {
    view = gameScreen(app, I);
    if (app.ui.curtain) curtain = curtainEl(app, I);
  } else if (app.screen === 'lobby' && app.pub) {
    view = lobbyScreen(app, I);
  } else {
    view = homeScreen(app, I);
  }
  patch(root, [view, sheetFor(app, I), curtain]);
  syncBoard(app, I);
}
