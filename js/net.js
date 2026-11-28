// ============================================================================
// net.js — The peer-to-peer transport (Waybill). PeerJS/WebRTC, host-authoritative star.
//
// Architecture: HOST-AUTHORITATIVE STAR.
//   - The host creates a Peer whose ID is derived from the room code, so a
//     joiner can reconstruct the host's Peer ID from the code alone — no
//     discovery service required.
//   - Every joiner opens a single DataConnection to the host. Joiners never talk
//     to each other. The host validates every intent and sends each player the
//     public state. Waybill has HIDDEN information (hands and waybills), so
//     each guest gets its own projection: `pub` plus that player's own `priv`;
//     spectators get `pub` only. Never broadcast one shared frame.
//
// ----------------------------------------------------------------------------
// SIGNALING / OFFLINE NOTE (read this):
//   PeerJS needs a "broker" (signaling server) ONCE to perform the WebRTC
//   handshake. After that, game traffic goes device to device (see NAT TRAVERSAL
//   below for the case where it can't). The default broker is PeerJS's free public
//   cloud, which needs the internet to be reachable for that initial handshake —
//   even though the cached PWA shell loads offline. A room code is therefore an
//   address on a PUBLIC broker, not a LAN-local one: peerIdForCode() is derivable
//   by anybody.
//
//   FOR FULLY-OFFLINE LAN PLAY: run your own PeerServer on the LAN, e.g.
//       npx peer --port 9000 --key peerjs --path /myapp
//   then point BROKER_CONFIG at it:
//       export const BROKER_CONFIG = {
//         host: '192.168.1.50', port: 9000, path: '/myapp', key: 'peerjs',
//         secure: false,
//       };
//   Every device must use the SAME broker config to find each other.
//
// ----------------------------------------------------------------------------
// NAT TRAVERSAL — WHAT ACTUALLY HAPPENS:
//   `opts` below carries no `config`, so PeerJS's DEFAULT iceServers apply. In the
//   pinned 1.5.4 bundle those are Google's STUN plus TWO PUBLIC TURN RELAYS
//   (turn:eu-0 / us-0.turn.peerjs.com, with the credentials 'peerjs'/'peerjsp'
//   baked into the library and shared with every PeerJS app on the internet).
//
//   So this is NOT LAN-only, and it never was. STUN hole punching connects two
//   ordinary home routers on different ISPs, and when it fails WebRTC falls back
//   to relaying through peerjs.com. Keeping the default is a deliberate choice —
//   connectivity for people not in the same building — with three consequences
//   that the rest of the code has to be honest about:
//     1. A room is reachable from anywhere by anyone holding the code. That is why
//        a seat mid-game belongs to a clientId and not a display name (state.js),
//        and why the browser host applies the same guards as the server
//        (js/guards.js) rather than trusting whoever connects.
//     2. Cross-network ICE shows each player's public IP to the others. Server
//        mode is the answer for anyone who minds; it uses no WebRTC at all.
//     3. A relayed game depends on somebody else's infrastructure staying up.
//        The DataChannel is DTLS-encrypted end to end, so the relay forwards
//        ciphertext it cannot read — availability is the exposure here, not
//        confidentiality.
//
//   To make this LAN-only, pass `config: { iceServers: [] }` in newPeer(): with no
//   STUN and no relay only host candidates are gathered, and mDNS candidates
//   resolve on the local link alone.
//
//   Connections still fail: symmetric NAT plus a relay that is blocked or
//   unreachable, "client isolation" guest Wi-Fi, and some corporate networks give
//   up with no error from either side — the broker says the host exists, and then
//   the data channel never comes up. That silence is why joinHost callers need
//   their own timeout.
// ============================================================================

import { decodePeerFrame, TokenBucket, MAX_CONNECTIONS, MAX_FRAME_BYTES } from './guards.js';
import { normalizeCode } from './util.js';

