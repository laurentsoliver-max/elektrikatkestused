// Kohalik server: pärib Elektrilevi andmeid, salvestab ajalugu, serveerib kaardi.
// Käivitamine: node server.js   (väliseid teeke pole vaja, Node 18+)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8321;
const REFRESH_MS = 10 * 60 * 1000; // Elektrilevi poole pöördume kõige tihemini iga 10 min
const EL = 'https://rikkekaart.elektrilevi.ee/geoserver-api/';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILES = {
  snapshot: path.join(DATA, 'snapshot.json'),
  history: path.join(DATA, 'history.json'),
  areas: path.join(DATA, 'areas.json'),
};
const COUNTY = 7638, MUNICIPALITY = 7639;

fs.mkdirSync(DATA, { recursive: true });

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    // Rikutud faili ei kirjuta vaikselt üle
    fs.renameSync(file, `${file}.rikutud-${Date.now()}`);
    console.error('Vigane fail tõsteti kõrvale:', file);
    return fallback;
  }
};
const writeJson = (file, value) => {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
};

async function getJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'outage-monitor-local/0.1' },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  const data = await res.json();
  return typeof data === 'string' ? JSON.parse(data) : data; // osa vastuseid on topelt kodeeritud
}

// Piirkondade piirid muutuvad harva, laadime ühe korra
async function loadPolygons() {
  let polys = readJson(FILES.areas, null);
  if (!polys) {
    const raw = await getJson(EL + 'content/StaticObjects');
    polys = raw.features.map((f) => ({
      id: JSON.parse(f.context)._id,
      ring: f.path.map((p) => [p.x, p.y]),
    }));
    writeJson(FILES.areas, polys);
  }
  return polys;
}

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function areaAt(point, areas) {
  const hit = areas.find((a) => inRing(point, a.ring));
  if (hit) return hit.name;
  // Rannikul või saarel võib punkt jääda piirist välja: võtame lähima piiri
  let best = null, bestD = Infinity;
  for (const a of areas) {
    for (const [x, y] of a.ring) {
      const d = ((x - point[0]) * 0.52) ** 2 + (y - point[1]) ** 2;
      if (d < bestD) { bestD = d; best = a.name; }
    }
  }
  return bestD < 0.05 ** 2 ? best : null;
}

// Samas kohas olevad võrgupunktid liidetakse, muidu kataksid nad kaardil üksteist
function mergePoints(list) {
  const byPlace = new Map();
  for (const p of list) {
    const lat = +p.y.toFixed(5), lon = +p.x.toFixed(5), key = `${lat},${lon}`;
    const old = byPlace.get(key);
    if (old) old[2] += p.w;
    else byPlace.set(key, [lat, lon, p.w]);
  }
  return [...byPlace.values()];
}

// Kaardipaanid (zoom 10), mis katavad kogu Eesti
const TILES = Array.from({ length: 25 }, (_, i) => {
  const row = (292 + i) * 1024;
  return `${row + 566}-${row + 598}`;
}).join(',');

async function fetchElektrilevi() {
  const polygons = await loadPolygons();
  const [app, objects, graph] = await Promise.all([
    getJson(EL + 'GetApplicationData'),
    getJson(EL + 'GetObjectsByTiles?zoom=10&tiles=' + TILES),
    getJson(EL + 'content/outageGraphData.json'),
  ]);
  const scope = app.scopes.p;

  const main = new Map(); // katkestuse esinduspunkt
  const parts = new Map(); // mõjutatud alajaamad
  for (const p of objects.points) {
    const c = JSON.parse(p.context);
    if (c.t === 'pr') main.set(c.rid, [p.x, p.y]);
    if (c.t === 'po') {
      // käimasolev katkestus on väljadel oid/cc, tulevased loendis us[]
      for (const u of [...(c.oid ? [c] : []), ...(c.us || [])]) {
        if (!parts.has(u.oid)) parts.set(u.oid, []);
        parts.get(u.oid).push({ x: p.x, y: p.y, w: u.cc || 1 });
      }
    }
  }
  const locate = (id) => {
    if (main.has(id)) return main.get(id);
    const list = parts.get(id);
    if (!list) return null;
    const w = list.reduce((s, p) => s + p.w, 0);
    return [list.reduce((s, p) => s + p.x * p.w, 0) / w, list.reduce((s, p) => s + p.y * p.w, 0) / w];
  };

  const named = (level) => {
    const names = new Map(scope.areas.filter((a) => a.cid === level).map((a) => [a.id, a.label]));
    return polygons.filter((p) => names.has(p.id)).map((p) => ({ name: names.get(p.id), ring: p.ring }));
  };
  const counties = named(COUNTY), municipalities = named(MUNICIPALITY);

  const outages = scope.outages.map((o) => {
    const point = locate(o.id);
    return {
      id: o.id,
      type: o.t, // f = rike, p = käimasolev plaaniline, u = tulevane plaaniline
      customers: o.cc,
      start: o.starttime || o.plannedstart || null,
      plannedEnd: o.plannedend || null,
      estEnd: o.estendtime || null,
      estimate: o.estimatedescr || null,
      reason: o.reason && o.reason !== '-' ? o.reason : null,
      lon: point ? point[0] : null,
      lat: point ? point[1] : null,
      county: point ? areaAt(point, counties) : null,
      municipality: point ? areaAt(point, municipalities) : null,
      // mõjutatud võrgupunktid: [lat, lon, klientide arv]
      points: mergePoints(parts.get(o.id) || []),
    };
  });

  const series = (key) => (graph.p.find((s) => s[key]) || {})[key] || [];
  return {
    updated: Date.now(),
    outages,
    areas: scope.areas.map((a) => ({
      id: a.id, name: a.label, level: a.cid === COUNTY ? 'county' : 'municipality',
      fault: a.fc, faultCustomers: a.fcc,
      planned: a.pc, plannedCustomers: a.pcc,
      upcoming: a.uc, upcomingCustomers: a.ucc,
    })),
    graph: { fault: series('graph_series1'), planned: series('graph_series2') },
  };
}

