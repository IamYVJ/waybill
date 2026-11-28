// ============================================================================
// howto.js — The "How to play" sheet. Built from the constants in rules.js, so
// the numbers it quotes can never drift from the numbers the engine enforces.
// ============================================================================

import { el } from './util.js';
import { consignChip } from './cards.js';
import {
  COLOUR_INFO, ROUTE_POINTS, PER_COLOUR, ANY_COUNT, DECK_SIZE, ANY, COLOURS,
  MIN_PLAYERS, MAX_PLAYERS, DEFAULT_SETTINGS,
} from './rules.js';

const h3 = (t) => el('h3', {}, t);
const PATTERN_WORDS = {
  solid: 'solid', diagonal: 'diagonal stripes', dots: 'dots', waves: 'waves', crosshatch: 'crosshatch',
  chevrons: 'chevrons', rings: 'rings', bars: 'vertical bars', sparkle: 'sparkle',
};

export function howToPlay() {
  const colourRows = COLOUR_INFO.map((c) => el('tr', {},
    el('td', {}, consignChip(c.id, { name: true, label: false })),
    el('td', {}, `${PATTERN_WORDS[c.pattern] || c.pattern}, ${c.glyph}`)));

  const pointRows = Object.entries(ROUTE_POINTS).map(([len, pts]) => el('tr', {},
    el('td', {}, `${len} car${len === '1' ? '' : 's'}`), el('td', {}, `${pts} point${pts === 1 ? '' : 's'}`)));

  const S = DEFAULT_SETTINGS;
  return el('div', { class: 'how' },
    el('p', {}, `Waybill is for ${MIN_PLAYERS} to ${MAX_PLAYERS} players. Claim routes between stations, and use them to link the stations on your waybills. The game ends shortly after someone runs low on wagons. Most points wins.`),

    h3('Consignments'),
    el('p', {}, `The deck has ${DECK_SIZE} cards: ${PER_COLOUR} of each of ${COLOURS} colours, plus ${ANY_COUNT} wild Any cards. Every colour has its own pattern and glyph, so you never have to rely on colour alone.`),
    el('table', {}, el('tbody', {}, colourRows)),

    h3('Your turn'),
    el('p', {}, 'Do exactly one of these.'),
    el('ol', {},
      el('li', {}, el('b', {}, 'Draw consignments. '), `Take two cards, from the face-up market or the deck. If you take a face-up ${COLOUR_INFO[ANY].name} card, that is your whole turn and it cannot be your second pick. Market slots refill at once. If three or more ${COLOUR_INFO[ANY].name} cards ever show, the market is cleared and dealt again.`),
      el('li', {}, el('b', {}, 'Claim a route. '), 'Pay as many cards as the route has cars, all of one colour, matching the route if it is coloured. A grey route accepts any single colour. Any cards stand in for any colour. Then place that many wagons on the route.'),
      el('li', {}, el('b', {}, 'Draw waybills. '), `Draw three and keep at least one. Waybills you return go to the bottom of the pile.`)),

    h3('Waybills'),
    el('p', {}, `Everyone starts with ${S.waybillsDealt} waybills and keeps at least ${S.waybillsKeepMin}. Each names two stations and a value. Link them with an unbroken chain of your own routes by the end and you score the value. Fail and you lose it. Waybills stay secret until the game ends.`),

    h3('Route points'),
    el('table', {}, el('tbody', {}, pointRows)),

    h3('Double routes'),
    el('p', {}, `Some pairs of stations have two parallel routes. You may claim only one of them. With ${S.doubleRoutesMinPlayers} players or fewer, claiming one closes the other for everyone.`),

    h3('Ending the game'),
    el('p', {}, `When a player finishes a turn with ${S.endThreshold} wagons or fewer, everyone, including that player, gets one more turn. Then scores are settled: completed waybills add their value, unfinished ones subtract it.`),

    h3('Longest chain'),
    el('p', {}, `The player whose longest unbroken trail of routes is greatest gets +${S.longestChainBonus} points (shared on a tie). A trail may pass through a station more than once but never uses the same route twice. A tie on points goes to whoever completed more waybills, then to the longest chain; if still level, the win is shared.`),

    h3('Board and keyboard'),
    el('p', {}, 'Drag, pinch or scroll the board to move around; the plus, minus and fit buttons also work. Tab to a route and press Enter or Space to choose it. Press D to draw from the deck, 1 to 7 for a market slot, W for waybills, and Esc to cancel.'));
}