// Set to null to use PeerJS's default public cloud broker. Replace with an
// object (see note above) to self-host signaling for offline LAN play.
export const BROKER_CONFIG = null;

// Bumping this retires every room code in flight, which is exactly what you
// want if the wire format ever changes incompatibly: an old tab dialling a new
// host simply fails to find it, rather than connecting and desynchronising.
export const PEER_PREFIX = 'waybill-v1-';

export function peerIdForCode(code) {
  return PEER_PREFIX + normalizeCode(code);
}

export function codeFromPeerId(id) {
  if (typeof id !== 'string' || !id.startsWith(PEER_PREFIX)) return '';
  return normalizeCode(id.slice(PEER_PREFIX.length));
}

// --- Timings ---------------------------------------------------------------
//
// NOTHING HERE IS TIGHT, on purpose. The lesson that produced these numbers:
// the first connection of a session pays a cold TLS handshake to the broker
// and measured ~4.6s against 0.8-1.2s once warm, so a 4-second budget failed
// the very first attempt every single time and reported a perfectly healthy
// broker as dead. Every budget below is at least ten seconds, and everything
// that can be retried is retried before anything is declared lost.

/** How long a guest waits for the host to answer before giving up. Covers the
 *  cold handshake, the broker lookup and ICE negotiation with room to spare. */
const JOIN_TIMEOUT = 12000;

/** Broker socket drops. The broker is only needed for introductions — an
 *  established DataConnection keeps working without it — so these retries are
 *  about being able to accept NEW guests, not about the game in progress. */
const BROKER_RETRIES = 5;

/** A guest whose data channel closed re-dials this many times. Same backoff,
 *  so roughly 31 seconds of trying before it reports the host gone. */
const RECONNECT_TRIES = 6;

// Exponential with a ceiling: fast enough that a blip recovers before anyone
// notices, slow enough that a genuinely dead broker is not hammered.
function backoffFor(tries) {
  return Math.min(1000 * 2 ** tries, 8000);
}

/** Frames refused by the rate limiter before the connection is closed. A human
 *  cannot produce this many; something that does is not playing Waybill. */
const MAX_REFUSED_FRAMES = 120;

// --- Error classification --------------------------------------------------

// Errors where retrying is pointless: the environment or the id is wrong, and
// it will still be wrong in eight seconds. Everything NOT in here is treated
// as transient and retried.
const UNRECOVERABLE = new Set([
  'browser-incompatible',
  'invalid-id',
  'invalid-key',
  'unavailable-id',
  'ssl-unavailable',
]);

export function isFatalPeerError(err) {
  return !!(err && UNRECOVERABLE.has(err.type));
}

// PeerJS error messages are written for developers. These are written for
// someone who just wanted to play a game with a friend.
export function describePeerError(err) {
  const type = err && err.type;
  switch (type) {
    case 'peer-unavailable':
      return 'No game found with that code. Check the letters, or ask for a fresh one.';
    case 'unavailable-id':
      return 'That code is already in use. Start a new game to get another.';
    case 'browser-incompatible':
      return 'This browser cannot do peer-to-peer. Try Chrome, Edge, Firefox or Safari.';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return 'Lost touch with the matchmaking server. Reconnecting…';
    case 'webrtc':
    case 'disconnected':
      return 'The connection dropped. Trying again…';
    case 'ssl-unavailable':
      return 'This page must be served over HTTPS for peer-to-peer to work.';
    default:
      return 'Something went wrong with the connection.';
  }
}

// --- Shared plumbing -------------------------------------------------------

function requirePeer() {
  // PeerJS arrives as a plain <script> tag in index.html, NOT as an npm
  // dependency and NOT as a module import — this project has a zero-dependency
  // package.json and no build step. If the CDN is blocked or the user is
  // offline on a cold load, window.Peer is simply absent, and that is a
  // perfectly ordinary thing that has to produce a readable message rather
  // than a ReferenceError halfway through a click handler.
  const Peer = globalThis.Peer;
  if (typeof Peer !== 'function') {
    throw new Error('Peer-to-peer support failed to load. Check your connection and reload.');
  }
  return Peer;
}