// Ajalugu: üks kirje katkestuse kohta; tulevasi plaanilisi ei loeta enne, kui need algavad
const history = readJson(FILES.history, { since: Date.now(), outages: {} });

function record(snapshot) {
  for (const o of snapshot.outages) {
    if (o.type === 'u') continue;
    const old = history.outages[o.id];
    history.outages[o.id] = {
      type: old && old.type === 'f' ? 'f' : o.type,
      start: o.start,
      firstSeen: old ? old.firstSeen : snapshot.updated,
      lastSeen: snapshot.updated,
      customers: Math.max(o.customers, old ? old.customers : 0),
      county: o.county || (old && old.county) || null,
      municipality: o.municipality || (old && old.municipality) || null,
      lat: o.lat, lon: o.lon,
    };
  }
  writeJson(FILES.history, history);
}

function historyStats() {
  const byCounty = {};
  for (const o of Object.values(history.outages)) {
    const name = o.county || 'Teadmata';
    const row = (byCounty[name] ||= { county: name, fault: 0, planned: 0, customers: 0 });
    row[o.type === 'f' ? 'fault' : 'planned'] += 1;
    row.customers += o.customers;
  }
  return {
    since: history.since,
    total: Object.keys(history.outages).length,
    byCounty: Object.values(byCounty).sort((a, b) => b.fault - a.fault || b.planned - a.planned),
  };
}

let snapshot = readJson(FILES.snapshot, null);
let errors = {};

// Ilmateenistuse ametlikud hoiatused (brauser neid otse pärida ei saa, CORS puudub)
let warnings = null;
async function refreshWarnings() {
  try {
    const res = await fetch('https://www.ilmateenistus.ee/ilma_andmed/xml/hoiatus.php', {
      headers: { 'User-Agent': 'outage-monitor-local/0.1' },
      signal: AbortSignal.timeout(30000),
    });
    const xml = await res.text();
    if (!res.ok || !xml.includes('<warnings')) throw new Error(`HTTP ${res.status}`);
    const decode = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]);
    warnings = [...xml.matchAll(/<warning>([\s\S]*?)<\/warning>/g)].map(([, body]) => {
      const tag = (name) => decode(body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] || '').trim();
      return { area: tag('area_est'), text: tag('content_est') };
    }).filter((w) => w.area && w.text);
  } catch (e) {
    warnings = null; // leht näitab, et hoiatusi ei saadud
    console.error('Ilmahoiatuste päring ebaõnnestus:', e.message);
  }
}

async function refreshElektrilevi() {
  try {
    snapshot = await fetchElektrilevi();
    record(snapshot);
    writeJson(FILES.snapshot, snapshot);
    delete errors.elektrilevi;
    console.log(new Date().toLocaleTimeString('et-EE'), 'Andmed uuendatud:', snapshot.outages.length, 'katkestust');
  } catch (e) {
    errors.elektrilevi = e.message;
    console.error('Elektrilevi päring ebaõnnestus:', e.message);
  }
}

function schedule() {
  // Taaskäivitus ei tee uut päringut, kui salvestatud seis on veel värske
  // (vanas vormingus seis, kus võrgupunktid puuduvad, päritakse uuesti)
  const age = snapshot && (!snapshot.outages.length || snapshot.outages[0].points) ? Date.now() - snapshot.updated : Infinity;
  const wait = age < REFRESH_MS ? REFRESH_MS - age : 0;
  setTimeout(async () => {
    await refreshElektrilevi();
    setTimeout(schedule, errors.elektrilevi ? REFRESH_MS : 0);
  }, wait);
}

