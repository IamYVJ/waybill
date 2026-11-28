// Page chrome outside the game: GoatCounter visitor count + "clear cache & reload".
// Every failure path is silent; nothing here can affect gameplay. Not part of main.js's
// import graph, so the reset button still works when a half-applied cache breaks main.js.

function showVisitorCount() {
  const box = document.querySelector('.visitor-counter');
  const out = document.getElementById('visitor-count');
  if (!box || !out) return;

  // The host comes from the beacon tag, so the site code lives in exactly one place.
  const tag = document.querySelector('script[data-goatcounter]');
  const endpoint = tag && tag.dataset.goatcounter;
  if (!endpoint) return;

  // Per-path, never /counter/TOTAL.json: the GoatCounter site is shared across projects.
  // There is no <link rel="canonical">, so count.js files views under pathname + search.
  // This deliberately queries pathname only (a visitor arriving with ?room= or tracking
  // params is still shown the clean path's total), with a trailing index.html folded into
  // the directory path so /waybill/index.html shows the same number as /waybill/.
  // The app never changes pathname (it only strips ?room= via replaceState), so a live read is safe.
  const path = window.location.pathname.replace(/index\.html$/, '');

  // A FIXED date before the first pageview: all-time either way, but a distinct cache key
  // that sidesteps a 404 GoatCounter cached before any data existed. Never a rolling period.
  const START = '2026-01-01';

  fetch(`${endpoint.replace(/\/count$/, '')}/counter/${encodeURIComponent(path)}.json?start=${START}`)
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error('bad status'))))
    .then((data) => {
      // `count` arrives pre-formatted ("1,234"); render as-is.
      if (data && data.count != null) {
        out.textContent = String(data.count);
        box.hidden = false;
      }
    })
    .catch(() => { /* decorative: stay hidden on adblock, offline or a disabled counter */ });
}

function wireCacheReset() {
  const btn = document.getElementById('clear-cache');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Clearing…';

    // Cache Storage and the service worker ONLY. Never localStorage or sessionStorage:
    //   sessionStorage 'waybill.engine'   the host's (or a pass & play / bot game's) full game
    //                                     snapshot. Unrecoverable: the game in progress is gone.
    //   sessionStorage 'waybill.clientId' this tab's seat identity. The host binds a seat to it and
    //                                     will not re-issue it, so a guest could not reclaim their seat.
    //   sessionStorage 'waybill.session'  the in-progress session (mode, role, room) used to auto-resume.
    //   localStorage   'waybill.name'     the saved display name.
    //   localStorage   'waybill.lastCode' the last room code typed.
    try {
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      // Drop the worker too, so the reload comes off the network; main.js re-registers a clean one.
      if (navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    } catch (_) {
      // A partial clear is still worth reloading after.
    }

    // Plain reload, no cache-busting query: count.js files views under pathname + search,
    // so a ?v=… would log every reset as a new page.
    window.location.reload();
  });
}

showVisitorCount();
wireCacheReset();
