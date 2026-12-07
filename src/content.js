// Quick Rate for Letterboxd — the deck.
// Runs on letterboxd.com, so every request goes out as the signed-in user,
// exactly as if they had clicked the buttons on the site themselves.
(() => {
  'use strict';
  if (window.__quickrateLoaded) return;
  window.__quickrateLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const SKIP_KEY = 'skips';            // { uid: timestamp }
  const RECS_KEY = 'recs';             // { user, at, list: [{uid, slug, label, score}] }
  const SKIP_RETURN_MS = 30 * 864e5;   // skipped films come back after 30 days
  const RECS_TTL_MS = 12 * 36e5;       // rebuild recommendations twice a day
  const MAX_FAVOURITES = 40;
  const MAX_EMPTY_PAGES = 40;

  // ---------- Letterboxd calls (same endpoints the site's own scripts use) ----------
  let csrf = '';

  function lbFetch(path, opts = {}) {
    const url = new URL(path, location.origin).href;
    const o = { credentials: 'include', ...opts };
    // Firefox: content-script fetch runs with the extension's identity, so use the page's.
    if (typeof content !== 'undefined' && content && content.fetch && typeof cloneInto === 'function') {
      return content.fetch(url, cloneInto(o, content));
    }
    return fetch(url, o);
  }

  async function postForm(path, fields) {
    const body = Object.entries(fields)
      .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => encodeURIComponent(k) + '=' + encodeURIComponent(x)))
      .join('&');
    const r = await lbFetch(path, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
    });
    let json = null;
    try { json = await r.json(); } catch (e) { /* not JSON */ }
    if (json && typeof json.csrf === 'string' && json.csrf) csrf = json.csrf;
    if (!r.ok || (json && json.result === false)) {
      const msg = json && Array.isArray(json.messages) && json.messages.length ? String(json.messages[0]) : `Letterboxd said ${r.status}`;
      throw new Error(msg);
    }
    return json;
  }

  async function getJSON(path) {
    const r = await lbFetch(path, { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const json = await r.json();
    if (json && typeof json.csrf === 'string' && json.csrf) csrf = json.csrf;
    return json;
  }

  async function getDoc(path) {
    const r = await lbFetch(path);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return new DOMParser().parseFromString(await r.text(), 'text/html');
  }

  // Every film poster on a Letterboxd page carries its slug and "film:<id>".
  function filmsIn(doc) {
    const out = [];
    const seen = new Set();
    for (const el of doc.querySelectorAll('[data-item-slug][data-postered-identifier]')) {
      let uid = null;
      try { uid = JSON.parse(el.getAttribute('data-postered-identifier')).uid; } catch (e) { /* skip */ }
      const slug = el.getAttribute('data-item-slug');
      if (!uid || !/^film:\d+$/.test(uid) || !slug || seen.has(uid)) continue;
      seen.add(uid);
      out.push({ uid, slug, label: el.getAttribute('data-item-full-display-name') || el.getAttribute('data-item-name') || slug });
    }
    return out;
  }

  const popularPage = (n) => getDoc(`/csi/films/films-browser-list/popular/page/${n}/?esiAllowFilters=true`).then(filmsIn);

  // Your watched / rated / watchlisted status. No "watched" key back = not signed in.
  async function fetchStatus(uids) {
    const done = new Set();
    for (let i = 0; i < uids.length; i += 100) {
      const j = await postForm('/ajax/letterboxd-metadata/', { productions: uids.slice(i, i + 100) });
      if (!j || !Array.isArray(j.watched)) return null;
      for (const u of j.watched) done.add(u);
      for (const u of j.watchlisted || []) done.add(u);
      for (const r of j.ratings || []) if (r && r.uid) done.add(r.uid);
    }
    return done;
  }

  async function filmDetails(slug) {
    const [info, poster] = await Promise.all([
      getJSON(`/film/${encodeURIComponent(slug)}/json/`),
      getJSON(`/film/${encodeURIComponent(slug)}/poster/std/230/`).catch(() => null)
    ]);
    return { info, poster };
  }

  async function ensureCsrf() {
    if (!csrf) await getJSON('/film/the-lord-of-the-rings-the-fellowship-of-the-ring/json/').catch(() => {});
  }
  const rateFilm = async (film, n) => { await ensureCsrf(); return postForm(`/s/${film.uid}/rate/`, { rating: String(n), __csrf: csrf }); };
  const unwatchFilm = async (film) => postForm(`/s/${film.uid}/watch/`, { watched: 'false', __csrf: csrf });
  const watchlistAdd = async (film) => { await ensureCsrf(); return postForm(`/film/${film.slug}/add-to-watchlist/`, { __csrf: csrf }); };
  const watchlistRemove = async (film) => postForm(`/film/${film.slug}/remove-from-watchlist/`, { __csrf: csrf });

  // ---------- "For you": films your favourites point to ----------
  function signedInUser() {
    for (const s of document.scripts) {
      const m = /\busername:\s*["']([A-Za-z0-9_]+)["']/.exec(s.textContent || '');
      if (m) return m[1];
    }
    return null;
  }

  async function pool(items, n, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const k = i++; out[k] = await fn(items[k], k).catch(() => null); }
    }));
    return out;
  }

  async function buildRecommendations(user, progress) {
    let favs = filmsIn(await getDoc(`/${user}/films/rated/4.5-5/`));
    if (favs.length < 10) {
      const wider = await getDoc(`/${user}/films/rated/4-5/`).then(filmsIn).catch(() => []);
      if (wider.length > favs.length) favs = wider;
    }
    favs = favs.slice(0, MAX_FAVOURITES);
    if (!favs.length) return [];
    const favIds = new Set(favs.map((f) => f.uid));
    const scores = new Map();
    const add = (f, pts) => {
      if (favIds.has(f.uid)) return;
      const cur = scores.get(f.uid);
      if (cur) cur.score += pts; else scores.set(f.uid, { ...f, score: pts });
    };

    // 1. Films Letterboxd lists as similar to each favourite (earlier in the list = closer).
    let done = 0;
    const infos = await pool(favs, 4, async (fav) => {
      const [sim, info] = await Promise.all([getDoc(`/film/${fav.slug}/similar/`).then(filmsIn), getJSON(`/film/${fav.slug}/json/`).catch(() => null)]);
      sim.forEach((f, i) => add(f, 1 + 0.5 * (1 - i / sim.length)));
      progress(++done, favs.length);
      return info;
    });

    // 2. Other films by directors who made two or more of your favourites.
    const byDirector = new Map();
    infos.forEach((info, i) => {
      for (const d of (info && info.directors) || []) {
        if (!d || !d.name) continue;
        if (!byDirector.has(d.name)) byDirector.set(d.name, []);
        byDirector.get(d.name).push(favs[i]);
      }
    });
    const topDirectors = [...byDirector.values()].filter((v) => v.length >= 2).sort((a, b) => b.length - a.length).slice(0, 8);
    await pool(topDirectors, 3, async (favsBy) => {
      const page = await getDoc(`/film/${favsBy[0].slug}/`);
      const link = page.querySelector('a[href^="/director/"]');
      if (!link) return;
      const films = filmsIn(await getDoc(link.getAttribute('href')));
      films.forEach((f) => add(f, 1.5 * favsBy.length));
    });

    return [...scores.values()].sort((a, b) => b.score - a.score);
  }

  async function loadRecommendations(user, progress) {
    try {
      const c = (await api.storage.local.get(RECS_KEY))[RECS_KEY];
      if (c && c.user === user && Date.now() - c.at < RECS_TTL_MS && Array.isArray(c.list)) return c.list;
    } catch (e) { /* no cache */ }
    const list = await buildRecommendations(user, progress);
    try { await api.storage.local.set({ [RECS_KEY]: { user, at: Date.now(), list: list.slice(0, 1500) } }); } catch (e) { /* ignore */ }
    return list;
  }

  // ---------- skipped films (this browser only; they come back after 30 days) ----------
  let skips = {};
  async function loadSkips() {
    try {
      const s = await api.storage.local.get([SKIP_KEY, 'skipped']);
      skips = s[SKIP_KEY] || {};
      if (Array.isArray(s.skipped)) { for (const u of s.skipped) skips[u] = skips[u] || Date.now(); await api.storage.local.remove('skipped'); }
    } catch (e) { skips = {}; }
  }
  const isSkipped = (uid) => skips[uid] && Date.now() - skips[uid] < SKIP_RETURN_MS;
  async function saveSkips() {
    const now = Date.now();
    for (const [u, t] of Object.entries(skips)) if (now - t >= SKIP_RETURN_MS) delete skips[u];
    try { await api.storage.local.set({ [SKIP_KEY]: skips }); } catch (e) { /* ignore */ }
  }

  // ---------- deck state ----------
  const state = {
    queue: [], history: [], rated: 0, skipped: 0, watchlisted: 0,
    recs: null, recsPos: 0, page: 0,
    loading: false, exhausted: false, signedOut: false,
    current: null // { film, rating } once the top film has been rated
  };
  const detailCache = new Map();
  const details = (film) => {
    if (!detailCache.has(film.uid)) detailCache.set(film.uid, filmDetails(film.slug).catch(() => null));
    return detailCache.get(film.uid);
  };

  async function nextBatch() {
    // Recommendations first, then Letterboxd's popular list.
    if (state.recs && state.recsPos < state.recs.length) {
      const batch = state.recs.slice(state.recsPos, state.recsPos + 60);
      state.recsPos += batch.length;
      return batch;
    }
    state.page += 1;
    setStatus(state.queue.length ? '' : `Finding films you haven't logged… (popular page ${state.page})`);
    const films = await popularPage(state.page);
    if (!films.length) state.exhausted = true;
    return films;
  }

  async function topUp() {
    if (state.loading || state.exhausted || state.signedOut) return;
    state.loading = true;
    try {
      if (state.recs === null) {
        const user = signedInUser();
        state.recs = [];
        if (user) {
          setStatus('Looking at your favourite films…');
          state.recs = await loadRecommendations(user, (n, of) => setStatus(`Finding films for you… (${n} of ${of} favourites)`)).catch(() => []);
        }
      }
      let empty = 0;
      while (state.queue.length < 6 && empty < MAX_EMPTY_PAGES && !state.exhausted) {
        const films = await nextBatch();
        if (!films.length) break;
        const done = await fetchStatus(films.map((f) => f.uid));
        if (done === null) { state.signedOut = true; break; }
        const inQueue = new Set(state.queue.map((f) => f.uid));
        if (state.current) inQueue.add(state.current.film.uid);
        const seen = new Set(state.history.map((h) => h.film.uid));
        const fresh = films.filter((f) => !done.has(f.uid) && !isSkipped(f.uid) && !inQueue.has(f.uid) && !seen.has(f.uid));
        if (!fresh.length) empty += 1;
        state.queue.push(...fresh.map(({ uid, slug, label }) => ({ uid, slug, label })));
      }
    } catch (e) {
      setStatus("Couldn't reach Letterboxd. Check you're online and try again.");
    } finally {
      state.loading = false;
    }
    state.queue.slice(0, 3).forEach(details);
    if (!state.queue.length || root && !root.querySelector('.card')) render();
  }

  // ---------- UI ----------
  let host = null, root = null, open = false;

  const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.wrap{position:fixed;inset:0;z-index:2147483646;display:grid;place-items:center;background:rgba(10,13,16,.86);backdrop-filter:blur(6px);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Graphik,Helvetica,Arial,sans-serif;color:#def;padding:16px;overflow:auto}
.panel{width:min(380px,100%);display:grid;gap:14px;justify-items:center}
.stage{width:100%;display:grid;gap:14px;justify-items:center}
.top{width:100%;display:flex;justify-content:space-between;align-items:center;color:#9ab;font-size:13px}
.icon{all:unset;cursor:pointer;width:44px;height:44px;display:grid;place-items:center;border-radius:50%;color:#9ab}
.icon:hover,.icon:focus-visible{background:#2c3440;color:#fff}
.card{position:relative;width:230px;aspect-ratio:2/3;border-radius:6px;overflow:hidden;background:#2c3440;box-shadow:0 18px 50px rgba(0,0,0,.6),inset 0 0 0 1px rgba(221,238,255,.12);touch-action:pan-y;user-select:none;cursor:grab;transition:transform .25s ease,opacity .25s ease}
.card.drag{transition:none;cursor:grabbing}
.card img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
.card .ph{position:absolute;inset:0;display:grid;place-items:center;padding:18px;text-align:center;color:#9ab;font-size:16px}
.stamp{position:absolute;top:14px;padding:4px 10px;border:2px solid;border-radius:4px;font-weight:700;letter-spacing:.04em;opacity:0;background:rgba(20,24,28,.7)}
.stamp.nope{right:14px;color:#ff8000;transform:rotate(8deg)}
.stamp.wl{left:14px;color:#40bcf4;transform:rotate(-8deg)}
.meta{text-align:center;min-height:62px}
.title{font-size:20px;font-weight:700;color:#fff;line-height:1.2;text-wrap:balance}
.title a{color:inherit;text-decoration:none}.title a:hover{text-decoration:underline}
.sub{color:#9ab;font-size:14px;margin-top:4px}
.stars{display:flex;gap:2px;padding:4px 0}
.star{position:relative;width:44px;height:44px;cursor:pointer}
.star svg{width:100%;height:100%;display:block}
.star .h{position:absolute;top:0;bottom:0;width:50%}.star .h.l{left:0}.star .h.r{right:0}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:center}
.btn{all:unset;cursor:pointer;min-height:44px;padding:0 16px;border-radius:22px;background:#2c3440;color:#def;font-weight:600;display:inline-flex;align-items:center;gap:8px}
.btn:hover,.btn:focus-visible{background:#456;color:#fff}
.btn[disabled]{opacity:.4;cursor:default}
.btn.go{background:#00b020;color:#fff;padding:0 26px;animation:pop .25s ease-out}
.btn.go:hover,.btn.go:focus-visible{background:#00c030}
@keyframes pop{from{transform:scale(.85);opacity:0}to{transform:none;opacity:1}}
.saved{color:#00e054;font-weight:600;min-height:20px;text-align:center}
.hint{color:#678;font-size:12.5px;text-align:center}
.status{color:#9ab;text-align:center;min-height:20px;font-size:14px}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#2c3440;color:#fff;padding:10px 14px;border-radius:8px;display:flex;gap:12px;align-items:center;box-shadow:0 8px 24px rgba(0,0,0,.5);max-width:calc(100% - 32px)}
.toast button{all:unset;cursor:pointer;color:#40bcf4;font-weight:700}
.empty{text-align:center;display:grid;gap:12px;justify-items:center;padding:30px 0}
.empty a{color:#40bcf4}
@media (prefers-reduced-motion:reduce){.card{transition:none}.btn.go{animation:none}}
`;

  const starPath = 'M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.2 6.6L12 17.4l-5.8 3.2 1.2-6.6L2.5 9.4l6.6-.8z';
  const SVGNS = 'http://www.w3.org/2000/svg';
  let gradN = 0;
  function svgEl(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  }
  function starSVG() {
    const id = 'qrg' + (gradN++);
    const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
    const grad = svgEl('linearGradient', { id });
    grad.append(svgEl('stop', { offset: '0%', 'stop-color': '#00e054' }), svgEl('stop', { offset: '0%', 'stop-color': '#456' }));
    const defs = svgEl('defs', {});
    defs.append(grad);
    svg.append(defs, svgEl('path', { d: starPath, fill: `url(#${id})` }));
    return svg;
  }
  function setStarFill(svg, fill) {
    for (const s of svg.querySelectorAll('stop')) s.setAttribute('offset', fill * 100 + '%');
  }
  const starsText = (n) => '★'.repeat(Math.floor(n / 2)) + (n % 2 ? '½' : '');

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function build() {
    host = document.createElement('div');
    host.id = 'quickrate-host';
    root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.append(style);
    const wrap = el('div', 'wrap');
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-label', 'Quick rate films');
    const panel = el('div', 'panel');
    const top = el('div', 'top');
    const close = el('button', 'icon close', '✕');
    close.title = 'Close (Esc)';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', closeDeck);
    top.append(el('span', 'count'), close);
    const status = el('div', 'status');
    status.setAttribute('aria-live', 'polite');
    panel.append(top, el('div', 'stage'), status);
    wrap.append(panel);
    root.append(wrap);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeDeck(); });
    document.documentElement.append(host);
  }

  function setStatus(t) { if (root) root.querySelector('.status').textContent = t || ''; }

  function toast(text, actionLabel, action) {
    if (!root) return;
    root.querySelectorAll('.toast').forEach((t) => t.remove());
    const t = el('div', 'toast');
    t.append(el('span', '', text));
    if (actionLabel) {
      const b = el('button', '', actionLabel);
      b.addEventListener('click', () => { t.remove(); action(); });
      t.append(b);
    }
    root.querySelector('.wrap').append(t);
    setTimeout(() => t.remove(), 6000);
  }

  function renderCount() {
    root.querySelector('.count').textContent = `Rated ${state.rated} · Watchlist ${state.watchlisted} · Skipped ${state.skipped}`;
  }

  let ui = null; // handles into the current card's controls

  async function render() {
    if (!open || !root) return;
    renderCount();
    const stage = root.querySelector('.stage');
    const film = state.queue[0];
    stage.replaceChildren();
    ui = null;

    if (!film) {
      const box = el('div', 'empty');
      if (state.signedOut) {
        box.append(el('div', 'title', 'Sign in to Letterboxd first'));
        box.append(el('div', 'sub', 'Your ratings save to your own account, so you need to be signed in on this browser.'));
        const a = el('a', '', 'Sign in');
        a.href = '/sign-in/';
        box.append(a);
      } else if (state.exhausted) {
        box.append(el('div', 'title', "That's every film we could find"));
        box.append(el('div', 'sub', "You've rated or skipped all of them. Skipped films come back after 30 days."));
      } else {
        box.append(el('div', 'sub', 'Loading…'));
      }
      stage.append(box);
      if (!state.signedOut && !state.exhausted) topUp();
      return;
    }

    if (!state.loading) setStatus('');
    const card = el('div', 'card');
    const ph = el('div', 'ph', film.label);
    card.append(ph, el('div', 'stamp nope', 'NOT SEEN'), el('div', 'stamp wl', 'WATCHLIST'));
    const meta = el('div', 'meta');
    const title = el('div', 'title');
    const link = el('a', '', film.label);
    link.href = `/film/${film.slug}/`;
    link.target = '_blank';
    link.rel = 'noopener';
    title.append(link);
    const sub = el('div', 'sub', '');
    meta.append(title, sub);

    const stars = el('div', 'stars');
    stars.setAttribute('aria-label', 'Your rating');
    const paint = (v) => [...stars.children].forEach((s, i) => setStarFill(s.querySelector('svg'), v >= (i + 1) * 2 ? 1 : v === i * 2 + 1 ? 0.5 : 0));
    const shown = () => (state.current && state.current.film === film ? state.current.rating : 0);
    for (let i = 0; i < 5; i++) {
      const s = el('div', 'star');
      s.append(starSVG());
      const l = el('div', 'h l'), r = el('div', 'h r');
      l.title = i ? `${i}½ stars` : '½ star';
      r.title = `${i + 1} star${i ? 's' : ''}`;
      l.addEventListener('mouseenter', () => paint(i * 2 + 1));
      r.addEventListener('mouseenter', () => paint(i * 2 + 2));
      l.addEventListener('click', () => rate(i * 2 + 1));
      r.addEventListener('click', () => rate(i * 2 + 2));
      s.append(l, r);
      stars.append(s);
    }
    stars.addEventListener('mouseleave', () => paint(shown()));
    paint(shown());

    const saved = el('div', 'saved', '');
    const row = el('div', 'row');
    const skipBtn = el('button', 'btn', '✕ Not seen');
    skipBtn.title = 'Skip (X or swipe left)';
    skipBtn.addEventListener('click', skip);
    const wlBtn = el('button', 'btn', '+ Watchlist');
    wlBtn.title = 'Add to watchlist (W or swipe right)';
    wlBtn.addEventListener('click', watchlist);
    const undoBtn = el('button', 'btn', '↶ Undo');
    undoBtn.title = 'Undo (Z)';
    undoBtn.disabled = !state.history.length && !(state.current && state.current.film === film);
    undoBtn.addEventListener('click', undo);
    const nextBtn = el('button', 'btn go', 'Next →');
    nextBtn.title = 'Next film (Enter or →)';
    nextBtn.addEventListener('click', next);
    row.append(skipBtn, wlBtn, undoBtn);
    const hint = el('div', 'hint', 'Keys: 1–5 stars · Shift+number for a half · Enter next · X not seen · W watchlist · Z undo · Esc close');

    stage.append(card, meta, stars, saved, row, hint);
    ui = { film, saved, row, skipBtn, wlBtn, undoBtn, nextBtn, paint };
    if (state.current && state.current.film === film) showRated(state.current.rating);
    attachSwipe(card);

    const d = await details(film);
    if (state.queue[0] !== film || !root) return;
    if (d && d.poster && typeof d.poster.url === 'string' && /^https:\/\//.test(d.poster.url)) {
      const img = el('img');
      img.alt = 'Poster for ' + film.label;
      img.src = d.poster.url2x && /^https:\/\//.test(d.poster.url2x) ? d.poster.url2x : d.poster.url;
      img.addEventListener('load', () => ph.remove());
      card.prepend(img);
    }
    if (d && d.info) {
      const bits = [];
      if (d.info.releaseYear) bits.push(String(d.info.releaseYear));
      if (Array.isArray(d.info.directors) && d.info.directors.length) bits.push('Dir. ' + d.info.directors.map((x) => x && x.name).filter(Boolean).join(', '));
      if (d.info.runTime) bits.push(d.info.runTime + ' min');
      sub.textContent = bits.join(' · ');
      if (d.info.name) link.textContent = d.info.name;
    }
    state.queue.slice(1, 4).forEach(details);
  }

  // Rated card: stay put, confirm, offer Next. Stars stay clickable to change the rating.
  function showRated(n, pending) {
    if (!ui) return;
    ui.paint(n);
    ui.saved.textContent = pending ? `Saving ${starsText(n)}…` : `Saved ${starsText(n)} to Letterboxd`;
    ui.skipBtn.hidden = true;
    ui.wlBtn.hidden = true;
    ui.undoBtn.disabled = false;
    if (!ui.nextBtn.isConnected) { ui.row.prepend(ui.nextBtn); }
    if (!pending) ui.nextBtn.focus({ preventScroll: true });
  }

  function attachSwipe(card) {
    let x0 = null, dx = 0, id = null;
    card.addEventListener('pointerdown', (e) => { x0 = e.clientX; dx = 0; id = e.pointerId; card.setPointerCapture(id); card.classList.add('drag'); });
    card.addEventListener('pointermove', (e) => {
      if (x0 === null || e.pointerId !== id) return;
      dx = e.clientX - x0;
      const rated = state.current && state.current.film === state.queue[0];
      if (rated) dx = dx * 0.25; // a rated film only moves on with Next
      card.style.transform = `translateX(${dx}px) rotate(${dx / 20}deg)`;
      card.querySelector('.stamp.nope').style.opacity = String(Math.max(0, Math.min(1, -dx / 100)));
      card.querySelector('.stamp.wl').style.opacity = String(Math.max(0, Math.min(1, dx / 100)));
    });
    const end = () => {
      if (x0 === null) return;
      card.classList.remove('drag');
      x0 = null;
      const rated = state.current && state.current.film === state.queue[0];
      if (!rated && Math.abs(dx) > 100) {
        card.style.transform = `translateX(${dx < 0 ? -140 : 140}%) rotate(${dx < 0 ? -12 : 12}deg)`;
        card.style.opacity = '0';
        setTimeout(dx < 0 ? skip : watchlist, 180);
      } else {
        card.style.transform = '';
        card.querySelectorAll('.stamp').forEach((s) => { s.style.opacity = '0'; });
      }
    };
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
  }

  function advance() {
    state.queue.shift();
    state.current = null;
    render();
    topUp();
  }

  function rate(n) {
    const film = state.queue[0];
    if (!film) return;
    const first = !(state.current && state.current.film === film);
    state.current = { film, rating: n };
    if (first) state.rated += 1;
    renderCount();
    showRated(n, true);
    rateFilm(film, n).then(
      () => { if (state.current && state.current.film === film && state.current.rating === n) showRated(n); },
      (err) => {
        state.rated -= 1;
        if (state.current && state.current.film === film) {
          state.current = null;
          render();
        } else {
          state.history = state.history.filter((h) => !(h.film === film && h.type === 'rate'));
          renderCount();
        }
        toast(`Couldn't save ${film.label}: ${err.message}`, 'Try again', () => { if (state.queue[0] === film) rate(n); });
      }
    );
  }

  function next() {
    if (!(state.current && state.current.film === state.queue[0])) return;
    state.history.push({ type: 'rate', film: state.current.film, rating: state.current.rating });
    advance();
  }

  function skip() {
    const film = state.queue[0];
    if (!film) return;
    if (state.current && state.current.film === film) return next(); // already rated: just move on
    skips[film.uid] = Date.now();
    saveSkips();
    state.history.push({ type: 'skip', film });
    state.skipped += 1;
    advance();
  }

  function watchlist() {
    const film = state.queue[0];
    if (!film || (state.current && state.current.film === film)) return;
    state.history.push({ type: 'watchlist', film });
    state.watchlisted += 1;
    advance();
    watchlistAdd(film).then(
      () => setStatus(`Added ${film.label} to your watchlist`),
      (err) => {
        state.watchlisted -= 1;
        state.history = state.history.filter((h) => h.film !== film);
        renderCount();
        toast(`Couldn't add ${film.label} to your watchlist: ${err.message}`);
      }
    );
  }

  function undo() {
    const film = state.queue[0];
    // Undo a rating on the card you're looking at: stay on it, unrated.
    if (film && state.current && state.current.film === film) {
      state.current = null;
      state.rated -= 1;
      render();
      rateFilm(film, 0).then(() => unwatchFilm(film)).then(
        () => setStatus(`Removed your rating for ${film.label}`),
        () => toast(`Couldn't remove the rating for ${film.label}. Fix it on its film page.`)
      );
      return;
    }
    const last = state.history.pop();
    if (!last) return;
    state.queue.unshift(last.film);
    state.exhausted = false;
    if (last.type === 'skip') {
      delete skips[last.film.uid];
      saveSkips();
      state.skipped -= 1;
      render();
    } else if (last.type === 'watchlist') {
      state.watchlisted -= 1;
      render();
      watchlistRemove(last.film).then(
        () => setStatus(`Took ${last.film.label} off your watchlist`),
        () => toast(`Couldn't take ${last.film.label} off your watchlist. Fix it on its film page.`)
      );
    } else {
      // Bring back a rated film, still rated, so you can change or remove it.
      state.current = { film: last.film, rating: last.rating };
      render();
    }
  }

  function onKey(e) {
    if (!open) return;
    const k = e.key;
    let handled = true;
    const digit = /^Digit([1-5])$/.exec(e.code);
    if (k === 'Escape') closeDeck();
    else if (digit && !e.ctrlKey && !e.metaKey && !e.altKey) rate(Number(digit[1]) * 2 - (e.shiftKey ? 1 : 0));
    else if (k === 'Enter' || k === 'ArrowRight') next();
    else if (k === 'x' || k === 'X' || k === 'ArrowLeft') skip();
    else if (k === 'w' || k === 'W') watchlist();
    else if (k === 'z' || k === 'Z' || (k === 'Backspace' && !e.target.isContentEditable)) undo();
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  async function openDeck() {
    if (open) return;
    open = true;
    if (!host) build();
    host.style.display = '';
    document.addEventListener('keydown', onKey, true);
    await loadSkips();
    render();
  }

  function closeDeck() {
    open = false;
    if (host) host.style.display = 'none';
    document.removeEventListener('keydown', onKey, true);
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'quickrate-toggle') { open ? closeDeck() : openDeck(); }
  });

  if (location.hash === '#quickrate') {
    history.replaceState(null, '', location.pathname + location.search);
    openDeck();
  }
})();
