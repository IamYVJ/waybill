// ============================================================================
// cards.js — DOM builders for consignment chips, hand slots, market slots,
// waybill cards and payment options. One place that knows how a consignment
// looks, so colour is never the only cue: fill (CSS token via data-k) + SVG
// pattern overlay + glyph + (for text contexts) the colour name.
//
// Patterns live in ONE hidden <svg id="wb-patterns"> (ensurePatternDefs) and are
// referenced as url(#wbk-N) from chips, cards and the board. Pattern strokes use
// currentColor, set per pattern to the colour's ink token (--ki0..--ki8).
// Everything here is DOM-only; no game logic and no engine imports.
// ============================================================================

import { el } from './util.js';
import { COLOUR_INFO, ANY } from './rules.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    node.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) if (c) node.appendChild(c);
  return node;
}

/** Seat marks, paired with the --s0..--s4 seat colours. */
export const SEAT_MARKS = Object.freeze(['●', '▲', '■', '◆', '✚']);
export function seatMark(seat) { return SEAT_MARKS[seat] || '•'; }

export function kindName(k) { return (COLOUR_INFO[k] || COLOUR_INFO[ANY]).name; }
export function kindGlyph(k) { return (COLOUR_INFO[k] || COLOUR_INFO[ANY]).glyph; }
export function kindLabel(k, n) { return n === undefined ? kindName(k) : `${n} ${kindName(k)}`; }

