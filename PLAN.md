# Waybill: implementation plan

Static, build-free browser game for 2–5 players (pass & play, bots, or peer-to-peer). Hosted on GitHub Pages at https://iamyvj.github.io/waybill/. Planned by Opus 5.5 (medium), to be executed by Sonnet 5.5 (medium).

Base: copy the `tessera` skeleton (PeerJS host-authoritative star, lobby, bots, PWA, node tests). Add `sequence`'s public/private state split (hidden hands) and turn timer. Spectators are new. Never use the original game's name or branded terms.

## 1. Rules and engine

**Consignment deck:** 8 colours x 12 cards + 14 `Any` wilds = 110. Each colour has a name, SVG pattern and glyph (colour is never the only cue).

| idx | Name | Pattern | Glyph |
|---|---|---|---|
| 0 | Brick | solid | ■ |
| 1 | Ochre | diagonal stripes | ◆ |
| 2 | Moss | dots | ● |
| 3 | Teal | waves | ≈ |
| 4 | Indigo | crosshatch | ✕ |
| 5 | Plum | chevrons | ▲ |
| 6 | Chalk | rings | ○ |
| 7 | Soot | vertical bars | ∥ |
| 8 | Any | sparkle | ✱ |

Grey routes (`colour:null`) accept any single colour. 45 wagons per player on geography maps.

**Setup:** 4 consignments each, face-up market of 5. Each player is dealt 3 waybills, keeps at least 2 (simultaneous `setup` phase).

**A turn is one of:**
- Draw consignments: 2 cards from market or deck. A face-up Any is the whole turn and can't be the 2nd pick. Refill market slots immediately; if 3+ Any face up, reset market (max 3 tries).
- Claim a route: pay `length` cards of one colour (Any substitutes). Spend wagons. Points: 1→1, 2→2, 3→4, 4→7, 5→10, 6→15, 7→18, 8→21.
- Draw waybills: draw 3, keep at least 1; returns go to the bottom.

**Double routes:** share a `pair` id; one player can't hold both. At players ≤ `doubleRoutesMinPlayers` (3), claiming one closes the other. If doubles are off, the 2nd route of each pair is dropped at game start.

**End:** a player ending a turn with ≤ 2 wagons (setting) triggers one last turn for everyone. Then: completed waybills +value, incomplete −value; longest chain (trail over own routes, edges unique) +10, shared on tie. Tie-breaks: more waybills, then longest chain, then shared.

**Engine (Tessera pattern):**
- `rules.js` pure: constants, `ROUTE_POINTS`, `canPay`, `normalizeSettings`, rng helpers copied.
- `graph.js` pure: adjacency, Dijkstra, union-find connectivity, longest trail.
- `state.js` `GameEngine`: seats, reclaim by clientId, stand-in, `serialize/restore`; phases `lobby|setup|play|lastRound|over`. Engine **owns its RNG** (`rngSeed`, `rngState`) so host reload continues the same shuffle. Methods return `{ok}` / `{ok:false,error}` and mutate nothing on refusal.
- `intents.js`: `PLAYER_INTENTS = drawMarket, drawDeck, claim, drawWaybills, keepWaybills, setName`; `OWNER_INTENTS = setSettings, addBot, removePlayer, setBotLevel, moveSeat, shuffleSeats, standIn, kickSpectator, startGame, endGame, playAgain, backToLobby`. Every field validated by guards.js.

**Views:** `serialize()` is host-only. `publicState()` has board ownership, market, deck/discard counts, wagons, hand/waybill counts, turn, deadline, log, settings; scores only if `hideScores` off or game over; waybills revealed only at `over`. `privateStateFor(playerId)` = `{hand, waybills[], offer|null}`. Spectators get `pub` only. Bots get `pub` + own `priv` only.

**Leaks to close:** (1) log never names the colour of a deck draw; (2) waybill ids are opaque and shuffled per game; (3) every frame is a fresh projection; (4) pass & play shows a "hand to next player" curtain between turns. `hideScores` is cosmetic (route points are derivable); README says so.

