// ============================================================================
// maps/index.js — The map registry. Static imports only (no fetch, so the
// service worker can precache every file).
//
// Other agents: add your map by appending an import line and an entry in the
// MODULES list below. List ONLY files that exist.
// ============================================================================

import honeycomb from './honeycomb.js';
// --- add new map imports below this line ---
import usa from './usa.js';
import india from './india.js';
import europe from './europe.js';
import ring from './ring.js';
import lattice from './lattice.js';
import star from './star.js';
import pyramid from './pyramid.js';
import orbits from './orbits.js';

const MODULES = [
  honeycomb,
  usa, india, europe, ring, lattice, star, pyramid, orbits,
  // --- add new map entries below this line ---
];

export const MAPS = Object.freeze(Object.fromEntries(MODULES.map((m) => [m.id, m])));
export const MAP_IDS = Object.freeze(Object.keys(MAPS));

/** The map with this id, or null. */
export function getMap(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(MAPS, id) ? MAPS[id] : null;
}