// Every outbound send is wrapped. A DataConnection can close between the check
// and the call, and `send` on a dead channel throws — which would otherwise
// take down the render loop that called it.
function trySend(conn, msg) {
  if (!conn || !conn.open) return false;
  try {
    conn.send(JSON.stringify(msg));
    return true;
  } catch (_) {
    return false;
  }
}

// The broker is the introduction service, not the game. Losing it does NOT
// interrupt a connection that is already established, so this recovers quietly
// in the background and only tells the caller when it has given up for good.
function attachBrokerRecovery(peer, handlers) {
  let tries = 0;
  let timer = null;

  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    handlers.onBrokerDown && handlers.onBrokerDown();
    if (tries >= BROKER_RETRIES) {
      handlers.onBrokerLost && handlers.onBrokerLost();
      return;
    }
    const delay = backoffFor(tries);
    tries++;
    timer = setTimeout(() => {
      if (peer.destroyed || !peer.disconnected) return;
      try { peer.reconnect(); } catch (_) { /* the 'error' handler reports it */ }
    }, delay);
  });

  peer.on('open', () => {
    // Reaching 'open' again means the reconnect worked, so the budget resets —
    // otherwise a long session with five separate blips would exhaust it.
    if (tries > 0) handlers.onBrokerUp && handlers.onBrokerUp();
    tries = 0;
  });

  return () => { if (timer !== null) clearTimeout(timer); };
}

// --- Host ------------------------------------------------------------------

/**
 * Opens a room. The peer id is derived from `code`, so the caller must have
 * generated the code already — there is nothing to look up.
 *
 * handlers:
 *   onOpen(code)              the room is live and reachable
 *   onConnect(connId)         a guest's data channel opened
 *   onData(connId, msg)       a validated, rate-limited frame arrived
 *   onDisconnect(connId)      a guest's channel closed
 *   onFull(connId)            a guest was turned away at the connection cap
 *   onBrokerDown/Up/Lost()    matchmaking socket state
 *   onError(err)              a PeerJS error; check isFatalPeerError
 *
 * Returns { peer, connections, sendTo, broadcast, dropConnection, destroy }.
 */