## 2. Host toggles (lobby; read-only for guests; travel in `pub.settings`)

| key | default | allowed |
|---|---|---|
| `map` | `usa` | registry id |
| `wagons` | map default (45) | 10–60 |
| `doubleRoutes` | true | bool |
| `doubleRoutesMinPlayers` | 3 | 2–4 |
| `waybillsDealt` | 3 | 2–5 |
| `waybillsKeepMin` | 2 | 1..dealt |
| `longestChainBonus` | 10 | 0 (off), 10, 15 |
| `marketSize` | 5 | 3–7 |
| `anyLimitReshuffle` | true | bool |
| `endThreshold` | 2 | 0–5 |
| `turnTimer` | 0 | 0/30/60/90/120 s |
| `hideScores` | false | bool |
| `seedMode` / `seed` | random / '' | `[A-Za-z0-9]{0,12}`, FNV-1a |
| `allowSpectators` / `maxSpectators` | false / 4 | 0–8 |
| `previews` | true | bool |
| `showRouteLengths` | true | bool |

Bots are seats (`addBot{level}`, Easy/Medium/Hard). `normalizeSettings` clamps, falls back, fixes cross-key relations (keepMin ≤ dealt; wagons reset on map change). Patches capped at 16 keys, lobby-only, owner-only. Final log prints "Replay seed: XXXX".

## 3. Maps

Format: `js/maps/<id>.js`, `export default Object.freeze({...})` (no fetch; SW caches them). `js/maps/index.js` exports `MAPS`, `getMap`.

```js
{ id, name, kind:'geo'|'geometric', viewBox:[0,0,1000,640],
  players:{min,max,best:[..]}, wagons, palette:[colour idxs],
  stations:[{id,name,x,y,label:'n'|'ne'|...}],
  routes:[{id,from,to,length,colour|null,pair|null,via?:[[x,y]..]}],
  waybills:[{id,from,to,value}] }
```

**Maps:**
| Map | Stations | Routes | Doubles | Waybills | Wagons | Players |
|---|---|---|---|---|---|---|
| USA | ~36 | ~95 | ~20 | 30 (5–22) | 45 | 2–5 |
| Europe | ~44 | ~100 | ~15 | 40 | 45 | 2–5 |
| India | ~40 | ~90 | ~15 | 32 | 45 | 2–5 |
| Honeycomb (hub + 2 rings) | 13 | 28 | 4 | 14 | 22 | 2–4 |
| Ring (12 on a circle + 4 chords) | 12 | ~16 | few | ~12 | 22 | 2–4 |
| Lattice (5x4 grid, H=2, V=3, grey diagonals) | 20 | ~35 | few | ~16 | 30 | 2–4 |
| Star (hub, 8 spokes of 3, outer ring of 2) | ~17 | ~24 | few | ~14 | 25 | 2–4 |
| Pyramid (triangular lattice, 5 rows) | 15 | ~30 | few | ~14 | 28 | 2–4 |
| Orbits (3 concentric rings + radial links) | ~18 | ~30 | few | ~14 | 28 | 2–4 |

Geography maps are stylised, not-to-scale, our own layouts (not traced from any commercial board). India: city names checked against `Indian_Railway_Stations_JSON`; place by hand with x ≈ (lon−68)·33, y ≈ (37−lat)·22.

**Worked example, Honeycomb:** hub `H(500,320)`; inner ring i1..i6 at r=130, outer ring o1..o6 at r=270, angles 90°, 30°, −30°, −90°, −150°, 150°.
- Spokes H–iK: 6 routes, length 2, colours 0–5; H–i1 and H–i4 doubled (extra colours 6, 7).
- Inner ring iK–iK+1: 6 routes, length 2, grey.
- Struts iK–oK: 6 routes, length 2, colours 6,7,0,1,2,3.
- Outer ring oK–oK+1: 6 routes, length 4, colours 4,5,6,7,0,1; o2–o3 and o5–o6 doubled (extra 2, 3).
- 28 routes, 68 cars. Waybills (value = shortest path): o1→o4 8, o1→o3 8, i1→o4 6, o2→o5 8, o1→o2 4, i2→i5 4, o3→i6 6, … 14 total.

