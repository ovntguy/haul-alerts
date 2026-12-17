(function (root) {
  const R = 6371000;
  const MI = 1609.344;

  function hav(a, b) {
    const k = Math.PI / 180;
    const dLat = (b.lat - a.lat) * k, dLon = (b.lon - a.lon) * k;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  function buildCum(pts) {
    const c = [0];
    for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + hav(pts[i - 1], pts[i]));
    return c;
  }

  function toXY(p, lat0) {
    const k = Math.PI / 180;
    return { x: p.lon * k * R * Math.cos(lat0 * k), y: p.lat * k * R };
  }

  // Nearest point on the route polyline, searching segments from..to.
  function locate(pts, cum, p, from, to) {
    from = Math.max(0, from | 0);
    to = Math.min(pts.length - 1, to == null ? pts.length - 1 : to);
    const P = toXY(p, p.lat);
    let best = { d: Infinity, seg: from, along: cum[from] || 0 };
    for (let i = from; i < to; i++) {
      const A = toXY(pts[i], p.lat), B = toXY(pts[i + 1], p.lat);
      const dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy;
      let t = L2 ? ((P.x - A.x) * dx + (P.y - A.y) * dy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(P.x - (A.x + t * dx), P.y - (A.y + t * dy));
      if (d < best.d) best = { d, seg: i, along: cum[i] + t * (cum[i + 1] - cum[i]) };
    }
    return best;
  }

  // Index of the segment that contains distance `along`.
  function segAt(cum, along) {
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= along) lo = mid; else hi = mid - 1;
    }
    return Math.min(lo, cum.length - 2);
  }

  // Bounding boxes covering the route between two distances, each chunk kept small
  // (TomTom limits one incident request to 10,000 km2).
  function chunkBoxes(pts, cum, fromAlong, toAlong, chunkM, pad) {
    chunkM = chunkM || 25000; pad = pad == null ? 0.02 : pad;
    const boxes = [];
    let i = segAt(cum, fromAlong);
    const end = segAt(cum, Math.min(toAlong, cum[cum.length - 1]));
    let box = null, start = cum[i];
    for (; i <= end + 1 && i < pts.length; i++) {
      const p = pts[i];
      if (!box) { box = [p.lon, p.lat, p.lon, p.lat]; start = cum[i]; }
      box[0] = Math.min(box[0], p.lon); box[1] = Math.min(box[1], p.lat);
      box[2] = Math.max(box[2], p.lon); box[3] = Math.max(box[3], p.lat);
      if (cum[i] - start >= chunkM) { boxes.push(box); box = [p.lon, p.lat, p.lon, p.lat]; start = cum[i]; }
    }
    if (box) boxes.push(box);
    return boxes.map(b => [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]);
  }

  function flatCoords(g) {
    if (!g || !g.coordinates) return [];
    const c = g.coordinates;
    if (g.type === 'Point') return [c];
    if (g.type === 'LineString' || g.type === 'MultiPoint') return c;
    if (g.type === 'MultiLineString') return c.flat();
    return [];
  }

  // Distance (m) from the vehicle to the nearest part of the incident that lies on the route
  // ahead, or null if the incident is not on the route ahead.
  function incidentAhead(geometry, ctx) {
    const alongs = [];
    const coords = flatCoords(geometry);
    for (const c of coords) {
      const r = locate(ctx.pts, ctx.cum, { lat: c[1], lon: c[0] }, ctx.segFrom, ctx.segTo);
      if (r.d <= ctx.tol) alongs.push(r.along);
    }
    // A crossing road only touches the route at one spot; require most of the incident to follow it.
    if (ctx.minFrac && coords.length >= 3 && alongs.length / coords.length < ctx.minFrac) return null;
    const ahead = alongs.filter(a => a >= ctx.alongPos - 100);
    if (!ahead.length) return null;
    if (alongs.some(a => a < ctx.alongPos)) return 0; // we are inside it
    return Math.max(0, Math.min(...ahead) - ctx.alongPos);
  }

  const CAT = {
    1: ['Crash', 'crash'], 2: ['Fog', 'hazard'], 3: ['Dangerous conditions', 'hazard'],
    4: ['Heavy rain', 'hazard'], 5: ['Ice', 'hazard'], 6: ['Traffic jam', 'jam'],
    7: ['Lane closed', 'lane'], 8: ['Road closed', 'closure'], 9: ['Road work', 'work'],
    10: ['High wind', 'hazard'], 11: ['Flooding', 'hazard'], 14: ['Broken down vehicle', 'stalled']
  };

  // What else TomTom lists on the same incident, by event icon category.
  const EXTRA = { 1: 'crash', 2: 'fog', 3: 'dangerous conditions', 4: 'rain', 5: 'ice', 7: 'lane closure', 8: 'road closure',
    9: 'road work', 10: 'wind', 11: 'flooding', 14: 'broken down vehicle' };
  function extraEvents(props) {
    const names = (props.events || []).map(e => e.iconCategory !== props.iconCategory && EXTRA[e.iconCategory]).filter(Boolean);
    return [...new Set(names)];
  }
  const withArticle = n => (/^(crash|lane closure|road closure|broken down vehicle)$/.test(n) ? 'a ' : '') + n;

  // A crash, closure or stalled vehicle that TomTom lists separately at the front of a jam is its likely cause.
  // ahead: [{inc, d}] where d is metres ahead along the route. Sets inc.likely on jams.
  function linkCauses(ahead, ctx) {
    const found = { crash: 'crash', closure: 'road closure', lane: 'lane closure', stalled: 'broken down vehicle' };
    for (const { inc, d } of ahead) {
      inc.likely = '';
      if (inc.kind !== 'jam' || inc.extra.length) continue; // TomTom already says why
      let front = d; // far end of the jam along the route
      for (const c of flatCoords(inc.geometry)) {
        const r = locate(ctx.pts, ctx.cum, { lon: c[0], lat: c[1] }, ctx.segFrom, ctx.segTo);
        if (r.d <= ctx.tol) front = Math.max(front, r.along - ctx.alongPos);
      }
      const hit = ahead.find(o => found[o.inc.kind] && o.d >= front - 300 && o.d <= front + 500);
      if (hit) inc.likely = found[hit.inc.kind];
    }
  }
  // Short note for the screen: the cause of a jam, or what else is listed with another hazard.
  function causeText(inc) {
    if (inc.kind === 'jam') {
      if (inc.extra && inc.extra.length) return 'due to ' + inc.extra.join(', ');
      return inc.likely ? 'likely due to ' + inc.likely : '';
    }
    return inc.extra && inc.extra.length ? 'also ' + inc.extra.join(', ') : '';
  }

  // Banner colour follows delay: red over 30 min, orange 10 to 30, yellow under 10. Closures are always red;
  // a crash with no reported delay is orange.
  function severity(inc) {
    if (inc.kind === 'closure' || inc.delaySec > 30 * 60) return 'red';
    if (inc.delaySec >= 10 * 60 || (inc.kind === 'crash' && !inc.delaySec)) return 'org';
    return 'yel';
  }

  function classify(props) {
    const events = (props.events || []).map(e => e.description).filter(Boolean);
    const text = events.join('; ');
    let [label, kind] = CAT[props.iconCategory] || ['Incident', 'other'];
    if (kind === 'work' && /lane/i.test(text)) { label = 'Lane closure (road work)'; kind = 'lane'; }
    if (kind === 'crash' && /lane/i.test(text) && !/crash|accident/i.test(label)) kind = 'crash';
    return { label, kind, text };
  }

  function isRelevant(inc, kinds) {
    if (!kinds[inc.kind]) return false;
    if (inc.kind === 'jam' && !(inc.magnitude >= 2 || inc.delaySec >= 180)) return false;
    return true;
  }

  function normalize(raw) {
    const p = raw.properties || {};
    const c = classify(p);
    return {
      id: p.id || JSON.stringify(raw.geometry).slice(0, 60),
      kind: c.kind, label: c.label, text: c.text, extra: extraEvents(p), likely: '',
      magnitude: p.magnitudeOfDelay || 0,
      delaySec: p.delay || 0,
      lengthM: p.length || 0,
      road: (p.roadNumbers || []).join(' / '),
      roads: (p.roadNumbers || []).map(normRoad).filter(Boolean),
      from: p.from || '', to: p.to || '',
      geometry: raw.geometry
    };
  }

  function milesText(m) {
    const mi = m / MI;
    if (mi < 0.25) return 'right now';
    return 'in ' + (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' miles';
  }

  function phrase(inc, distM, near) {
    let s = inc.label + ' ' + milesText(distM);
    if (inc.road) s += ' on ' + inc.road;
    if (!near) {
      if (inc.from && inc.to) s += ', ' + inc.from + ' to ' + inc.to;
      else if (inc.from) s += ', near ' + inc.from;
      if (inc.lengthM >= 800) s += ', ' + (inc.lengthM / MI).toFixed(1) + ' miles long';
      if (inc.delaySec >= 120) s += '. Delay about ' + Math.round(inc.delaySec / 60) + ' minutes';
    }
    return s + '.';
  }

  // Spoken text: label and distance only, no road names.
  function say(inc, distM) {
    const mi = distM / MI;
    let w;
    if (mi < 0.25) w = 'right now';
    else if (mi < 1) w = 'in less than a mile';
    else { const r = Math.round(mi); w = 'in ' + r + (r === 1 ? ' mile' : ' miles'); }
    const dt = delayText(inc.delaySec);
    let why = '';
    if (inc.kind === 'jam' && inc.extra && inc.extra.length) why = ', due to ' + inc.extra.map(withArticle).join(' and ');
    else if (inc.kind === 'jam' && inc.likely) why = ', likely due to ' + withArticle(inc.likely);
    return inc.label + ' ahead ' + w + why + '.' + (dt ? ' Delay ' + dt + '.' : '');
  }

  // "about 12 minutes" / "about 1 hour 5 minutes"; empty when there is no usable delay.
  function delayText(sec) {
    if (!sec || sec < 60 || sec > 4 * 3600) return '';
    const m = Math.round(sec / 60);
    if (m < 60) return 'about ' + m + (m === 1 ? ' minute' : ' minutes');
    const h = Math.floor(m / 60), r = m % 60;
    return 'about ' + h + (h === 1 ? ' hour' : ' hours') + (r ? ' ' + r + (r === 1 ? ' minute' : ' minutes') : '');
  }

  function normRoad(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  // Which numbered roads the planned route uses, by distance along the route.
  function buildRoadSpans(instructions, total) {
    const ins = (instructions || []).filter(i => i && i.routeOffsetInMeters != null)
      .sort((a, b) => a.routeOffsetInMeters - b.routeOffsetInMeters);
    return ins.map((i, k) => ({
      start: i.routeOffsetInMeters,
      end: k + 1 < ins.length ? ins[k + 1].routeOffsetInMeters : total,
      roads: new Set((i.roadNumbers || []).map(normRoad).filter(Boolean))
    }));
  }
  function roadsAt(spans, along, pad) {
    const out = new Set();
    for (const s of spans || []) if (s.end >= along - pad && s.start <= along + pad) s.roads.forEach(r => out.add(r));
    return out;
  }
  // true = on a road we use, false = a different road, null = can't tell
  function onRoute(inc, along, spans) {
    if (!inc.roads || !inc.roads.length) return null;
    const mine = roadsAt(spans, along, 300);
    if (!mine.size) return null;
    return inc.roads.some(r => mine.has(r));
  }

  const api = { severity, linkCauses, causeText, normRoad, buildRoadSpans, roadsAt, onRoute, say, delayText, MI, hav, buildCum, locate, segAt, chunkBoxes, incidentAhead, classify, isRelevant, normalize, phrase, milesText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Core = api;
})(typeof window !== 'undefined' ? window : globalThis);
