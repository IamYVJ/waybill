// ============================================================================
// graph.js — Pure graph helpers over route lists. IMPORTS NOTHING.
//
// A "route" is { id, from, to, length, ... } as in a map file. Stations are
// string ids. Functions take the routes array (map.routes, or any subset).
// ============================================================================

/** Map<stationId, [{ route, to }]> for routes passing `filter` (default all). */
export function adjacency(routes, filter = null) {
  const adj = new Map();
  for (const r of routes) {
    if (filter && !filter(r)) continue;
    if (!adj.has(r.from)) adj.set(r.from, []);
    if (!adj.has(r.to)) adj.set(r.to, []);
    adj.get(r.from).push({ route: r, to: r.to });
    adj.get(r.to).push({ route: r, to: r.from });
  }
  return adj;
}

/**
 * Cheapest path from `from` to `to`. opts: { filter(route)->bool,
 * cost(route)->number >= 0 (default route.length) }.
 * Returns { cost, path: [routeId..], stations: [stationId..] } or null when
 * unreachable. from === to gives cost 0 and an empty path. Deterministic ties.
 */
export function dijkstra(routes, from, to, opts = {}) {
  const filter = opts.filter || null;
  const cost = opts.cost || ((r) => r.length);
  if (from === to) return { cost: 0, path: [], stations: [from] };
  const adj = adjacency(routes, filter);
  if (!adj.has(from) || !adj.has(to)) return null;
  const dist = new Map([[from, 0]]);
  const prev = new Map();
  const done = new Set();
  // Graphs are tiny (<= ~50 nodes): a linear scan beats a heap for clarity.
  for (;;) {
    let u = null, best = Infinity;
    for (const [k, d] of dist) {
      if (!done.has(k) && (d < best || (d === best && u !== null && k < u))) { best = d; u = k; }
    }
    if (u === null) return null;
    if (u === to) break;
    done.add(u);
    for (const { route, to: v } of adj.get(u) || []) {
      if (done.has(v)) continue;
      const c = cost(route);
      if (!(c >= 0) || c === Infinity) continue;
      const nd = best + c;
      if (!dist.has(v) || nd < dist.get(v)) { dist.set(v, nd); prev.set(v, { route, from: u }); }
    }
  }
  const path = [];
  const stations = [to];
  for (let cur = to; cur !== from;) {
    const p = prev.get(cur);
    path.push(p.route.id);
    stations.push(p.from);
    cur = p.from;
  }
  path.reverse(); stations.reverse();
  return { cost: dist.get(to), path, stations };
}

/** Length of the shortest path (by route length), or Infinity. */
export function shortestLength(routes, from, to, filter = null) {
  const r = dijkstra(routes, from, to, { filter });
  return r ? r.cost : Infinity;
}

/**
 * Are stations a and b joined by routes whose ids are in `ownedRouteIds`
 * (array or Set)? `routes` is the full route list (for endpoints). Union-find.
 */
export function connected(routes, ownedRouteIds, a, b) {
  if (a === b) return true;
  const owned = ownedRouteIds instanceof Set ? ownedRouteIds : new Set(ownedRouteIds);
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(x) !== root) { const n = parent.get(x); parent.set(x, root); x = n; }
    return root;
  };
  for (const r of routes) {
    if (owned.has(r.id)) parent.set(find(r.from), find(r.to));
  }
  if (!parent.has(a) || !parent.has(b)) return false;
  return find(a) === find(b);
}

/** Connected components of the graph of `routes` as arrays of station ids. */
export function components(routes, stationIds = null) {
  const adj = adjacency(routes);
  const seen = new Set();
  const out = [];
  const ids = stationIds || [...adj.keys()];
  for (const s of ids) {
    if (seen.has(s)) continue;
    const comp = [];
    const stack = [s];
    seen.add(s);
    while (stack.length) {
      const u = stack.pop();
      comp.push(u);
      for (const { to } of adj.get(u) || []) if (!seen.has(to)) { seen.add(to); stack.push(to); }
    }
    out.push(comp);
  }
  return out;
}

/**
 * Longest trail (no route used twice; stations may repeat) over `routes`,
 * measured by summed route length. Exhaustive DFS; fine for <= ~45 wagons.
 */
export function longestTrail(routes) {
  const n = routes.length;
  if (!n) return 0;
  const adj = adjacency(routes);
  const used = new Set();
  let best = 0;
  const dfs = (u, total) => {
    if (total > best) best = total;
    for (const { route, to } of adj.get(u)) {
      if (used.has(route.id)) continue;
      used.add(route.id);
      dfs(to, total + route.length);
      used.delete(route.id);
    }
  };
  for (const s of adj.keys()) dfs(s, 0);
  return best;
}