**Drawing (`js/board.js`):** each route is a polyline cut into `length` car rectangles with ~3-unit gaps; each car filled with its colour's `<pattern>`, glyph on the middle car; grey = outline only. Doubles offset ±7 units. Claimed route: owner seat mark (●▲■◆✚) and solid fill. Length numeral at midpoint on a halo. Stations r=7, labels with `paint-order:stroke` halo. Pan/zoom via viewBox + pointer events (drag, pinch, wheel, +/−/fit), 1x–4x. Routes are focusable `role=button` with aria-labels ("Delhi to Jaipur, 2, Ochre, open"). Selecting a waybill highlights its stations and faintly draws the shortest open path (previews on). Mobile: board full width; hand and market in a bottom sheet.

**`scripts/validate-maps.mjs`** (run in `npm test`): unique ids; endpoints exist; length 1–8; colours in palette or null; each pair has 2 members, same endpoints, different colours or both grey; connected without doubles; no isolated stations; waybill endpoints differ and are reachable; `|value − shortestPath| ≤ max(2, 0.25·sp)`; no duplicate waybill pairs; `wagons × maxPlayers ≤ 1.1 × total track`; `waybills ≥ maxPlayers × dealt + 6`; stations ≥ 28 apart; labels inside viewBox. Prints a table per map, exits 1 on failure.

## 4. Files, networking, bots, PWA, tests, deploy

```
index.html            ADAPT (PeerJS 1.5.4 + same SRI)
manifest.webmanifest  ADAPT      sw.js ADAPT (CACHE 'waybill-v1', SHELL incl. js/maps/*)
css/styles.css        ADAPT (tokens/type/controls/lobby; new board/hand/market; single ink-blue accent)
icons/, scripts/gen-icons.js  ADAPT (glyph: two stations + one route)
js/net.js (PEER_PREFIX 'waybill-v1-'), config.js, wakelock.js, site-footer.js, util.js (prefix 'waybill.')  COPY
js/guards.js ADAPT (+ validRouteId, validSlot, validPayment, validWaybillIds, validRole, validPublicState, validPrivateState)
js/intents.js ADAPT   js/rules.js REWRITE   js/graph.js NEW   js/state.js REWRITE (tessera skeleton + sequence privateStateFor)
js/maps/{index,usa,india,europe,honeycomb,ring,lattice,star,pyramid,orbits}.js NEW
js/board.js NEW   js/cards.js NEW   js/ui.js ADAPT   js/howto.js ADAPT
js/bot.js REWRITE (driver pacing copied)   js/main.js ADAPT (hostSync per sequence)
scripts/test-engine.mjs NEW   scripts/validate-maps.mjs NEW   package.json ADAPT   README.md REWRITE
```

**Protocol v1** (64 KB frame cap, TokenBucket, junk dropped): guest→host `hello{v,clientId,name,role}`, `intent{type,...}`; host→guest `welcome{playerId|null,role}`, `refused{reason}`, `state{pub,priv?}` (per-connection projection), `notice{text}`. Spectators refused unless `allowSpectators`, intents dropped; `MAX_CONNECTIONS` 16. Reconnect by clientId restores seat + private view; host reload restores from `saveEngineSnapshot` under the same code. Timer: host stores wall-clock `turn.deadline`, checks each second; on expiry auto-acts (keep first `min` waybills; finish half-draw from deck; else draw 2 from deck).