export function createHost(code, handlers = {}) {
  const Peer = requirePeer();
  const peer = new Peer(peerIdForCode(code), BROKER_CONFIG || undefined);
  const connections = new Map();   // connId -> { conn, bucket, refused }
  const stopRecovery = attachBrokerRecovery(peer, handlers);

  peer.on('open', () => { handlers.onOpen && handlers.onOpen(code); });

  peer.on('connection', (conn) => {
    // The cap is checked on ARRIVAL, before any listener is attached, so a
    // flood costs one close() each rather than a growing map of live channels.
    // It is deliberately larger than the four seats this game has: a player
    // reloading mid-game is briefly present twice, and refusing them their own
    // seat back would be a worse bug than holding a spare slot.
    // A re-dial from a peer id we already hold REPLACES its entry rather than
    // adding one, so it must not be counted against the cap: refusing a player
    // their own seat back is exactly what the allowance above exists to avoid.
    if (!connections.has(conn.peer) && connections.size >= MAX_CONNECTIONS) {
      handlers.onFull && handlers.onFull(conn.peer);
      // Tell them why before hanging up. This one IS answered, unlike a
      // malformed frame: a guest at the cap is almost certainly a real person
      // who deserves better than a silent failure.
      conn.on('open', () => {
        trySend(conn, { type: 'refused', reason: 'full' });
        setTimeout(() => { try { conn.close(); } catch (_) { /* already gone */ } }, 250);
      });
      return;
    }

    const connId = conn.peer;
    const entry = { conn, bucket: new TokenBucket(), refused: 0 };
    // The same guest dialling again (a reload, or joinHost retrying with the
    // one Peer object it reuses) arrives under an id we already hold. Swap the
    // entry in FIRST, then hang up the old channel: its close event may fire
    // synchronously or minutes late, and either way the identity checks below
    // see it is no longer current. onDisconnect is deliberately NOT fired for
    // it — it is the same player on a fresh channel, and the app's hello path
    // re-seats them; reporting them gone would mark them away and stop
    // broadcasts reaching the live connection.
    const previous = connections.get(connId);
    connections.set(connId, entry);
    if (previous) {
      try { previous.conn.close(); } catch (_) { /* already gone */ }
    }
    const isCurrent = () => connections.get(connId) === entry;

    conn.on('open', () => {
      if (!isCurrent()) return;
      handlers.onConnect && handlers.onConnect(connId);
    });

    conn.on('data', (raw) => {
      // A superseded channel can still deliver frames before it finishes closing.
      if (!isCurrent()) return;
      const msg = decodePeerFrame(raw, { maxBytes: MAX_FRAME_BYTES });
      // Silence is the right answer to junk. An error reply is a free oracle
      // for anyone probing what this endpoint accepts.
      if (!msg) return;

      if (!entry.bucket.take(Date.now())) {
        entry.refused++;
        if (entry.refused >= MAX_REFUSED_FRAMES) dropConnection(connId);
        return;
      }

      handlers.onData && handlers.onData(connId, msg);
    });

    const close = () => {
      // Only the CURRENT channel for this id may report a disconnect; a stale
      // one closing late must not evict its replacement.
      if (!isCurrent()) return;
      connections.delete(connId);
      handlers.onDisconnect && handlers.onDisconnect(connId);
    };
    conn.on('close', close);
    // A channel that errors is finished even if 'close' never fires, which it
    // sometimes does not on an abrupt network drop.
    conn.on('error', close);
  });

  peer.on('error', (err) => { handlers.onError && handlers.onError(err); });

  function sendTo(connId, msg) {
    const entry = connections.get(connId);
    return entry ? trySend(entry.conn, msg) : false;
  }

  function broadcast(msg) {
    // One serialisation per connection rather than one shared string, because
    // trySend owns the stringify. With a few dozen peers that is not a cost
    // worth optimising, and it keeps the send path single.
    for (const entry of connections.values()) trySend(entry.conn, msg);
  }

  function dropConnection(connId) {
    const entry = connections.get(connId);
    if (!entry) return;
    connections.delete(connId);
    try { entry.conn.close(); } catch (_) { /* already gone */ }
    handlers.onDisconnect && handlers.onDisconnect(connId);
  }

  function destroy() {
    stopRecovery();
    connections.clear();
    try { peer.destroy(); } catch (_) { /* nothing to do */ }
  }

  return { peer, connections, sendTo, broadcast, dropConnection, destroy };
}

// --- Guest -----------------------------------------------------------------

/**
 * Dials the host for `code`. The guest's own peer id is left unset so the
 * broker assigns a random one — only the HOST's id has to be predictable.
 *
 * handlers:
 *   onOpen(conn)              the data channel is live
 *   onData(msg)               a validated, rate-limited frame arrived
 *   onClose()                 the channel closed for good, after retries
 *   onRetry(attempt)          a re-dial is under way
 *   onBrokerDown/Up/Lost()    matchmaking socket state
 *   onError(err)              a PeerJS error; check isFatalPeerError
 *
 * Returns { peer, send, isOpen, destroy }.
 */