// Maakondade piirid kaardi värvimiseks (hõrendatud, [lat, lon])
function countyShapes() {
  const names = new Map((snapshot?.areas || []).filter((a) => a.level === 'county' && a.id).map((a) => [a.id, a.name]));
  return readJson(FILES.areas, []).filter((p) => names.has(p.id)).map((p) => {
    const step = Math.max(1, Math.ceil(p.ring.length / 700));
    return {
      name: names.get(p.id),
      ring: p.ring.filter((_, i) => i % step === 0).map(([x, y]) => [+y.toFixed(4), +x.toFixed(4)]),
    };
  });
}

// Elektriliinid ja alajaamad OpenStreetMapist (Overpass API, ODbL). Päritakse ainult vaadatav ala.
const linesCache = new Map();
let linesActive = 0;
async function osmLines(query) {
  const [s, w, n, e] = ['s', 'w', 'n', 'e'].map((k) => Number(query.get(k) ?? NaN));
  const valid = s >= 57 && n <= 60.5 && w >= 21 && e <= 29 && n > s && e > w && n - s <= 0.31 && e - w <= 0.61;
  if (!valid) throw Object.assign(new Error('Vigane või liiga suur ala'), { status: 400 });
  const box = [s, w, n, e].map((v) => v.toFixed(3)).join(',');
  const hit = linesCache.get(box);
  if (hit && Date.now() - hit.time < 24 * 3600 * 1000) return hit.data;

  const ql = `[out:json][timeout:25];(way["power"~"^(line|minor_line|cable)$"](${box});nwr["power"~"^(substation|transformer)$"](${box}););out geom;`;
  // Avalik server on sageli hõivatud: proovime kasvavate pausidega uuesti
  let res;
  for (const pause of [0, 3000, 8000]) {
    await new Promise((r) => setTimeout(r, pause));
    res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'User-Agent': 'outage-monitor-local/0.1' },
      body: new URLSearchParams({ data: ql }),
      signal: AbortSignal.timeout(40000),
    });
    if (![429, 502, 503, 504].includes(res.status)) break;
  }
  if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
  const raw = await res.json();
  if (raw.remark) throw new Error('Overpass: ' + raw.remark); // pooliku vastuse vahemällu ei pane
  const data = { lines: [], stations: [] };
  for (const el of raw.elements) {
    const t = el.tags || {};
    if (['line', 'minor_line', 'cable'].includes(t.power)) {
      if (el.geometry) data.lines.push({ type: t.power, voltage: t.voltage || null, path: el.geometry.map((p) => [p.lat, p.lon]) });
    } else {
      const b = el.bounds;
      const at = el.lat !== undefined ? [el.lat, el.lon] : b ? [(b.minlat + b.maxlat) / 2, (b.minlon + b.maxlon) / 2] : null;
      if (at) data.stations.push({ at, name: t.name || t.ref || null });
    }
  }
  if (linesCache.size >= 200) linesCache.delete(linesCache.keys().next().value);
  linesCache.set(box, { time: Date.now(), data });
  return data;
}

const server = http.createServer((req, res) => {
  const [url, search] = req.url.split('?');
  if (url === '/api/lines') {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    // Avaliku lingi korral ei tohi võõrad saada OpenStreetMapi serverit üle koormata
    if (linesActive >= 3) return send(429, { error: 'Liinide päringuid on korraga liiga palju' });
    linesActive++;
    osmLines(new URLSearchParams(search)).then((d) => send(200, d), (e) => {
      console.error('Liinide päring ebaõnnestus:', e.message);
      send(e.status || 502, { error: e.message });
    }).finally(() => linesActive--);
  } else if (url === '/api/sites') {
    // Saitide nimekiri on ainult kohalik fail (data/sites.json), avalikku veebi see ei lähe
    const file = path.join(DATA, 'sites.json');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } else if (url === '/api/counties') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(countyShapes()));
  } else if (url === '/api/data') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ snapshot, history: historyStats(), errors, warnings }));
  } else if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    // Kohalik lisakiht (saidid/kiht.js), kui see fail selles arvutis olemas on
    let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const extra = path.join(__dirname, 'saidid', 'kiht.js');
    if (fs.existsSync(extra)) html = html.replace('</body>', `<script>${fs.readFileSync(extra, 'utf8')}</script>\n</body>`);
    res.end(html);
  } else {
    res.writeHead(404);
    res.end();
  }
});

// build.js kasutab samu funktsioone ilma serverit käivitamata
module.exports = {
  countyShapes,
  async collect() {
    await Promise.all([refreshElektrilevi(), refreshWarnings()]);
    return { snapshot, history: historyStats(), errors, warnings };
  },
};
if (process.env.NO_LISTEN) return;

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} on hõivatud: kas monitor juba töötab?` : e.message);
  process.exit(1);
});
// Ainult sellest arvutist ligipääsetav
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Katkestuste monitor: http://localhost:${PORT}`);
  schedule();
  refreshWarnings();
  setInterval(refreshWarnings, REFRESH_MS);
});