**Bots** (input `(pub, priv, map, level, rng)` only): Dijkstra over open routes (own = cost 0, opponents' impassable); plan = union of paths for unfinished waybills; derive needed colours.
- Easy: one waybill at a time, claim any affordable plan route, else draw a needed market colour, else deck; keeps cheapest waybills.
- Medium: claim bottleneck routes first (then longest); drafts shortest colours; takes face-up Any when needing 2+; new waybills only when done and >12 wagons; chooses waybills by plan overlap.
- Hard: Medium + replans on full graph each turn, rushes long routes when anyone ≤ 8 wagons, sometimes blocks routes an opponent needs (inferred from public claims), pushes longest chain late.
- ~900 ms pacing.

**Accessibility:** pattern + glyph + label for every colour; route aria-labels; live-region announcements; keys `D` deck, `1`–`7` market, `W` waybills, Tab/Enter on routes, Esc cancel; payment chooser when several ways to pay; reduced-motion and colour-scheme respected; 44 px targets.

**PWA:** Tessera sw.js approach; precache all modules and maps; PeerJS best-effort; bump `CACHE` per release; keep "Clear cache & reload".

**Tests** (`npm test`; `--full` adds soak): rules (payment, points table, Any reshuffle); graph (connectivity, longest trail); engine scenarios (keep-min, Any ends turn, doubles at 2–3 vs 4–5, last round, scoring/tie-breaks); refusals mutate nothing; serialize→restore round trip; **leak test** over 200 seeded games; guards fuzz; determinism by seed + intents; bot-vs-bot to `over` on every map/level/player count; validate-maps.

**Deploy:** GitHub Pages from `main` root (no workflow). README follows Tessera's structure with the live URL; grep for forbidden terms must be empty.

## 5. Roadmap (Sonnet 5.5, medium). ‖ = parallel-safe (separate files)

**A: scaffold**
- A1. Copy net/config/wakelock/site-footer/util; package.json; placeholder index.html; manifest. Done: static server serves page, no console errors.
- A2 ‖ Adapt styles.css. Done: lobby markup renders in both themes.
- A3 ‖ Adapt gen-icons.js and generate icons. Done: 4 PNGs + SVG written.

**B: engine (Node only)**
- B1. rules.js + tests. Done: pass.
- B2 ‖ graph.js + tests. Done: 10 hand-made cases pass.
- B3 ‖ maps/index.js, honeycomb.js, validate-maps.mjs. Done: honeycomb validates; broken copies fail each check.
- B4. state.js (needs B1–B3). Done: scenario + leak tests pass.
- B5. intents.js, guards.js. Done: 10k fuzz frames throw nothing and change no state.

**C: maps (‖, one file each, need B3)**
- C1 ring + lattice; C2 star + pyramid + orbits; C3 usa; C4 europe; C5 india. Done each: `npm run maps` passes; 4-bot soak finishes (needs D1).

**D: bots**
- D1. Easy + Medium + driver. Done: bot games end on every map, no refused intents.
- D2. Hard. Done: beats Easy ≥70% of 50 seeded 2-player honeycomb games.

**E: UI**
- E1 ‖ board.js. Done: debug harness shows every map legibly at 375 px and 1440 px.
- E2 ‖ cards.js, howto.js.
- E3. ui.js + main.js: lobby, settings (read-only for guests), seats, pass & play with curtain, game screen, payment chooser. Done: full pass-and-play and vs-bots games playable.
- E4. Online: hostSync pub/priv, spectators, timer, reconnect. Done: two browser profiles play; guest reload restores hand; spectator sees no hands; host reload resumes.

**F: ship**
- F1. sw.js lists. Done: bots game runs offline after first load.
- F2. README + Pages setting. Done: live URL loads; forbidden-term grep empty.

## 6. Open decisions

1. Ferries/tunnels: recommend leaving out of v1.
2. Map fidelity: our own stylised layouts, not traced from any commercial board.
3. Player cap: 5 on geography maps, 4 on geometric ones?
4. `hideScores`: cosmetic only. Acceptable?
