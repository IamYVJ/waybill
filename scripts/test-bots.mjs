// ============================================================================
// test-bots.mjs — Bot-vs-bot games. `node scripts/test-bots.mjs` (fast) /
// `--full` (every map x level x player count x more seeds).
//
// Checks: every game reaches 'over' within a move cap, no bot intent is ever
// refused, and (D2) Hard beats Easy in at least 70% of 50 seeded 2-player
// honeycomb games, seats swapped for fairness.
// ============================================================================

import { MAPS } from '../js/maps/index.js';
import { GameEngine, PHASES } from '../js/state.js';
import { applyGameIntent } from '../js/intents.js';
import { chooseIntent } from '../js/bot.js';
import { BOT_LEVELS, mulberry32 } from '../js/rules.js';

const FULL = process.argv.includes('--full') || process.env.TEST_FULL === '1';
const LEVELS = BOT_LEVELS.map((l) => l.id);
const MOVE_CAP = 6000;

let failures = 0;
function fail(msg) { failures++; console.error('  x FAIL:', msg); }

/** Plays one game to the end. levels[i] is seat i's bot level. Returns { engine, moves, refused }. */
export function playGame({ map, levels, seed, settings = {} }) {
  let clock = 1_000_000;
  const e = new GameEngine({ seed, now: () => clock });
  levels.forEach((lv) => e.addBot(lv));
  const r0 = e.setSettings({ map, ...settings });
  if (!r0.ok) throw new Error(`setSettings: ${r0.error}`);
  const r1 = e.startGame();
  if (!r1.ok) throw new Error(`startGame: ${r1.error}`);
  const rng = mulberry32(seed ^ 0x9e3779b9);
  const refused = [];
  let moves = 0;
  while (e.phase !== PHASES.OVER && moves < MOVE_CAP) {
    const actors = e.currentActors();
    if (!actors.length) { refused.push('no actors'); break; }
    let progressed = false;
    for (const id of actors) {
      const p = e.playerById(id);
      const pub = e.publicState();
      const priv = e.privateStateFor(id);
      const frozenPub = JSON.stringify(pub), frozenPriv = JSON.stringify(priv);
      const intent = chooseIntent(pub, priv, e.map, p.botLevel, rng);
      if (JSON.stringify(pub) !== frozenPub || JSON.stringify(priv) !== frozenPriv) refused.push('chooser mutated its input');
      if (!intent) { refused.push(`null intent for ${p.botLevel} in ${e.phase}`); continue; }
      const { result } = applyGameIntent(e, id, intent);
      moves++;
      if (!result || !result.ok) { refused.push(`${intent.type} refused: ${result && result.error}`); continue; }
      progressed = true;
      break; // actors changed; recompute
    }
    if (!progressed) break;
  }
  return { engine: e, moves, refused };
}

function check(label, opts) {
  const t = Date.now();
  let res;
  try { res = playGame(opts); } catch (err) { fail(`${label}: threw ${err.stack || err}`); return null; }
  const { engine, moves, refused } = res;
  if (refused.length) fail(`${label}: ${refused.length} problem(s), first: ${refused[0]}`);
  else if (engine.phase !== PHASES.OVER) fail(`${label}: not over after ${moves} moves (phase ${engine.phase})`);
  return { ms: Date.now() - t, moves, engine };
}

function main() {
// --- 1. Matrix -------------------------------------------------------------
console.log(`mode: ${FULL ? 'full' : 'fast (pass --full for the big matrix)'}`);
console.log('\n- bot games run to the end on every map, level and player count');
let games = 0;
const t0 = Date.now();
for (const m of Object.values(MAPS)) {
  const counts = FULL ? Array.from({ length: m.players.max - m.players.min + 1 }, (_, i) => m.players.min + i) : [m.players.min, m.players.max];
  const seeds = FULL ? [1, 2, 3] : [1];
  let worst = 0;
  for (const n of counts) {
    for (const lv of LEVELS) {
      for (const seed of seeds) {
        const r = check(`${m.id} n=${n} ${lv} seed=${seed}`, { map: m.id, levels: Array(n).fill(lv), seed });
        games++;
        if (r) worst = Math.max(worst, r.ms);
      }
    }
    // Mixed table: one of each level, rotating.
    const mixed = Array.from({ length: n }, (_, i) => LEVELS[i % LEVELS.length]);
    for (const seed of seeds) { check(`${m.id} n=${n} mixed seed=${seed}`, { map: m.id, levels: mixed, seed: seed + 100 }); games++; }
  }
  console.log(`  ${m.id.padEnd(10)} ok (slowest game ${worst} ms)`);
}
console.log(`  ${games} games in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// --- 2. D2: Hard vs Easy ---------------------------------------------------
console.log('\n- Hard beats Easy (2-player honeycomb, 50 seeded games, seats swapped)');
{
  const N = 50;
  let hardWins = 0, easyWins = 0, ties = 0, hardPts = 0, easyPts = 0;
  for (let i = 0; i < N; i++) {
    const hardSeat = i % 2;
    const levels = hardSeat === 0 ? ['hard', 'easy'] : ['easy', 'hard'];
    const r = check(`hard-vs-easy ${i}`, { map: 'honeycomb', levels, seed: 1000 + i });
    if (!r) continue;
    const fin = r.engine.final;
    const hardId = r.engine.players[hardSeat].id;
    const hs = fin.standings.find((s) => s.id === hardId);
    const es = fin.standings.find((s) => s.id !== hardId);
    hardPts += hs.total; easyPts += es.total;
    if (fin.shared) ties++;
    else if (fin.winners[0] === hardId) hardWins++;
    else easyWins++;
  }
  const rate = (hardWins + ties / 2) / N;
  console.log(`  Hard ${hardWins}  Easy ${easyWins}  ties ${ties}  -> Hard win rate ${(rate * 100).toFixed(0)}% (ties half); avg score Hard ${(hardPts / N).toFixed(1)} vs Easy ${(easyPts / N).toFixed(1)}`);
  if (rate < 0.7) fail(`Hard win rate ${(rate * 100).toFixed(0)}% is below 70%`);
}

if (FULL) {
  console.log('\n- Medium vs Easy and Hard vs Medium (informational, 2-player honeycomb, 50 games)');
  for (const [a, b] of [['medium', 'easy'], ['hard', 'medium']]) {
    let w = 0, t = 0;
    for (let i = 0; i < 50; i++) {
      const seat = i % 2;
      const r = playGame({ map: 'honeycomb', levels: seat === 0 ? [a, b] : [b, a], seed: 2000 + i });
      const f = r.engine.final;
      if (!f) continue;
      if (f.shared) t++; else if (f.winners[0] === r.engine.players[seat].id) w++;
    }
    console.log(`  ${a} vs ${b}: ${a} wins ${w}/50, ties ${t}`);
  }
}

console.log(failures ? `\n${failures} FAILED` : '\nAll bot tests passed.');
process.exit(failures ? 1 : 0);
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