// --- Patterns ------------------------------------------------------------------
// Each builder returns the children of a <pattern> in its own tile space.
const S = { fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
const PATTERNS = [
  // 0 solid: nothing (the fill alone, plus the ■ glyph)
  { w: 8, h: 8, draw: () => [] },
  // 1 diagonal stripes
  { w: 7, h: 7, tf: 'rotate(45)', draw: () => [svgEl('line', { x1: 0, y1: 0, x2: 0, y2: 7, ...S, 'stroke-width': 2.6, 'stroke-linecap': 'butt' })] },
  // 2 dots
  { w: 8, h: 8, draw: () => [svgEl('circle', { cx: 4, cy: 4, r: 1.7, fill: 'currentColor' })] },
  // 3 waves
  { w: 8, h: 8, draw: () => [svgEl('path', { d: 'M0 4 Q2 0.6 4 4 T8 4', ...S, 'stroke-width': 1.4 })] },
  // 4 crosshatch
  { w: 7, h: 7, draw: () => [svgEl('path', { d: 'M0 0 L7 7 M7 0 L0 7', ...S, 'stroke-width': 1.2 })] },
  // 5 chevrons
  { w: 8, h: 8, draw: () => [svgEl('path', { d: 'M0 6.5 L4 2.5 L8 6.5', ...S, 'stroke-width': 1.5 })] },
  // 6 rings
  { w: 10, h: 10, draw: () => [svgEl('circle', { cx: 5, cy: 5, r: 2.8, ...S, 'stroke-width': 1.3 })] },
  // 7 vertical bars
  { w: 6, h: 6, draw: () => [svgEl('line', { x1: 1.5, y1: 0, x2: 1.5, y2: 6, ...S, 'stroke-width': 2.4, 'stroke-linecap': 'butt' })] },
  // 8 sparkle (Any)
  { w: 12, h: 12, draw: () => [svgEl('path', { d: 'M6 1.5 L7.2 4.8 L10.5 6 L7.2 7.2 L6 10.5 L4.8 7.2 L1.5 6 L4.8 4.8 Z', fill: 'currentColor' })] },
];

/** Id of the shared pattern for kind k (0..8). */
export function patternId(k) { return `wbk-${PATTERNS[k] ? k : ANY}`; }

/** Idempotently installs the shared pattern defs into the document. */
export function ensurePatternDefs() {
  if (typeof document === 'undefined' || document.getElementById('wb-patterns')) return;
  const defs = svgEl('defs');
  PATTERNS.forEach((p, k) => {
    defs.appendChild(svgEl('pattern', {
      id: `wbk-${k}`, width: p.w, height: p.h, patternUnits: 'userSpaceOnUse', patternTransform: p.tf,
      style: `color: var(--ki${k})`,
    }, p.draw()));
  });
  const root = svgEl('svg', {
    id: 'wb-patterns', width: 0, height: 0, 'aria-hidden': 'true', focusable: 'false',
    style: 'position:absolute;width:0;height:0;overflow:hidden',
  }, defs);
  document.body.appendChild(root);
}

/** <svg class="kc-pat"> that paints kind k's pattern over its parent .kc. */
export function patternSvg(k) {
  ensurePatternDefs();
  return svgEl('svg', { class: 'kc-pat', 'aria-hidden': 'true', focusable: 'false', preserveAspectRatio: 'none' },
    svgEl('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: `url(#${patternId(k)})` }));
}

function glyphSpan(k) { return el('span', { class: 'kc-glyph', 'aria-hidden': 'true' }, kindGlyph(k)); }

// --- Chips ---------------------------------------------------------------------
/** Small pill: pattern, glyph, optional count and name. */
export function consignChip(k, { count = null, name = false, label = true } = {}) {
  const txt = [];
  if (count !== null && count !== undefined) txt.push(el('span', { class: 'kc-count' }, count));
  if (name) txt.push(el('span', { class: 'kc-name' }, kindName(k)));
  return el('span', {
    class: 'kc chip', 'data-k': k,
    role: label ? 'img' : null,
    'aria-label': label ? kindLabel(k, count === null || count === undefined ? undefined : count) : null,
  }, patternSvg(k), glyphSpan(k), txt);
}

// --- Cards ---------------------------------------------------------------------
/** A face-up card (the .kc.card look). `mini` for 26x38 stacks. */
export function consignCard(k, { mini = false, label = false } = {}) {
  return el('span', {
    class: `kc card${mini ? ' mini' : ''}`, 'data-k': k,
    role: label ? 'img' : null, 'aria-label': label ? kindName(k) : null,
  }, patternSvg(k), glyphSpan(k), el('span', { class: 'kc-name' }, kindName(k)));
}

export function cardBack({ mini = false } = {}) {
  return el('span', { class: `kc card back${mini ? ' mini' : ''}`, 'aria-hidden': 'true' });
}

export function emptyCard({ mini = false } = {}) {
  return el('span', { class: `kc card empty${mini ? ' mini' : ''}`, 'aria-hidden': 'true' });
}

/**
 * One hand stack: a button with the card and a count badge.
 * opts: selected, dim, disabled, onClick.
 */
export function handSlot(k, count, { selected = false, dim = false, disabled = false, onClick = null } = {}) {
  return el('button', {
    type: 'button',
    class: `hand-slot${selected ? ' sel' : ''}${dim ? ' dim' : ''}`,
    'data-kind': k,
    'aria-label': kindLabel(k, count),
    'aria-pressed': onClick ? String(!!selected) : null,
    disabled: disabled || !onClick,
    onclick: onClick || null,
  }, consignCard(k), el('span', { class: 'count', 'aria-hidden': 'true' }, count));
}

/** The whole hand row. `hand` is the 9-count array; opts: selected (kind), dimKinds (Set), onPick(k). */
export function handRow(hand, { selected = null, dimKinds = null, onPick = null } = {}) {
  const slots = [];
  for (let k = 0; k < hand.length; k++) {
    if (!hand[k]) continue;
    slots.push(handSlot(k, hand[k], {
      selected: selected === k,
      dim: !!(dimKinds && dimKinds.has(k)),
      onClick: onPick ? () => onPick(k) : null,
    }));
  }
  return el('div', { class: 'hand-cards', role: 'group', 'aria-label': 'Your consignments' },
    slots.length ? slots : el('span', { class: 'hand-empty' }, 'No consignments yet.'));
}

/**
 * A market slot button. `k` null renders an empty slot.
 * opts: index (0-based, shows hotkey index+1), disabled, ok (highlight), drawn (pop), onClick.
 */
export function marketSlot(k, { index = 0, disabled = false, ok = false, drawn = false, onClick = null } = {}) {
  const hot = el('span', { class: 'hotkey', 'aria-hidden': 'true' }, index + 1);
  if (k === null || k === undefined) {
    return el('button', {
      type: 'button', class: 'market-slot', disabled: true, 'aria-label': `Market slot ${index + 1}, empty`,
    }, emptyCard());
  }
  return el('button', {
    type: 'button',
    class: `market-slot${ok ? ' ok' : ''}${drawn ? ' drawn' : ''}`,
    'data-slot': index,
    'aria-label': `Market slot ${index + 1}, ${kindName(k)}${k === ANY ? ', wild, takes the whole turn' : ''}`,
    'aria-keyshortcuts': String(index + 1),
    'aria-disabled': disabled ? 'true' : null,
    onclick: disabled ? null : onClick,
  }, consignCard(k), hot);
}

/** The face-down deck button with a remaining-count label. */
export function deckStack(count, { disabled = false, onClick = null } = {}) {
  return el('button', {
    type: 'button', class: 'deckstack', disabled: disabled || !count,
    'aria-label': `Draw from the deck, ${count} left`, 'aria-keyshortcuts': 'D', onclick: onClick,
  }, cardBack(), el('span', { class: 'n', 'aria-hidden': 'true' }, count));
}

// --- Waybills ------------------------------------------------------------------
function stationName(map, id) {
  const s = map && map.stations ? map.stations.find((x) => x.id === id) : null;
  return s ? s.name : String(id);
}

/**
 * A waybill card. `wb` is {id, from, to, value}; `map` resolves station names.
 * opts: state ('done' | 'fail' | ''), selected, keep, onClick (makes it a button).
 */
export function waybillCard(wb, map, { state = '', selected = false, keep = false, onClick = null } = {}) {
  const from = stationName(map, wb.from);
  const to = stationName(map, wb.to);
  const cls = `wb${selected ? ' sel' : ''}${state === 'done' ? ' done' : ''}${state === 'fail' ? ' fail' : ''}${keep ? ' keep' : ''}`;
  const status = state === 'done' ? ', complete' : state === 'fail' ? ', not completed' : '';
  const kids = [
    el('span', { class: 'wb-route' }, el('span', { class: 'wb-from' }, from), el('span', { class: 'wb-to' }, to)),
    el('span', { class: 'wb-val', 'aria-hidden': 'true' }, wb.value),
  ];
  const label = `Waybill ${from} to ${to}, ${wb.value} points${status}`;
  if (onClick) {
    return el('button', {
      type: 'button', class: cls, 'data-wb': wb.id, 'aria-label': label,
      'aria-pressed': String(!!selected), onclick: onClick,
    }, kids);
  }
  return el('div', { class: cls, 'data-wb': wb.id, role: 'group', 'aria-label': label }, kids);
}

// --- Payments ------------------------------------------------------------------
/** A payment chooser option. `payment` is a 9-count array. opts: note, recommended, onClick. */
export function payOption(payment, { note = '', recommended = false, onClick = null } = {}) {
  const chips = [];
  payment.forEach((n, k) => { if (n > 0) chips.push(consignChip(k, { count: n, name: true })); });
  const spoken = payment.map((n, k) => (n > 0 ? kindLabel(k, n) : null)).filter(Boolean).join(', ');
  return el('button', {
    type: 'button', class: `pay-opt${recommended ? ' rec' : ''}`, 'aria-label': `Pay ${spoken}${note ? `. ${note}` : ''}`,
    onclick: onClick,
  }, el('span', { class: 'pay-cards' }, chips), note || recommended ? el('span', { class: 'pay-note' }, note) : null);
}
