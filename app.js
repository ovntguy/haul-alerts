(function () {
  'use strict';
  const C = window.Core;

  // Truck profile (metric for TomTom): 80,000 lb, 13 ft 9 in, 70 mph, ~72 ft combo.
  const TRUCK = { weightKg: 36287, heightM: 4.19, widthM: 2.6, lengthM: 22, maxKmh: 112 };
  // TomTom 'avoid' value: its checkbox and short name. Truck and car alike.
  const AVOID = { tollRoads: ['avoidTolls', 'tolls'], unpavedRoads: ['avoidUnpaved', 'unpaved roads'], ferries: ['avoidFerries', 'ferries'] };
  // request value: [response value, wording, 'avoid' value it belongs to]
  const SECTIONS = { toll: ['TOLL', 'toll roads', 'tollRoads'], tollVignette: ['TOLL_VIGNETTE', 'toll roads', 'tollRoads'], unpaved: ['UNPAVED', 'unpaved roads', 'unpavedRoads'], ferry: ['FERRY', 'ferries', 'ferries'] };
  const TOL_M = 100;          // how close an incident must be to the route
  const NEAR_M = 5 * C.MI;    // second, shorter warning at 5 miles
  // Arrival: at the destination, or parked close to it.
  const AT_M = 50, ZONE_M = 400, PARK_M = 25, PARK_MS = 60000, NO_REROUTE_M = 800;
  const PARK_ZONE_M = 200, FETCH_MS = 20000;
  const REROUTE_GAP_MS = 60000; // at most one new route a minute
  const RETRY_MS = 20000;
  const UNDO_MS = 6000; // time to take back End Trip
  const FIX_MS = 60000, FIX_STOPPED_MS = 300000; // position too old; a stopped phone may send none for a while

  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };

  const S = {
    key: store.get('ha_key', ''),
    routes: store.get('ha_routes', null),
    route: null, options: [], trip: false, alerts: new Map(),
    park: null, parkT: null, along: 0, lastSeg: 0, pos: null, offCount: 0, lastReroute: 0, reroutedAt: 0, lastOk: 0, planned: null, off: false, rerouting: false, rerouteFail: false, tripNo: 0, typed: {},
    fixAt: 0, gpsFail: false, gpsDenied: false, fixT: null, warned: new Set(),
    pollT: null, demoT: null, watchId: null, wake: null, polling: null, apiFail: 0,
    gen: 0 // bumped on plan, depart, end trip and reroute; late replies from an older gen are dropped
  };
  if (!S.routes) { S.routes = []; store.set('ha_routes', S.routes); }
  const defaults = { truck: false, gps: true, avoid: { tollRoads: true, unpavedRoads: true, ferries: true }, look: 50, poll: 180, voice: true, demo: false, demoSpeed: 30,
    kinds: { crash: true, closure: true, lane: true, jam: true, stalled: true, hazard: true, work: false } };
  const cfg = Object.assign({}, defaults, store.get('ha_cfg', {}));
  cfg.kinds = Object.assign({}, defaults.kinds, cfg.kinds || {});
  cfg.avoid = Object.assign({}, defaults.avoid, cfg.avoid || {});
  cfg.demo = false; // a demo never carries over to the next time the app is opened
  // Saved with each route. The demo settings are left out so a real trip can never start as a demo.
  const ROUTE_SETTINGS = ['truck', 'avoid', 'look', 'poll', 'voice', 'kinds'];

  // The two Quick Routes buttons. Each remembers a saved route by name, so saving that route again keeps the link.
  const QUICK = ['Home to Work', 'Work to Home'];
  const quick = QUICK.map((name, i) => Object.assign({ name, route: '', mode: 'ask' }, store.get('ha_quick', [])[i])); // mode: ask, depart or view
  let starting = null; // the button whose route is being planned, if any

  // ---------- setup UI ----------
  function fillSaved() {
    const sel = $('saved'); sel.innerHTML = '';
    const o0 = document.createElement('option'); o0.value = ''; o0.textContent = 'None'; sel.appendChild(o0);
    S.routes.forEach((r, i) => { const o = document.createElement('option'); o.value = i; o.textContent = r.name; sel.appendChild(o); });
    $('del').disabled = sel.value === ''; fillQuick();
  }
  function loadCfgUi() {
    $('truck').checked = cfg.truck; $('useGps').checked = cfg.gps;
    Object.keys(AVOID).forEach(a => { $(AVOID[a][0]).checked = !!cfg.avoid[a]; });
    $('look').value = cfg.look; $('poll').value = cfg.poll;
    $('voice').checked = cfg.voice; $('demo').checked = cfg.demo; $('demoSpeed').value = cfg.demoSpeed;
    Object.keys(cfg.kinds).forEach(k => { const e = $('k_' + k); if (e) e.checked = !!cfg.kinds[k]; });
    optText();
  }
  // The folded Route options line says what is on, so the vehicle and avoids never have to be remembered.
  function optText() {
    const av = Object.keys(AVOID).filter(a => $(AVOID[a][0]).checked).map(a => AVOID[a][1]);
    $('optSum').textContent = ($('truck').checked ? 'Tractor trailer' : 'Car') + (av.length ? ', avoids ' + av.join(', ').replace(/, ([^,]*)$/, ' and $1') : ', avoids nothing');
  }
  function readCfgUi() {
    cfg.look = Math.max(5, +$('look').value || 50); cfg.poll = Math.max(30, +$('poll').value || 180);
    cfg.truck = $('truck').checked; cfg.gps = $('useGps').checked;
    Object.keys(AVOID).forEach(a => { cfg.avoid[a] = $(AVOID[a][0]).checked; });
    cfg.voice = $('voice').checked; cfg.demo = $('demo').checked; cfg.demoSpeed = Math.max(1, +$('demoSpeed').value || 30);
    Object.keys(cfg.kinds).forEach(k => { const e = $('k_' + k); if (e) cfg.kinds[k] = e.checked; });
    store.set('ha_cfg', cfg); optText();
  }
  // A new user sees only the key, From and To, and Plan. Saved routes and Quick Routes appear after the first route.
  function setFresh(on) {
    if (!on) store.set('ha_planned', true);
    $('setup').classList[on ? 'add' : 'remove']('fresh');
    let n = 0; if (document.querySelectorAll) document.querySelectorAll('.step').forEach(st => { if (!(on && st.classList.contains('later'))) st.firstElementChild.textContent = ++n; });
  }
  setFresh(!S.routes.length && !store.get('ha_planned', false));
  $('key').value = S.key; $('keyBox').open = !S.key; keyState(); fillSaved(); loadCfgUi(); if (S.routes.length) selectSaved(0);
  // Set up with a key and a Quick Route: the form folds away, so the Quick Routes buttons are the page.
  if (S.key && quick.some((q, i) => quickRoute(i) >= 0)) { $('planBox').open = false; $('planSum').textContent = 'Plan a different route'; }

  function selectSaved(i) {
    const r = S.routes[i];
    $('saved').value = r ? String(i) : '';
    S.lastName = r ? r.name : '';
    $('from').value = r ? r.from : ''; $('to').value = r ? r.to : '';
    S.typed = {};
    // None, or a route saved before settings were kept with it, gets every default: nothing carries over from the last route.
    // Those early routes were planned for a truck, so they stay truck routes.
    const set = JSON.parse(JSON.stringify(Object.assign({}, defaults, r && { truck: true }, r && r.set)));
    cfg.gps = !(r && r.from); // a saved From address is the start; without one, use the current location
    for (const k of ROUTE_SETTINGS) if (set[k] !== undefined) cfg[k] = k === 'kinds' || k === 'avoid' ? Object.assign({}, defaults[k], set[k]) : set[k];
    if (!r) { cfg.demo = defaults.demo; cfg.demoSpeed = defaults.demoSpeed; }
    store.set('ha_cfg', cfg); loadCfgUi(); $('del').disabled = !r;
  }
  $('saved').onchange = () => { const v = $('saved').value; selectSaved(v === '' ? -1 : +v); invalidatePlan(); };
  // Anything that changes the trip drops the plan, so DEPART can never start an old one.
  function invalidatePlan(note) {
    const had = S.route || $('planMsg').textContent === 'Planning...';
    S.gen++; S.route = null; S.planned = null; $('depart').disabled = true; clearOptions(); setStarting(null); closeAsk();
    if (had) msg('planMsg', note || 'Tap Plan route again.');
  }
  // ---------- Quick Routes buttons ----------
  function quickRoute(i) { return S.routes.findIndex(r => r.name.trim().toLowerCase() === quick[i].route.trim().toLowerCase()); }
  function fillQuick() {
    quick.forEach((q, i) => {
      const b = $('quick' + i), r = S.routes[quickRoute(i)];
      const name = document.createElement('b'), sub = document.createElement('span');
      name.textContent = q.name;
      sub.textContent = starting === i ? 'Planning. Tap to cancel.' : r ? (r.name.toLowerCase() === q.name.toLowerCase() ? 'Tap to start' : 'Route: ' + r.name) : 'Tap to choose a route';
      b.innerHTML = ''; b.appendChild(name); b.appendChild(sub); b.className = 'quick' + (r ? ' set' : '');
      $('qName' + i).value = q.name; $('qMode' + i).value = q.mode;
      $('qRoute' + i).textContent = r ? 'Starts the saved route "' + r.name + '".' : 'No route chosen yet.';
    });
  }
  function setStarting(i) { if (starting !== i) { starting = i; fillQuick(); } }
  function saveQuick() { store.set('ha_quick', quick); fillQuick(); }
  function closePick() { $('quickPick').classList.add('hide'); $('quickPick').innerHTML = ''; }
  function chooseQuick(i) {
    closePick();
    if (!S.routes.length) { $('planBox').open = true; return msg('quickMsg', 'No saved routes yet. Enter From and To below, tap Save Route, then tap ' + quick[i].name + ' again.'); }
    msg('quickMsg', 'Choose the route for ' + quick[i].name + ':');
    const box = $('quickPick'), add = (text, fn, cls) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.onclick = fn; if (cls) b.className = cls; box.appendChild(b); };
    S.routes.forEach(r => add(r.name, () => { quick[i].route = r.name; saveQuick(); closePick(); msg('quickMsg', quick[i].name + ' is ready. Tap it to start.'); $('quick' + i).focus(); }, 'name'));
    add('Cancel', () => { closePick(); msg('quickMsg', ''); $('quick' + i).focus(); });
    box.classList.remove('hide');
  }
  // A Quick Route plans at once. What happens when the plan is ready depends on the button's setting,
  // or on the answer in the window: depart on the fastest route, or show the routes.
  async function startQuick(i) {
    if (starting === i) { invalidatePlan(); return msg('quickMsg', 'Cancelled.'); }
    const r = quickRoute(i);
    if (r < 0) return chooseQuick(i);
    unlockAudio(); // sound is only allowed from a tap, and the trip starts later than this one
    closePick(); invalidatePlan(); selectSaved(r); msg('quickMsg', '');
    const req = S.quickReq = { go: quick[i].mode === 'ask' ? null : quick[i].mode, ready: false };
    if (!req.go) openAsk(i);
    const ok = await planRoute(i);
    if (S.quickReq !== req) return; // cancelled or replaced
    if (ok) { req.ready = true; quickGo(); }
    else { S.quickReq = null; closeAsk(); if (ok === false) msg('quickMsg', $('planMsg').textContent, true); }
  }
  function quickGo() {
    const req = S.quickReq; if (!req || !req.ready || !req.go) return;
    S.quickReq = null;
    if (req.go === 'depart') {
      let f = 0; S.options.forEach((o, k) => { if (o.time < S.options[f].time) f = k; });
      pick(f); depart();
    } else showMap();
  }
  function openAsk(i) {
    $('qaTitle').textContent = quick[i].name;
    const d = $('quickAsk'); if (d.showModal && !d.open) d.showModal();
    $('qaGo').focus && $('qaGo').focus();
  }
  function closeAsk() { const d = $('quickAsk'); if (d.open && d.close) d.close(); }
  const answer = go => () => { const req = S.quickReq; closeAsk(); if (!req) return; req.go = go; quickGo(); };
  $('qaGo').onclick = answer('depart');
  $('qaView').onclick = answer('view');
  $('qaCancel').onclick = () => { closeAsk(); invalidatePlan(); msg('quickMsg', 'Cancelled.'); };
  // Back gesture or Escape closes the window the same way as Cancel.
  $('quickAsk').addEventListener('cancel', e => { e.preventDefault(); $('qaCancel').onclick(); });
  quick.forEach((q, i) => {
    $('quick' + i).onclick = () => startQuick(i);
    $('qName' + i).addEventListener('change', () => { q.name = $('qName' + i).value.trim() || QUICK[i]; saveQuick(); msg('qMsg', 'Button renamed to ' + q.name + '.'); });
    $('qMode' + i).addEventListener('change', () => { q.mode = $('qMode' + i).value; saveQuick(); msg('qMsg', q.name + ': ' + $('qMode' + i).selectedOptions[0].textContent + '.'); });
    $('qReset' + i).onclick = () => { if (starting === i) invalidatePlan(); closePick(); msg('quickMsg', ''); q.name = QUICK[i]; q.route = ''; q.mode = 'ask'; saveQuick(); msg('qMsg', q.name + ' is reset. Your saved route was not deleted.'); };
  });
  // ---------- last typed addresses ----------
  const HISTORY = 4;
  const hist = Object.assign({ from: [], to: [] }, store.get('ha_hist', {}));
  // Keeps an address the user typed; ones filled in from a saved route or the GPS are not added.
  function remember(id) {
    const v = $(id).value.trim(); if (!v || !S.typed[id]) return;
    hist[id] = [v, ...hist[id].filter(x => x.toLowerCase() !== v.toLowerCase())].slice(0, HISTORY); store.set('ha_hist', hist);
  }
  ['from', 'to'].forEach(id => {
    const el = $(id), box = $(id + 'Hist'), hide = () => box.classList.add('hide');
    const show = () => {
      box.innerHTML = ''; if (!hist[id].length) return hide();
      hist[id].forEach(v => {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = v;
        b.onclick = () => { el.value = v; el.dispatchEvent(new Event('input')); hide(); };
        box.appendChild(b);
      });
      box.classList.remove('hide');
    };
    box.onmousedown = e => e.preventDefault(); // keep the text box focused, so the list is still there for the tap
    el.addEventListener('focus', show); el.addEventListener('click', show); el.addEventListener('blur', hide);
    el.addEventListener('input', () => { S.typed[id] = true; hide(); });
  });
  // A typed From address is the start, so it turns off "Start from my current location".
  $('from').addEventListener('input', () => { if ($('from').value.trim()) { $('useGps').checked = false; readCfgUi(); } });
  // Typed addresses are no longer the saved route, so the list must not still show it: picking it again would do nothing.
  ['from', 'to'].forEach(id => $(id).addEventListener('input', () => { $('saved').value = ''; S.lastName = ''; invalidatePlan(); }));
  // The route stays selected, so it can still be deleted or saved again with the new setting.
  function settingChanged() { readCfgUi(); if ($('saved').value !== '') msg('savedMsg', 'Setting changed. Tap Save Route to keep it with this route.'); }
  $('useGps').addEventListener('change', () => { settingChanged(); invalidatePlan(); });
  Object.values(AVOID).forEach(([id]) => $(id).addEventListener('change', () => { settingChanged(); invalidatePlan('Tap Plan route to use this setting.'); }));
  $('save').onclick = () => {
    const from = $('from').value.trim(), to = $('to').value.trim();
    readCfgUi();
    if (!to || (!from && !cfg.gps)) return msg('savedMsg', cfg.gps ? 'Type where you are going in To first.' : 'Type From and To first.', true);
    const name = (prompt ? prompt('Name for this route:', S.lastName || (cfg.gps ? 'Current Location' : from.split(',')[0]) + ' to ' + to.split(',')[0]) : null);
    if (!name) return;
    const same = r => r.name.trim().toLowerCase() === name.trim().toLowerCase(), n = S.routes.filter(same).length;
    if (n && !confirm('Replace ' + (n > 1 ? 'all ' + n + ' saved routes' : 'saved route') + ' named "' + name + '" with these addresses and settings?')) return;
    S.routes = S.routes.filter(r => !same(r));
    const set = JSON.parse(JSON.stringify(Object.fromEntries(ROUTE_SETTINGS.map(k => [k, cfg[k]]))));
    remember('from'); remember('to');
    S.routes.push({ name, from, to, set }); store.set('ha_routes', S.routes); fillSaved(); selectSaved(S.routes.length - 1);
    msg('savedMsg', 'Saved with its settings.'); setFresh(false);
  };
  $('del').onclick = () => {
    const v = $('saved').value; if (v === '') return msg('savedMsg', 'Pick a saved route to delete first.', true);
    if (!confirm('Delete saved route "' + S.routes[+v].name + '"?')) return;
    const gone = S.routes.splice(+v, 1)[0]; store.set('ha_routes', S.routes); fillSaved(); selectSaved(-1); invalidatePlan(); msg('savedMsg', 'Deleted "' + gone.name + '".');
  };
  function saveKey() { const k = $('key').value.trim(); if (k !== S.key) { store.set('ha_keyok', false); store.set('ha_keybad', false); } S.key = k; store.set('ha_key', S.key); keyState(); }
  function keyState() { const bad = !!S.key && store.get('ha_keybad', false); $('keyState').textContent = !S.key ? 'Needed' : bad ? 'Rejected' : 'Saved'; $('keyState').className = bad ? 'bad' : ''; keyPlace(); }
  // Once the key has worked it lives in Settings. Missing or rejected, it is back at the top where it is seen.
  function keyPlace() {
    const ok = !!S.key && store.get('ha_keyok', false), box = $('keyBox');
    if (ok && box.parentNode !== $('keySlot')) { $('keySlot').appendChild(box); $('keyCard').classList.add('hide'); box.open = false; }
    if (!ok && box.parentNode !== $('keyCard')) { $('keyCard').appendChild(box); $('keyCard').classList.remove('hide'); box.open = true; }
  }
  $('saveKey').onclick = () => { saveKey(); msg('keyMsg', S.key ? 'Key saved on this device.' : 'Key cleared.'); };
  $('testKey').onclick = async () => {
    saveKey(); msg('keyMsg', 'Testing...');
    try { const g = await geocode('Birmingham, AL'); store.set('ha_keyok', true); store.set('ha_keybad', false); msg('keyMsg', 'Key works: found ' + g.label + '. The key is now under Settings.'); keyState(); }
    catch (e) { msg('keyMsg', 'Key test failed: ' + explain(e, true), true); }
  };
  ['look', 'poll', 'voice'].forEach(id => $(id).addEventListener('change', settingChanged));
  ['demo', 'demoSpeed'].forEach(id => $(id).addEventListener('change', readCfgUi));
  Object.keys(cfg.kinds).forEach(k => { const e = $('k_' + k); if (e) e.addEventListener('change', settingChanged); });
  // A route planned for the other vehicle type must not be driven: make the user plan again.
  $('truck').addEventListener('change', () => {
    settingChanged(); invalidatePlan('Tap Plan route to use this setting.');
  });
  $('testAlert').onclick = () => { unlockAudio(); raise({ kind: 'crash', title: 'Crash ahead', dist: '12 mi', text: 'Test only.', speak: 'Crash ahead in 12 miles. This is a test.' }); };

  function msg(id, t, err) { const e = $(id); e.textContent = t; e.className = 'msg' + (err ? ' err' : ''); }

  // What to do about an error, for the setup screen. The short message alone is used while driving.
  // A key problem is also shown on the key itself, at the top, and brought into view.
  function explain(e, atKey) {
    const m = e.message;
    if (m.startsWith('Key rejected') || m.startsWith('Add your TomTom key')) {
      const rejected = m.startsWith('Key rejected');
      store.set('ha_keyok', false); if (rejected) store.set('ha_keybad', true); keyState(); $('keyBox').open = true;
      const fix = rejected ? 'TomTom rejected this key. Check it, paste it again and tap Test Key.' : 'Paste your TomTom key here, tap Save Key, then Test Key.';
      if (atKey) return fix;
      msg('keyMsg', fix, true);
      const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
      if ($('keyCard').scrollIntoView) $('keyCard').scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
      return (rejected ? 'TomTom rejected the key.' : 'No TomTom key yet.') + ' Fix it under TomTom API Key at the top.';
    }
    if (m.startsWith('Too many requests')) return m + ' Wait a while, then try again.';
    if (m === 'No connection') return 'No connection. Check your signal, then try again.';
    if (m.startsWith('Not found')) return m + '. Add the city and state, such as "Dallas, TX".';
    return m;
  }

  // ---------- terms ----------
  // TomTom requires users to accept end user terms first. Raise this number when the terms change, to ask again.
  const TERMS = 1;
  function showTerms() {
    const asked = store.get('ha_terms', 0) !== TERMS;
    $('accept').textContent = asked ? 'I was invited and I agree' : 'Close';
    $('gateNote').classList[asked ? 'remove' : 'add']('hide');
    $('gate').classList.remove('hide'); $('setup').inert = true;
    $('gate').scrollTop = 0; if ($('gateTitle').focus) $('gateTitle').focus();
  }
  $('accept').onclick = () => { store.set('ha_terms', TERMS); $('gate').classList.add('hide'); $('setup').inert = false; firstTour(); };
  $('showTerms').onclick = showTerms;
  if (store.get('ha_terms', 0) !== TERMS) showTerms();

  // ---------- TomTom ----------
  // TomTom's terms ask for its own copyright wording, fetched from its service. Until then, the standard text is shown.
  let credit = '\u00a9 TomTom', creditAsked = false;
  async function loadCredit() {
    if (creditAsked) return; creditAsked = true;
    try {
      const d = await api('https://api.tomtom.com/map/2/copyrights/caption.json?key=' + encodeURIComponent(S.key));
      if (!d.copyrightsCaption) return;
      credit = String(d.copyrightsCaption).replace(/[<>&]/g, '');
      document.querySelectorAll('.tt').forEach(e => { e.textContent = credit; });
    } catch (e) { creditAsked = false; }
  }
  async function api(url) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), FETCH_MS); // a hung request must not stop later checks
    try {
    let r;
    try { r = await fetch(url, { signal: ctl.signal }); } catch (e) { throw new Error('No connection'); }
    if (r.status === 403 || r.status === 401) throw new Error('Key rejected');
    if (r.status === 429) throw new Error('Too many requests (daily limit?)');
    if (!r.ok) { let t = ''; try { t = (await r.json()).detailedError.message; } catch (e) {} throw new Error('TomTom error ' + r.status + (t ? ': ' + t : '')); }
    try { return await r.json(); } catch (e) { if (ctl.signal.aborted) throw new Error('No connection'); throw e; }
    } finally { clearTimeout(timer); }
  }
  async function geocode(q) {
    if (!S.key) throw new Error('Add your TomTom key first');
    const d = await api('https://api.tomtom.com/search/2/geocode/' + encodeURIComponent(q) + '.json?key=' + encodeURIComponent(S.key) + '&limit=1&countrySet=US');
    const r = d.results && d.results[0];
    if (!r) throw new Error('Not found: ' + q);
    return { lat: r.position.lat, lon: r.position.lon, label: r.address.freeformAddress };
  }
  // Address at a position, or '' if there is none: the route itself only needs the position.
  async function addressAt(p) {
    try {
      const d = await api('https://api.tomtom.com/search/2/reverseGeocode/' + p.lat + ',' + p.lon + '.json?key=' + encodeURIComponent(S.key));
      return d.addresses[0].address.freeformAddress || '';
    } catch (e) { return ''; }
  }
  // Returns the best route first, then up to `alternatives` others.
  async function calcRoute(o, d, truck, avoid, heading, alternatives) {
    const sections = Object.entries(SECTIONS).filter(([, v]) => avoid.includes(v[2]));
    let u = 'https://api.tomtom.com/routing/1/calculateRoute/' + o.lat + ',' + o.lon + ':' + d.lat + ',' + d.lon + '/json?key=' + encodeURIComponent(S.key) +
      '&routeType=fastest&traffic=true&computeTravelTimeFor=all&instructionsType=text&language=en-US';
    u += !truck ? '&travelMode=car' : '&travelMode=truck&vehicleCommercial=true' +
      '&vehicleWeight=' + TRUCK.weightKg + '&vehicleHeight=' + TRUCK.heightM + '&vehicleWidth=' + TRUCK.widthM +
      '&vehicleLength=' + TRUCK.lengthM + '&vehicleMaxSpeed=' + TRUCK.maxKmh;
    if (heading != null) u += '&vehicleHeading=' + heading; // don't plan a U-turn for a moving vehicle
    if (alternatives) u += '&maxAlternatives=' + alternatives;
    u += avoid.map(a => '&avoid=' + a).join('');
    u += sections.map(([t]) => '&sectionType=' + t).join(''); // 'avoid' is only a preference, so check
    const j = await api(u);
    if (!j.routes || !j.routes.length) throw new Error(truck ? 'No truck route found' : 'No route found');
    return j.routes.map(rt => {
    const pts = [];
    rt.legs.forEach(l => l.points.forEach(p => pts.push({ lat: p.latitude, lon: p.longitude })));
    const spans = C.buildRoadSpans(rt.guidance && rt.guidance.instructions, rt.summary.lengthInMeters);
    const roads = C.mainRoads(rt.guidance && rt.guidance.instructions, rt.summary.lengthInMeters);
    const uses = [...new Set((rt.sections || []).map(x => sections.find(([, v]) => v[0] === x.sectionType)).filter(Boolean).map(([, v]) => v[1]))];
    return { uses, truck, avoid, roads, pts, spans, cum: C.buildCum(pts, rt.summary.lengthInMeters), total: rt.summary.lengthInMeters, time: rt.summary.travelTimeInSeconds, delay: rt.summary.trafficDelayInSeconds || 0, dest: d };
    });
  }
  async function fetchIncidents(boxes) {
    const fields = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,iconCategory},from,to,length,delay,roadNumbers,timeValidity}}}';
    const seen = new Map();
    for (const b of boxes) {
      const u = 'https://api.tomtom.com/traffic/services/5/incidentDetails?key=' + encodeURIComponent(S.key) +
        '&bbox=' + b.map(n => n.toFixed(5)).join(',') + '&fields=' + encodeURIComponent(fields) + '&language=en-GB&timeValidityFilter=present';
      const j = await api(u);
      (j.incidents || []).forEach(i => { const n = C.normalize(i); if (!seen.has(n.id)) seen.set(n.id, n); });
    }
    return [...seen.values()];
  }

  // ---------- Quick Routes: the map ----------
  // View Other Routes brings the options and map into view. Nothing departs until DEPART is tapped.
  function showMap() {
    const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if ($('mapBox').scrollIntoView) $('mapBox').scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  }
  const userPick = pick;
  // ---------- plan ----------
  $('plan').onclick = () => { msg('quickMsg', ''); closePick(); planRoute(null); };
  // True when a route is ready, false when it failed, nothing when something else replaced it.
  async function planRoute(button) {
    readCfgUi(); saveKey(); $('planBox').open = true; // the results and map are inside it
    const gen = ++S.gen; setStarting(button);
    $('depart').disabled = true; clearOptions();
    if (!$('to').value.trim() || (!cfg.gps && !$('from').value.trim())) { S.route = null; setStarting(null); msg('planMsg', cfg.gps ? 'Type where you are going in To first.' : 'Type From and To first.', true); return false; }
    msg('planMsg', 'Planning...');
    try {
      const to = await geocode($('to').value.trim());
      if (gen !== S.gen) return;
      remember('to');
      let from;
      if ($('useGps').checked) {
        const p = await getFix(); if (gen !== S.gen) return;
        const label = await addressAt(p); if (gen !== S.gen) return;
        from = { lat: p.lat, lon: p.lon, label: label || 'Current location' };
        $('from').value = label; S.typed.from = false; // can now be saved with the route
      } else { from = await geocode($('from').value.trim()); if (gen !== S.gen) return; remember('from'); }
      const options = await calcRoute(from, to, cfg.truck, Object.keys(AVOID).filter(a => cfg.avoid[a]), null, 2);
      if (gen !== S.gen) return;
      options.forEach(o => { o.from = from; });
      S.options = options; S.places = 'From ' + from.label + ' to ' + to.label; pick(0);
      $('depart').disabled = false; setStarting(null); loadCredit();
      if (!store.get('ha_keyok', false) || store.get('ha_keybad', false)) { store.set('ha_keyok', true); store.set('ha_keybad', false); keyState(); } // a planned route proves the key works
      setFresh(false);
      if (button == null) showResults();
      return true;
    } catch (e) { if (gen !== S.gen) return; setStarting(null); msg('planMsg', explain(e), true); return false; }
  }
  function showResults() {
    const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if ($('planMsg').scrollIntoView) $('planMsg').scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
  }
  // ---------- route options and map ----------
  function clearOptions() { S.options = []; $('sum').classList.add('hide'); $('step3').classList.add('hide'); $('options').innerHTML = ''; $('map').innerHTML = ''; $('map').classList.add('hide'); }
  function timeText(sec) { const min = Math.round(sec / 60); return Math.floor(min / 60) + 'h ' + (min % 60) + 'm'; }
  function pick(i) {
    const rt = S.options[i]; if (!rt) return;
    S.route = rt;
    msg('planMsg', S.places + (rt.truck ? '. Truck route' : '. Car route') +
      (rt.uses.length ? '. WARNING: this route still uses ' + rt.uses.join(' and ') + '.' : rt.avoid.length ? ', avoiding ' + rt.avoid.map(a => AVOID[a][1]).join(', ').replace(/, ([^,]*)$/, ' and $1') + '.' : '.'), rt.uses.length > 0);
    $('sum').innerHTML = '<div><b>' + Math.round(rt.total / C.MI) + '</b> miles</div><div><b>' + timeText(rt.time) + '</b></div><div>Traffic delay <b>' + Math.round(rt.delay / 60) + '</b> min</div>';
    $('sum').classList.remove('hide'); $('step3').classList.remove('hide');
    showOptions(i); drawMap(i);
  }
  function showOptions(sel) {
    const box = $('options'); box.innerHTML = '';
    if (S.options.length < 2) return;
    S.options.forEach((o, i) => {
      const b = document.createElement('button'); b.className = 'opt' + (i === sel ? ' sel' : ''); b.ariaPressed = String(i === sel);
      const fast = S.options.every(p => o.time <= p.time), el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; e.textContent = text; b.appendChild(e); };
      el('span', 'oL', 'ABC'[i]); el('b', '', timeText(o.time)); if (fast) el('span', 'oTag', 'Fastest');
      el('span', 'oSub', Math.round(o.total / C.MI) + ' mi, ' + (o.delay >= 60 ? Math.round(o.delay / 60) + ' min traffic delay' : 'no traffic delay') + (o.roads.length ? ', via ' + o.roads.join(', ') : '') + (o.uses.length ? ' (uses ' + o.uses.join(', ') + ')' : ''));
      b.onclick = () => userPick(i); box.appendChild(b);
    });
  }
  function drawMap(sel) {
    const el = $('map'); el.classList.remove('hide');
    const w = el.clientWidth || 320, h = 240, v = C.mapView(S.options.map(o => o.pts), w, h);
    const tiles = v.tiles.map(t => '<img alt="" onerror="this.remove()" style="left:' + t.left + 'px;top:' + t.top + 'px" src="https://api.tomtom.com/map/1/tile/basic/main/' +
      t.z + '/' + t.x + '/' + t.y + '.png?key=' + encodeURIComponent(S.key) + '">').join('');
    const order = v.paths.map((_, i) => i).sort((a, b) => (a === sel) - (b === sel)); // chosen route on top
    const lines = order.map(i => '<polyline data-i="' + i + '" class="' + (i === sel ? 'sel' : '') + '" points="' + v.paths[i].join(' ') + '"/>').join('');
    const dot = (p, color) => '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="6" fill="' + color + '"/>';
    const main = v.paths[sel];
    el.innerHTML = tiles + '<svg width="' + w + '" height="' + h + '">' + lines + dot(main[0], '#30a46c') + dot(main[main.length - 1], '#e5484d') + '</svg><span class="tt">' + credit + '</span>';
  }
  $('map').onclick = e => { const i = e.target && e.target.getAttribute && e.target.getAttribute('data-i'); if (i != null) userPick(+i); };
  function getFix() {
    return new Promise((res, rej) => {
      if (!navigator.geolocation) return rej(new Error('This phone has no GPS available. Type a From address instead.'));
      navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lon: p.coords.longitude }), e => rej(new Error(e.code === 1 ? 'Location is not allowed. Allow it for this app in your phone settings, or type a From address.' : 'Your position could not be found. Try again with a clear view of the sky, or type a From address.')), { enableHighAccuracy: true, timeout: 15000 });
    });
  }

  // ---------- alerts: sound + voice ----------
  let actx = null;
  function unlockAudio() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch (e) {}
    try { if (window.speechSynthesis) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } } catch (e) {}
  }
  function chime(urgent) {
    if (!actx) return;
    const seq = urgent ? [880, 660, 880, 660] : [660, 880];
    seq.forEach((f, i) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = f; o.type = 'sine'; o.connect(g); g.connect(actx.destination);
      const t = actx.currentTime + i * 0.22; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.start(t); o.stop(t + 0.22);
    });
  }
  // We hold the queue ourselves and hand the browser one sentence at a time, so an urgent alert
  // can jump ahead without throwing away the ones not yet spoken.
  let sayQueue = [], saying = null;
  function speak(t, urgent) { sayAll([t], urgent); }
  function sayAll(texts, urgent) {
    if (!cfg.voice || !window.speechSynthesis) return;
    const items = texts.map(t => ({ t, urgent: !!urgent }));
    if (!urgent) sayQueue.push(...items);
    else {
      let i = 0; while (i < sayQueue.length && sayQueue[i].urgent) i++; // behind urgent ones already waiting
      sayQueue.splice(i, 0, ...items);
      if (saying && !saying.urgent) { sayQueue.splice(i + items.length, 0, { t: saying.t, urgent: false }); stopSaying(); } // repeat it afterwards
    }
    sayNext();
  }
  function sayNext() {
    if (saying || !sayQueue.length) return;
    const item = saying = sayQueue.shift();
    const done = () => { if (saying !== item) return; clearTimeout(item.timer); saying = null; sayNext(); };
    try {
      const u = item.u = new SpeechSynthesisUtterance(item.t); u.rate = 1.0; u.volume = 1; u.onend = u.onerror = done;
      item.timer = setTimeout(done, 4000 + item.t.length * 120); // some phones never report the end
      speechSynthesis.speak(u);
    } catch (e) { done(); }
  }
  function stopSaying() {
    if (saying) clearTimeout(saying.timer);
    saying = null; try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (e) {}
  }
  function hush() { sayQueue = []; stopSaying(); }
  function buzz(urgent) { if (navigator.vibrate) try { navigator.vibrate(urgent ? [300, 100, 300, 100, 300] : [300, 100, 300]); } catch (e) {} }
  // Hazards found together are spoken nearest first.
  function announce(due) {
    if (!due.length) return;
    const urgent = due.some(x => x.inc.kind === 'crash' || x.inc.kind === 'closure');
    chime(urgent); sayAll(due.map(x => C.say(x.inc, x.d)), urgent); buzz(urgent);
  }
  // Drawn icons, one stroke weight. Hazard kinds from core.js, plus the app's own states.
  const ICON = {
    crash: '<path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 9.5v4.5"/><path d="M12 17v.1"/>',
    closure: '<circle cx="12" cy="12" r="8.5"/><path d="M7.5 12h9"/>',
    lane: '<path d="M5 3v18M19 3v18"/><path d="m9 9 6 6M15 9l-6 6"/>',
    work: '<path d="M10 4h4l4.5 15h-13z"/><path d="M7.6 12h8.8"/><path d="M3 20h18"/>',
    jam: '<path d="m5 11 1.6-5h10.8L19 11"/><path d="M3.5 11h17v6h-17z"/><path d="M7 17v2.5M17 17v2.5"/>',
    stalled: '<path d="M14.6 6.4a4 4 0 0 0-5 5L4 17l3 3 5.6-5.6a4 4 0 0 0 5-5L15 12l-2.6-.4L12 9z"/>',
    hazard: '<path d="M12 3c3.5 4.4 6 7.6 6 10.5a6 6 0 0 1-12 0C6 10.6 8.5 7.4 12 3z"/>',
    other: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 8v.1"/>',
    ok: '<circle cx="12" cy="12" r="8.5"/><path d="m8.2 12.4 2.6 2.6 5-5.2"/>',
    gps: '<path d="M8.4 5.2A6 6 0 0 1 18 10c0 1.6-.6 3.2-1.4 4.6M14 18.6c-1 1.2-2 2-2 2s-6-5.1-6-10.6c0-.9.2-1.7.5-2.5"/><path d="m3 3 18 18"/>',
    net: '<path d="M4 20v-3M9 20v-6M14 20v-4M19 20V9"/><path d="m3 3 18 18"/>',
    route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 16V9.5A3.5 3.5 0 0 1 9.5 6H12M18 8v6.5a3.5 3.5 0 0 1-3.5 3.5H12"/><path d="m3 3 18 18"/>'
  };
  const icon = k => ICON[k] ? '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' + ICON[k] + '</svg>' : '';
  // One banner write, so no line from an earlier state is left behind.
  function setBanner(cls, title, dist, text, worst, warn, ic) {
    $('bIcon').innerHTML = icon(ic);
    $('banner').className = cls; $('bTitle').textContent = title; $('bDist').textContent = dist || ''; $('bText').textContent = text || '';
    $('bWorst').textContent = worst ? worst.text : ''; $('bWorst').className = worst ? worst.cls : '';
    $('bWarn').textContent = warn || '';
  }
  // The test alert: shows the drive screen for a moment with no trip running.
  function raise(a) {
    $('drive').classList.remove('hide'); $('setup').classList.add('hide'); $('demoTag').classList.add('hide');
    setBanner('org', a.title, a.dist, a.text, null, '', a.kind); $('ahead').innerHTML = '';
    chime(true); speak(a.speak, true); buzz(true);
    setTimeout(() => { if (!S.trip) { $('drive').classList.add('hide'); $('setup').classList.remove('hide'); } }, 6000);
  }
  // Says once when the app can no longer watch the road, and once when it can again. Silence must never mean "broken".
  const WARN = {
    gps: ['GPS lost. Hazards ahead may be missed.', 'GPS is back.'],
    route: ['Off route. Hazards on this road are not being checked.', 'Watching your route again.'],
    offline: ['Alerts offline. Traffic cannot be checked.', 'Alerts are back online.']
  };
  function warnings() {
    const now = {
      gps: S.gpsDenied || gpsOld() || (S.gpsFail && Date.now() - S.fixAt > FIX_MS), // a brief dropout is only shown
      route: S.off && S.rerouteFail, // a reroute that works stays silent
      offline: S.apiFail > 1 || stale()
    };
    for (const k of Object.keys(WARN)) {
      if (!!now[k] === S.warned.has(k)) continue;
      if (now[k]) { S.warned.add(k); chime(false); buzz(false); speak(WARN[k][0]); }
      else { S.warned.delete(k); speak(WARN[k][1]); }
    }
  }

  // ---------- trip ----------
  $('depart').onclick = () => depart();
  async function depart(resume) {
    if (!S.route) return;
    closeAsk(); hideToast(); readCfgUi(); unlockAudio();
    const gen = ++S.gen; lastIncidents = []; clearPark(); S.lastOk = 0; S.planned = S.route;
    S.trip = true; S.alerts = new Map(); S.along = 0; S.lastSeg = 0; S.offCount = 0; S.apiFail = 0; S.reroutedAt = 0; S.lastReroute = 0; S.off = false; S.rerouting = false; S.tripNo++;
    S.hadHazard = false; if (resume) { S.alerts = resume.alerts; S.hadHazard = resume.hadHazard; } S.pos = null; S.fixAt = Date.now(); S.gpsFail = false; S.gpsDenied = false; S.rerouteFail = false; S.warned = new Set();
    $('setup').classList.add('hide'); $('drive').classList.remove('hide');
    $('demoTag').classList[cfg.demo ? 'remove' : 'add']('hide'); $('ahead').innerHTML = '';
    setBanner('ok', resume ? 'Trip resumed' : 'Trip started', '', 'Watching the road with you.', null, '', 'ok');
    speak((cfg.demo ? 'Demo trip' : 'Trip') + (resume ? ' resumed.' : ' started. Watching the road with you.'));
    let wake = null;
    try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) {}
    if (gen !== S.gen) { try { if (wake) wake.release(); } catch (e) {} return; } // ended while waiting
    S.wake = wake;
    if (cfg.demo) startDemo(); else startGps();
    S.fixT = setInterval(evaluate, 15000); // notices when positions stop coming
    poll(); S.pollT = setInterval(poll, cfg.poll * 1000);
  }
  // The test alert shows this screen with no trip running: then just close it and leave any plan alone.
  // Ending by hand can be undone for a few seconds: the same route carries on, and hazards already announced stay quiet.
  $('end').onclick = () => {
    if (!S.trip) { hush(); $('drive').classList.add('hide'); $('setup').classList.remove('hide'); return; }
    const was = { route: S.planned || S.route, alerts: S.alerts, hadHazard: S.hadHazard };
    endTrip(); speak('Trip ended.');
    toast('Trip ended.', () => { S.route = was.route; depart(was); }, UNDO_MS);
  };
  let toastT = null;
  function toast(text, undo, ms) {
    clearTimeout(toastT); $('toastText').textContent = text;
    $('toastUndo').classList[undo ? 'remove' : 'add']('hide');
    $('toastUndo').onclick = () => { hideToast(); if (undo) undo(); };
    $('toast').classList.remove('hide'); toastT = setTimeout(hideToast, ms);
  }
  function hideToast() { clearTimeout(toastT); $('toast').classList.add('hide'); }
  function endTrip() {
    S.gen++; S.trip = false; clearPark(); clearInterval(S.pollT); clearInterval(S.demoT); clearInterval(S.fixT);
    if (S.watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(S.watchId);
    S.watchId = null; try { if (S.wake) S.wake.release(); } catch (e) {} S.wake = null;
    hush();
    $('drive').classList.add('hide'); $('setup').classList.remove('hide');
    if (S.planned) S.route = S.planned; // a reroute starts mid-trip; DEPART must use the route on screen
    S.planned = null;
  }
  document.addEventListener('visibilitychange', async () => {
    if (!S.trip || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
    const trip = S.tripNo;
    let wake = null;
    try { wake = await navigator.wakeLock.request('screen'); } catch (e) { return; }
    if (!S.trip || trip !== S.tripNo) { try { wake.release(); } catch (e) {} return; } // ended while waiting
    S.wake = wake;
  });

  function startGps() {
    if (!navigator.geolocation) { $('gps').textContent = 'No GPS'; S.gpsFail = S.gpsDenied = true; return; }
    S.watchId = navigator.geolocation.watchPosition(p => {
      onFix({ lat: p.coords.latitude, lon: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading, acc: p.coords.accuracy });
    }, e => {
      $('gps').textContent = e.code === 1 ? 'Location not allowed' : 'Looking for GPS';
      if (e.code === 1) S.gpsDenied = true;
      if (e.code !== 3) S.gpsFail = true; // a timeout (3) is also normal while stopped, so that one is judged by age
      evaluate();
    }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }
  function startDemo() {
    let along = 0; const rt = S.route;
    S.demoT = setInterval(() => {
      along += 27 * cfg.demoSpeed; // ~60 mph in m/s * multiplier, 1 tick = 1 s
      if (along >= rt.total) { along = rt.total - 1; }
      const i = C.segAt(rt.cum, along), a = rt.pts[i], b = rt.pts[i + 1], f = (along - rt.cum[i]) / Math.max(1, rt.cum[i + 1] - rt.cum[i]);
      onFix({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, speed: 27, acc: 5, demo: true });
    }, 1000);
  }

  function onFix(p) {
    if (!S.trip) return;
    S.pos = p; S.fixAt = Date.now(); S.gpsFail = false; S.gpsDenied = false; const rt = S.route;
    let r = C.locate(rt.pts, rt.cum, p, S.lastSeg - 30, C.segAt(rt.cum, S.along + 4000));
    if (r.d > 300) r = C.locate(rt.pts, rt.cum, p, 0, null);
    if (r.d <= 300) { S.offCount = 0; S.off = false; S.rerouteFail = false; S.lastSeg = r.seg; S.along = Math.max(r.along, 0); }
    const left = Math.max(0, rt.total - S.along);
    const toDest = C.hav(p, rt.pts[rt.pts.length - 1]);
    // Near the destination, leaving the route is normal (lots, docks, side entrances): don't reroute.
    if (r.d > 300 && !(p.acc > 100) && !(left < NO_REROUTE_M && toDest < NO_REROUTE_M)) { S.offCount++; if (S.offCount >= 3) reroute(); }
    $('gps').textContent = p.demo ? 'Demo position' : p.acc > 100 ? 'GPS weak' : 'GPS ok';
    $('sLeft').textContent = Math.round(left / C.MI);
    const mins = rt.time * (left / rt.total) / 60; const eta = new Date(Date.now() + mins * 60000);
    $('sEta').textContent = eta.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    $('sSpd').textContent = p.speed != null && p.speed >= 0 ? Math.round(p.speed * 2.23694) : '--';
    if (checkArrival(p, left, toDest)) arrive();
    else evaluate();
  }
  // `left` is distance along the route, `toDest` is straight line. Both matter: a route can pass
  // close to its destination long before it gets there.
  function checkArrival(p, left, toDest) {
    if (p.acc > 100) { // too rough to judge arrival, but clear movement still cancels the parking timer
      if (S.park && C.hav(p, S.park) > PARK_M + p.acc) clearPark();
      return false;
    }
    const last = left < ZONE_M, close = left < 4 * ZONE_M;
    if (close && toDest < AT_M) return true;
    if (!((last && toDest < PARK_ZONE_M) || (close && toDest < 150))) { clearPark(); return false; }
    if (!S.park || C.hav(p, S.park) > PARK_M) {
      clearPark(); S.park = { lat: p.lat, lon: p.lon, t: Date.now() };
      S.parkT = setTimeout(arrive, PARK_MS); // a parked phone may stop sending positions
      return false;
    }
    return Date.now() - S.park.t >= PARK_MS;
  }
  function clearPark() { clearTimeout(S.parkT); S.parkT = null; S.park = null; }
  function arrive() {
    if (!S.trip) return;
    endTrip(); // cancels speech, so speak afterwards
    msg('planMsg', 'You have arrived. Trip ended.'); toast('You have arrived. Trip ended.', null, 10000);
    speak('You have arrived.');
  }
  // Silent: no voice; the banner only stops saying "Route clear" meanwhile. Hazards already announced stay announced.
  async function reroute() {
    if (!S.pos) return;
    if (Date.now() - S.lastReroute < REROUTE_GAP_MS) { if (!S.rerouting) S.off = true; return; }
    S.lastReroute = Date.now(); S.offCount = 0; S.rerouting = true;
    const gen = S.gen, p = S.pos;
    const heading = p.speed > 2 && p.heading != null && p.heading >= 0 ? Math.round(p.heading) % 360 : null;
    try {
      const rt = await calcRoute({ lat: p.lat, lon: p.lon }, S.route.dest, S.route.truck, S.route.avoid, heading).then(list => list[0]);
      if (gen !== S.gen) return;
      S.gen++; // polls still running for the old route no longer count
      rt.from = S.route.from; S.route = rt; S.along = 0; S.lastSeg = 0; S.reroutedAt = Date.now(); S.lastOk = 0; S.off = false; S.rerouting = false; S.rerouteFail = false;
      poll();
    } catch (e) { if (gen === S.gen) { S.off = true; S.rerouting = false; S.rerouteFail = true; $('chk').textContent = 'Reroute failed: ' + e.message; evaluate(); } }
  }

  // ---------- incident polling ----------
  let lastIncidents = [];
  async function poll() {
    const gen = S.gen;
    if (!S.trip || S.polling === gen) return; S.polling = gen;
    try {
      const rt = S.route, to = S.along + (cfg.look + 5) * C.MI;
      const boxes = C.chunkBoxes(rt.pts, rt.cum, S.along, to);
      const found = await fetchIncidents(boxes);
      if (gen !== S.gen) return;
      lastIncidents = found;
      const live = new Set(lastIncidents.map(i => i.id));
      for (const id of [...S.alerts.keys()]) if (!live.has(id)) S.alerts.delete(id); // cleared upstream: forget it
      S.apiFail = 0; S.lastOk = Date.now(); $('chk').textContent = 'Checked ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) +
        (Date.now() - S.reroutedAt < 120000 ? ', route updated' + (rt.uses.length ? ' (uses ' + rt.uses.join(', ') + ')' : '') : '');
      evaluate();
    } catch (e) {
      if (gen !== S.gen) return;
      S.apiFail++; $('chk').textContent = 'Alerts offline: ' + e.message;
      if (S.apiFail === 1) setTimeout(() => { if (gen === S.gen) poll(); }, RETRY_MS); // one early retry, so a lasting failure is spoken soon
      evaluate(); // never leave "Route clear" on screen while checks fail
    } finally { if (S.polling === gen) S.polling = null; }
  }
  const SHOWN = 6;
  function evaluate() {
    if (!S.trip || !S.route) return;
    const rt = S.route;
    const ctx = { pts: rt.pts, cum: rt.cum, alongPos: S.along, tol: TOL_M,
      segFrom: C.segAt(rt.cum, Math.max(0, S.along - 200)), segTo: C.segAt(rt.cum, S.along + cfg.look * C.MI) + 1 };
    const ahead = [];
    for (const inc of lastIncidents) {
      if (!C.isRelevant(inc, cfg.kinds)) continue;
      let d = C.incidentAhead(inc.geometry, ctx);
      if (d == null || d > cfg.look * C.MI) continue;
      // Only incidents on the roads we are actually driving.
      const on = C.onRoute(inc, S.along + d, rt.spans);
      if (on !== true) {
        // Road unknown: demand a tight match along the route. A different road number is usually a cross street or
        // ramp, but can be our own road under another number, so there the incident must clearly follow the route.
        d = C.incidentAhead(inc.geometry, Object.assign({}, ctx, on === null ? { tol: 40, minFrac: 0.5 } : { tol: 40, minFrac: 0.8, follow: true }));
        if (d == null || d > cfg.look * C.MI) continue;
      }
      ahead.push({ inc, d });
    }
    ahead.sort((a, b) => a.d - b.d);
    C.linkCauses(ahead, ctx);
    const due = []; // announced together, so one alert cannot cut off another
    for (const { inc, d } of ahead) {
      const st = S.alerts.get(inc.id) || { seen: false, near: false };
      const urgent = inc.kind === 'crash' || inc.kind === 'closure';
      if (!st.seen) {
        st.seen = true; if (d <= NEAR_M) st.near = true;
        due.push({ inc, d });
      } else if (!st.near && d <= NEAR_M) {
        st.near = true;
        due.push({ inc, d });
      }
      S.alerts.set(inc.id, st);
    }
    announce(due);
    updateBanner(ahead); warnings();
    const gone = lost();
    const box = $('ahead'); box.innerHTML = '';
    const note = t => { const e = document.createElement('div'); e.className = 'it note'; e.textContent = t; box.appendChild(e); };
    if (gone && ahead.length) note(S.off && !S.gpsFail && !gpsOld() ? 'On the old route:' : 'Last known hazards:');
    // The nearest hazard is already in the large box, so the list starts with the next one.
    const list = gone ? ahead : ahead.slice(1);
    if (!gone && ahead.length === 1) note('Nothing else reported ahead.');
    list.slice(0, SHOWN).forEach(({ inc, d }) => {
      const row = document.createElement('div'); row.className = 'it ' + C.severity(inc);
      const ic = document.createElement('span'); ic.className = 'ic'; ic.innerHTML = icon(ICON[inc.kind] ? inc.kind : 'other'); row.appendChild(ic);
      const k = document.createElement('span'); k.className = 'k'; const dm = C.delayText(inc.delaySec).replace('about ', '~').replace(' minutes', ' min').replace(' minute', ' min'); const why = C.causeText(inc); k.textContent = inc.label + (why ? ', ' + why : '') + (inc.road ? ' ' + roadText(inc) : '') + (dm ? ' (' + dm + ')' : '');
      const m = document.createElement('span'); m.textContent = gone ? '' : fmtMi(d); // without a position the distances mean nothing
      row.appendChild(k); row.appendChild(m); box.appendChild(row);
    });
    if (list.length > SHOWN) note('and ' + (list.length - SHOWN) + ' more farther ahead');
  }
  function fmtMi(d) { const mi = d / C.MI; return (Math.round(mi * 10) < 100 ? mi.toFixed(1) : Math.round(mi)) + ' mi'; } // 9.97 is 10 mi, not 10.0
  const roadText = inc => inc.road.replace(/-/g, '\u2011'); // keeps I-24 on one line
  const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function gpsOld() {
    const stopped = S.pos && S.pos.speed != null && S.pos.speed < 1;
    return Date.now() - S.fixAt > (stopped ? FIX_STOPPED_MS : FIX_MS);
  }
  const stale = () => S.lastOk && Date.now() - S.lastOk > 2 * cfg.poll * 1000 + 30000;
  // We do not know where the truck is, so hazard distances mean nothing. Shown even when hazards are listed.
  function lost() {
    if (S.gpsFail || gpsOld())
      return { cls: 'sys', ic: 'gps', title: 'No GPS', text: S.gpsDenied ? 'Location is not allowed for this app. Once parked, allow it in your phone settings.' : 'Your position stopped updating, so hazards ahead may be missed. The app keeps trying.' };
    if (S.off) return { cls: 'sys', ic: 'route', title: 'Off route', text: 'No new route yet, so hazards on this road are not checked. The app keeps trying.' };
    return null;
  }
  // What to say when no hazard is listed. "Route clear" needs a known position and a recent successful check.
  function quiet() {
    const l = lost(); if (l) return l;
    if (S.rerouting) return { cls: '', title: 'Rerouting', text: 'Getting a new route.' };
    if (S.apiFail || stale()) return { cls: 'sys', ic: 'net', title: 'Alerts offline', text: 'Traffic cannot be checked, usually because of weak signal.' + (S.lastOk ? ' Last checked ' + clock(S.lastOk) + '.' : '') + ' The app keeps trying.' };
    if (!S.pos) return { cls: '', title: 'Waiting for GPS', text: 'Finding your position.' };
    if (!S.lastOk) return { cls: '', title: 'Checking route', text: 'Waiting for the first traffic check.' };
    const t = 'Nothing reported for the next ' + cfg.look + ' miles.';
    return { cls: 'ok', ic: 'ok', title: 'Route clear', text: t };
  }
  function routeWarning() { return S.route && S.route.uses.length ? 'Route uses ' + S.route.uses.join(', ') : ''; }
  const RANK = { yel: 1, org: 2, red: 3 };
  // The nearest hazard that is more serious than the one on the banner, if any.
  function worstAhead(ahead) {
    const rank = x => RANK[C.severity(x.inc)], w = ahead.reduce((a, b) => rank(b) > rank(a) ? b : a);
    return w === ahead[0] ? null : { cls: C.severity(w.inc), text: 'Worst ahead: ' + w.inc.label.replace(/\b[a-z]/g, c => c.toUpperCase()) + ', ' + fmtMi(w.d).replace(' ', '\u00a0') };
  }
  function updateBanner(ahead) {
    if (!ahead.length || lost()) {
      const q = quiet();
      // The hazards are gone or passed: say so once. Other quiet states (offline, rerouting) wait for Route clear.
      if (q.title === 'Route clear' && S.hadHazard) { S.hadHazard = false; speak('Route clear. ' + q.text); }
      return setBanner(q.cls, q.title, '', [q.text, routeWarning()].filter(Boolean).join('\n'), null, '', q.ic);
    }
    S.hadHazard = true;
    const { inc, d } = ahead[0], dt = C.delayText(inc.delaySec);
    setBanner(C.severity(inc), inc.label + ' ahead', fmtMi(d),
      [C.causeText(inc), dt ? 'Delay ' + dt : '', inc.road && roadText(inc), routeWarning()].filter(Boolean).join('\n'), worstAhead(ahead),
      S.apiFail || stale() ? 'Alerts offline. ' + (S.lastOk ? 'Last checked ' + clock(S.lastOk) : 'Not checked yet') : '', ICON[inc.kind] ? inc.kind : 'other');
  }

  // ---------- tutorial ----------
  // Shown once to a new user after the terms, and again from the top of the User Guide. Each step marks one part of the screen.
  const TOUR = [
    { t: 'Welcome to Traffic Scout', x: 'It watches your route and speaks up about crashes, closures and delays ahead. It does not give turn-by-turn directions, so keep your usual navigation app.' },
    { el: 'keyCard', key: true, t: 'Add your TomTom key', x: 'Paste your key, tap Save Key, then tap Test Key. It stays on this phone. Once it works, it moves into Settings.' },
    { el: ['label[for=from]', 'from', 'useGps', 'to'], t: 'From and To', x: 'Type where you are going in To. Leave Start From My Current Location ticked to start where you are, or type a starting address in From.' },
    { el: 'optBox', t: 'Route options', x: 'Open Route Options to turn on Tractor Trailer Routing or change what the route avoids.' },
    { el: 'plan', t: 'Plan, pick, depart', x: 'Tap Plan Route, pick option A, B or C, then tap DEPART. Mount the phone and keep the app open while you drive.', fresh: ' After your first route, Saved Routes and Quick Routes appear here too.' },
    { el: ['label[for=saved]', 'saved', 'save', 'del'], t: 'Saved routes', x: 'For a trip you make often, tap Save Route and give it a name. Next time, pick it here and tap Plan Route. Delete removes the one picked.' },
    { el: 'quicks', t: 'Quick Routes', x: 'Save a route, then tap a Quick Routes button to link it. After that, one tap starts the trip.' },
    { el: 'setSum', t: 'Settings', x: 'Alert distance, sounds and Quick Routes are in Settings. To see this tutorial again, open the User Guide below.' }
  ];
  let tour = null; // { steps, i }
  // The box around a step's parts (ids or selectors), or null when there is nothing to mark.
  function tourRect(st) {
    const rs = [].concat(st.el || []).map(k => $(k) || document.querySelector(k)).filter(e => e && e.getBoundingClientRect && e.offsetParent !== null).map(e => e.getBoundingClientRect());
    if (!rs.length) return null;
    const top = Math.min(...rs.map(r => r.top)), left = Math.min(...rs.map(r => r.left)), bottom = Math.max(...rs.map(r => r.bottom)), right = Math.max(...rs.map(r => r.right));
    return { top, left, bottom, right, width: right - left, height: bottom - top };
  }
  function firstTour() { if (!store.get('ha_tour', false) && !S.key && $('gate').classList.contains('hide')) startTour(); }
  function startTour() {
    if (S.trip) return;
    // The key step only while the key still needs adding; afterwards it lives in Settings.
    $('planBox').open = true;
    // Parts not on screen yet (the key once it works, saved routes before the first route) are left out.
    tour = { steps: TOUR.filter(s => !s.el || tourRect(s)), i: 0 };
    $('tour').classList.remove('hide'); $('setup').inert = true;
    addEventListener('scroll', placeTour, { passive: true }); addEventListener('resize', placeTour);
    tourStep();
  }
  function tourStep() {
    const st = tour.steps[tour.i], last = tour.i === tour.steps.length - 1;
    $('tourStep').textContent = 'Step ' + (tour.i + 1) + ' of ' + tour.steps.length;
    $('tourTitle').textContent = st.t; $('tourText').textContent = st.x + (st.fresh && $('setup').classList.contains('fresh') ? st.fresh : '');
    $('tourNext').textContent = last ? 'Done' : 'Next';
    $('tourSkip').classList[last ? 'add' : 'remove']('hide');
    const r = tourRect(st);
    $('tourCard').className = '';
    if (r) {
      // Centre the part in the room above the card, so the card can stay at the bottom.
      const room = innerHeight - $('tourCard').offsetHeight - 24;
      const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
      scrollTo({ top: scrollY + r.top - Math.max(12, (room - r.height) / 2), behavior: calm ? 'auto' : 'smooth' });
    }
    placeTour();
    if ($('tourNext').focus) $('tourNext').focus();
  }
  // Called on scroll too, so the ring follows its part while the page moves.
  function placeTour() {
    if (!tour) return;
    const r = tourRect(tour.steps[tour.i]), ring = $('tourRing'), card = $('tourCard');
    if (!r) { ring.className = 'none'; Object.assign(ring.style, { top: '50%', left: '50%', width: '0px', height: '0px' }); card.className = ''; return; }
    const pad = 6;
    ring.className = '';
    Object.assign(ring.style, { top: r.top - pad + 'px', left: r.left - pad + 'px', width: r.width + 2 * pad + 'px', height: r.height + 2 * pad + 'px' });
    // The card sits at the bottom, or at the top when the part is low on the page and only fits there.
    const ch = card.offsetHeight + 24, below = r.bottom + pad <= innerHeight - ch, above = r.top - pad >= ch;
    card.className = !below && above ? 'top' : '';
  }
  function endTour() {
    if (!tour) return;
    tour = null; store.set('ha_tour', true);
    removeEventListener('scroll', placeTour); removeEventListener('resize', placeTour);
    $('tour').classList.add('hide'); $('setup').inert = false;
  }
  $('tourNext').onclick = () => { if (tour.i < tour.steps.length - 1) { tour.i++; tourStep(); } else endTour(); };
  $('tourSkip').onclick = endTour;
  $('tourAgain').onclick = startTour;
  document.addEventListener('keydown', e => { if (tour && e.key === 'Escape') endTour(); });
  firstTour();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