export function joinHost(code, handlers = {}) {
  const Peer = requirePeer();
  const hostId = peerIdForCode(code);
  const peer = new Peer(undefined, BROKER_CONFIG || undefined);
  const stopRecovery = attachBrokerRecovery(peer, handlers);
  // The guest rate-limits the HOST too. Not because the host is expected to
  // misbehave, but because "the host" is whatever answered that peer id, and
  // this side has no way to verify it is the tab the code was meant for.
  const bucket = new TokenBucket();

  let conn = null;
  let tries = 0;
  let timer = null;
  let dead = false;
  let everConnected = false;
  // Which dial attempt is the live one. A dial that times out leaves a
  // DataConnection that can still fire events minutes later, and without this
  // a stale attempt finishing late would tear down the channel that replaced
  // it — a reconnect that appears to succeed and then instantly drops.
  let generation = 0;

  peer.on('open', () => {
    // Guard against a SECOND dial. attachBrokerRecovery calls peer.reconnect()
    // on a broker blip, which fires 'open' again — and without this the guest
    // would open a duplicate channel to a host that already has it seated.
    if (conn || dead || timer !== null) return;
    dial();
  });

  peer.on('error', (err) => {
    handlers.onError && handlers.onError(err);
    if (isFatalPeerError(err)) { finish(); return; }

    if (err && err.type === 'peer-unavailable') {
      // The broker saying "nobody is listening on that id". Two very
      // different situations, told apart by whether we ever got in:
      //
      //   never connected — the code is wrong or the room is closed. Say so
      //     now; grinding through six retries to report a typo is worse.
      //   previously connected — the host is mid-reload and its peer id is
      //     briefly gone. This is exactly the gap the retry budget is for,
      //     and giving up here is what would turn a host's refresh into a
      //     dead game for the guest.
      if (!everConnected) { finish(); return; }
      // A connect to an id that was never found does not reliably emit
      // 'close' on the DataConnection, so the retry has to be kicked here.
      retry();
    }
  });

  function dial() {
    const myGen = ++generation;
    const pending = peer.connect(hostId, { reliable: true });
    if (!pending) { retry(); return; }

    // PeerJS does not time out a connect that never negotiates — it simply
    // never fires anything — so the deadline has to be imposed from out here.
    const deadline = setTimeout(() => {
      if (myGen !== generation) return;
      try { pending.close(); } catch (_) { /* nothing to do */ }
      retry();
    }, JOIN_TIMEOUT);

    pending.on('open', () => {
      clearTimeout(deadline);
      if (dead || myGen !== generation) {
        try { pending.close(); } catch (_) { /* nothing to do */ }
        return;
      }
      conn = pending;
      everConnected = true;
      tries = 0;   // a successful dial refills the retry budget
      handlers.onOpen && handlers.onOpen(conn);
    });

    pending.on('data', (raw) => {
      const msg = decodePeerFrame(raw, { maxBytes: MAX_FRAME_BYTES });
      if (!msg) return;
      if (!bucket.take(Date.now())) return;
      handlers.onData && handlers.onData(msg);
    });

    const lost = () => {
      clearTimeout(deadline);
      if (myGen !== generation) return;
      if (conn === pending) conn = null;
      retry();
    };
    pending.on('close', lost);
    pending.on('error', lost);
  }

  function retry() {
    // One re-dial in flight at a time. Several things can report the same
    // failure — the deadline, the connection's close, the peer's error — and
    // each must not buy its own attempt out of a shared budget.
    if (dead || timer !== null) return;
    if (tries >= RECONNECT_TRIES) { finish(); return; }
    const delay = backoffFor(tries);
    tries++;
    handlers.onRetry && handlers.onRetry(tries);
    timer = setTimeout(() => {
      timer = null;
      if (dead || peer.destroyed) return;
      dial();
    }, delay);
  }

  function finish() {
    if (dead) return;
    dead = true;
    if (timer !== null) clearTimeout(timer);
    handlers.onClose && handlers.onClose();
  }

  function destroy() {
    // Set first: destroying the peer fires 'close' on the open channel, and
    // without this the guest would announce a lost host on its way out of a
    // room it chose to leave.
    dead = true;
    if (timer !== null) clearTimeout(timer);
    stopRecovery();
    conn = null;
    try { peer.destroy(); } catch (_) { /* nothing to do */ }
  }

  return {
    peer,
    send(msg) { return trySend(conn, msg); },
    isOpen() { return !!(conn && conn.open); },
    destroy,
  };
}
