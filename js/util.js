// ============================================================================
// util.js — Small helpers shared across modules. No game logic here.
// All storage keys are prefixed 'waybill.' so this app never collides with the
// sister games served from neighbouring paths on the same origin.
// ============================================================================

// Unambiguous alphabet: no O/0, I/1, so a code read aloud across a room can't
// be mistyped.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 4;

export function generateRoomCode() {
  let code = '';
  const arr = new Uint32Array(CODE_LENGTH);
  (globalThis.crypto || window.crypto).getRandomValues(arr);
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[arr[i] % CODE_ALPHABET.length];
  return code;
}

/** Uppercase, keep only alphabet characters. Look-alikes are dropped, not guessed. */
export function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return [...raw.toUpperCase()].filter((ch) => CODE_ALPHABET.includes(ch)).join('').slice(0, CODE_LENGTH);
}

// --- Invite links ----------------------------------------------------------
// Opening an invite PRE-FILLS the join form; it never auto-joins.
export function inviteUrl(code) {
  return location.origin + location.pathname + '?room=' + normalizeCode(code);
}

export function readRoomParam() {
  try {
    const code = normalizeCode(new URLSearchParams(location.search).get('room') || '');
    return code.length === CODE_LENGTH ? code : '';
  } catch (_) { return ''; }
}

// --- Clipboard ------------------------------------------------------------
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* fall through to legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (_) { return false; }
}

// --- Lightweight persistence ----------------------------------------------
const NAME_KEY = 'waybill.name';
const CODE_KEY = 'waybill.lastCode';

function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } }

export function loadName() { return lsGet(NAME_KEY) || ''; }
export function saveName(n) { if (n) lsSet(NAME_KEY, String(n).slice(0, 16)); }
export function loadCode() { return normalizeCode(lsGet(CODE_KEY) || ''); }
export function saveCode(c) { const n = normalizeCode(c); if (n.length === CODE_LENGTH) lsSet(CODE_KEY, n); }

// --- Device identity -------------------------------------------------------
// A random secret that identifies THIS TAB to whichever machine runs the game.
// A seat in progress is bound to it, not to the display name, so naming a seat
// cannot steal it. Never rendered, never logged, never put in a URL.
const CLIENT_KEY = 'waybill.clientId';
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
let volatileClientId = null;

function newClientId() {
  const bytes = new Uint8Array(16);
  (globalThis.crypto || window.crypto).getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function clientId() {
  try {
    const stored = sessionStorage.getItem(CLIENT_KEY);
    if (stored && CLIENT_ID_RE.test(stored)) return stored;
    const fresh = newClientId();
    sessionStorage.setItem(CLIENT_KEY, fresh);
    return fresh;
  } catch (_) {
    if (!volatileClientId) volatileClientId = newClientId();
    return volatileClientId;
  }
}

// --- Session resume --------------------------------------------------------
const SESSION_KEY = 'waybill.session';
const ENGINE_KEY = 'waybill.engine';
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

export function saveSession(s) {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...s, ts: Date.now() })); } catch (_) { /* ignore */ }
}
export function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.ts || Date.now() - s.ts > SESSION_TTL_MS) { clearSession(); return null; }
    return s;
  } catch (_) { return null; }
}
export function clearSession() {
  try { sessionStorage.removeItem(SESSION_KEY); sessionStorage.removeItem(ENGINE_KEY); } catch (_) { /* ignore */ }
}
export function saveEngineSnapshot(snap) {
  try { sessionStorage.setItem(ENGINE_KEY, JSON.stringify({ snap, ts: Date.now() })); } catch (_) { /* ignore */ }
}
export function loadEngineSnapshot() {
  try {
    const raw = sessionStorage.getItem(ENGINE_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || !o.ts || Date.now() - o.ts > SESSION_TTL_MS) return null;
    return o.snap;
  } catch (_) { return null; }
}

// --- DOM helpers -----------------------------------------------------------
// `on*` keys become listeners; `class`/`html`/`style` are special-cased; false,
// null and undefined attributes are dropped so `{ disabled: cond }` works.
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'style') node.setAttribute('style', v);
    else if (k === 'value' && (tag === 'input' || tag === 'textarea')) node.value = v;
    else if (k === 'checked') node.checked = !!v;
    else if (k.startsWith('on') && typeof v === 'function') {
      const ev = k.slice(2).toLowerCase();
      node.addEventListener(ev, v);
      (node.__on || (node.__on = {}))[ev] = v;
    }
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

// --- In-place patching ------------------------------------------------------
// Screens are built as fresh DOM every render, then PATCHED into the live tree so
// that focused inputs, scroll positions, and scroll positions survive. `data-keep` elements keep their children untouched;
// `data-k` differing between two nodes forces a replace (used for screen changes).
function syncHandlers(o, n) {
  const oh = o.__on || {}, nh = n.__on || {};
  for (const ev of Object.keys(oh)) if (oh[ev] !== nh[ev]) o.removeEventListener(ev, oh[ev]);
  for (const ev of Object.keys(nh)) if (oh[ev] !== nh[ev]) o.addEventListener(ev, nh[ev]);
  o.__on = nh;
}

function syncAttrs(o, n) {
  for (const a of [...o.attributes]) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
  for (const a of [...n.attributes]) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
}

function morph(o, n) {
  syncAttrs(o, n);
  syncHandlers(o, n);
  const tag = o.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    if (o.type === 'checkbox') o.checked = n.checked;
    else if (document.activeElement !== o && o.value !== n.value) o.value = n.value;
    return;
  }
  if (tag === 'SELECT') return;
  if (o.hasAttribute('data-keep')) return;
  const oc = [...o.childNodes], nc = [...n.childNodes];
  for (let i = 0; i < nc.length; i++) {
    const a = oc[i], b = nc[i];
    if (!a) o.appendChild(b);
    else if (a.nodeType === 3 && b.nodeType === 3) { if (a.data !== b.data) a.data = b.data; }
    else if (a.nodeType === 1 && b.nodeType === 1 && a.tagName === b.tagName
      && a.getAttribute('data-k') === b.getAttribute('data-k') && a.id === b.id) morph(a, b);
    else o.replaceChild(b, a);
  }
  for (let i = oc.length - 1; i >= nc.length; i--) o.removeChild(oc[i]);
}

export function patch(root, nodes) {
  const holder = root.cloneNode(false);
  for (const n of nodes) if (n) holder.appendChild(n);
  morph(root, holder);
}

// --- Focus preservation across a full re-render ----------------------------
export function captureFocus() {
  const a = document.activeElement;
  if (!a || !a.id || !(a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) return null;
  let s = null, e = null;
  try { s = a.selectionStart; e = a.selectionEnd; } catch (_) { /* some input types throw */ }
  return { id: a.id, s, e };
}
export function restoreFocus(f) {
  if (!f) return;
  const n = document.getElementById(f.id);
  if (!n) return;
  try { n.focus({ preventScroll: true }); if (f.s != null) n.setSelectionRange(f.s, f.e); } catch (_) { /* ignore */ }
}
