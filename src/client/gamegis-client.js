/**
 * GameGIS tile client — a small, dependency-free browser/Node module for reading GameGIS static tiles.
 *
 * What it does (delivery only, no game logic):
 *  - reads manifest.json from the first working mirror;
 *  - finds the z13 bundles covering an area, downloads each from the mirrors in priority order
 *    (falls over to the next mirror on network error, HTTP error or checksum mismatch);
 *  - verifies the SHA-256 from the manifest, decompresses gzip, and returns GeoJSON feature groups
 *    together with the status of every z15 tile (READY / INCOMPLETE / MISSING).
 * What the game decides: what to do with INCOMPLETE/MISSING tiles, placement rules, distances, etc.
 *
 * Requirements: fetch, crypto.subtle, DecompressionStream (all modern browsers, Node >= 18).
 *
 *   import {createTileClient} from './gamegis-client.js';
 *   const tiles = createTileClient({mirrors: ['https://<owner>.github.io/gamegis-tiles/']});
 *   const area = await tiles.getArea({lat: 51.0102, lon: 11.0036, radiusM: 500});
 *   if (area.status === 'READY') use(area.data.walkableWays, area.data.buildings, ...);
 *   // area.data.pois (client >= 1.3, sites with manifest.poiLayer): points of interest, properties {class: 'poi',
 *   // poiKind, name?, tags, sourceType, sourceId}; older sites simply return an empty list.
 *   // area.data.majorRoads / area.data.waterways (client >= 1.4): busy roads and rivers/canals as lines, for the
 *   // game's own safety and reachability rules (they never change READY).
 *
 * Map data © OpenStreetMap contributors (ODbL). Applications must show this attribution.
 */
export const CLIENT_VERSION = '1.9.0'; // 1.1: request endpoint v1, precise layers, manifest mirrors; 1.2: shared nodes, groups, tileStatusAt, splitBbox; 1.3: POI group; 1.4: majorRoads, waterways; 1.5: activity everywhere the site has data; 1.6: sized requests (~1 km + needM); 1.7: transport, sidewalkStreets, landUse, occupants (V8); 1.8: full-map areas (getFullArea); 1.9: estimateFullArea, orderFullArea, fullAreaOrder (editors)
/**
 * poiKind vocabulary of POI layer v1 (manifest.poiLayer.version). Stable: values are only ever ADDED, never renamed or
 * removed — skip a kind you do not know instead of failing.
 */
export const POI_KINDS = Object.freeze(['tourism=artwork', 'tourism=viewpoint', 'tourism=attraction',
  'historic=memorial', 'historic=monument', 'historic=wayside_cross', 'historic=wayside_shrine', 'historic=boundary_stone',
  'historic=ruins', 'amenity=fountain', 'amenity=drinking_water', 'amenity=place_of_worship', 'man_made=tower',
  'man_made=water_tower', 'man_made=obelisk', 'natural=peak', 'natural=tree']);
export const SUPPORTED_MANIFESTS = ['GAMEGIS_TILE_MANIFEST_V2'];
export const ATTRIBUTION = '© OpenStreetMap contributors (ODbL)';
/** Activity reports are accepted this far outside a requested area so the area can follow the players. */
export const ACTIVITY_REACH_KM = 8;
const GROUP_NAMES = ['walkableWays', 'buildings', 'entrances', 'water', 'railways', 'power', 'restrictedAreas', 'restrictedWays', 'pois', 'majorRoads', 'waterways',
  'transport', 'sidewalkStreets', 'landUse', 'occupants'];

/** Web Mercator tile of a position. */
export function tileFor(lat, lon, z) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new TypeError('lat/lon must be numbers');
  const n = 2 ** z;
  const la = Math.max(-85.0511287798066, Math.min(85.0511287798066, lat)) * Math.PI / 180;
  const x = Math.floor((lon + 180) / 360 * n);
  const y = Math.floor((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n);
  return {z, x: Math.min(n - 1, Math.max(0, x)), y: Math.min(n - 1, Math.max(0, y))};
}

/** All tiles at zoom z intersecting a {south, west, north, east} box (e.g. a Geohash cell). */
export function tilesForBbox({south, west, north, east}, z) {
  if (![south, west, north, east].every(Number.isFinite) || south >= north || west >= east) throw new RangeError('bbox must be {south<north, west<east}');
  if ((north - south) > 0.5 || (east - west) > 0.8) throw new RangeError('bbox too large (max ~50 km)');
  const nw = tileFor(north, west, z), se = tileFor(south, east, z);
  const out = [];
  for (let x = nw.x; x <= se.x; x++) for (let y = nw.y; y <= se.y; y++) out.push({z, x, y});
  return out;
}

/** All tiles at zoom z whose square intersects the circle's bounding box (a safe superset). */
export function tilesForCircle({lat, lon, radiusM}, z) {
  if (!(radiusM > 0) || radiusM > 20000) throw new RangeError('radiusM must be 1..20000');
  const dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
  const nw = tileFor(lat + dLat, lon - dLon, z), se = tileFor(lat - dLat, lon + dLon, z);
  const out = [];
  for (let x = nw.x; x <= se.x; x++) for (let y = nw.y; y <= se.y; y++) out.push({z, x, y});
  return out;
}

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}
const joinUrl = (base, path) => base.replace(/\/?$/, '/') + path.replace(/^\//, '');

/**
 * Converts tile feature groups to classic OSM JSON elements (Map API style): nodes with lat/lon and
 * ways that reference node ids — for applications whose algorithms already consume that format.
 * - Real OSM ids are kept for nodes and ways; relation parts and generated vertices get negative ids.
 * - Polygon: the outer ring becomes a closed way; holes are emitted only with holes: 'separate'
 *   (as ways tagged {"gamegis:hole_of": "<sourceType>/<sourceId>"}), otherwise dropped (conservative).
 * - MultiPolygon / MultiLineString: one way per part with the same tags.
 * - bbox {south, west, north, east}: keep only features whose bounds intersect it.
 * - groups: only these feature groups (e.g. ['walkableWays', 'restrictedWays', 'restrictedAreas', 'water']).
 * - shareNodes (default true): one node per distinct position, like OSM topology — ~30 % fewer elements.
 * Each OSM element appears once even if it belongs to several groups.
 * - pois: one node per POI with a NEW negative id (the object may also be a building or an entrance) and tags
 *   {<kind key>: <value>, name?, "gamegis:source": "<sourceType>/<sourceId>"}.
 * For a bounded workload, process sectors (splitBbox) one by one and keep only what each step needs.
 */
/** Box Broker builds for an order: {bbox} or {polygon: [[lon, lat], ...]}, rounded outward to 4 decimals (~10 m). */
export function orderBox(area = {}) {
  let b = area.bbox;
  if (!b && Array.isArray(area.polygon) && area.polygon.length >= 3) {
    const pts = area.polygon.map(p => Array.isArray(p) ? {lon: p[0], lat: p[1]} : p);
    b = {south: Math.min(...pts.map(p => p.lat)), north: Math.max(...pts.map(p => p.lat)), west: Math.min(...pts.map(p => p.lon)), east: Math.max(...pts.map(p => p.lon))};
  }
  if (!b || ![b.south, b.west, b.north, b.east].every(Number.isFinite) || b.south >= b.north || b.west >= b.east) throw new TypeError('area needs {bbox} or {polygon}');
  const down = v => Math.floor(v * 1e4) / 1e4, up = v => Math.ceil(v * 1e4) / 1e4;
  return {south: down(b.south), west: down(b.west), north: up(b.north), east: up(b.east)};
}
const boxKm2 = b => (b.north - b.south) * 111.32 * (b.east - b.west) * 111.32 * Math.cos((b.north + b.south) / 2 * Math.PI / 180);
const boxesMeet = (a, b) => a.south < b.north && b.south < a.north && a.west < b.east && b.west < a.east;

export function toOsmElements(data, {bbox = null, holes = 'drop', groups = null, shareNodes = true} = {}) {
  let nextId = -1;
  const elements = [];
  const emitted = new Map();   // source -> elements emitted for it (an object in two groups gets the tags of both)
  // shareNodes: one node per distinct position, as in OSM (junctions and shared walls); far fewer elements.
  const nodeAt = new Map();
  const nodeFor = ([lon, lat]) => {
    const k = shareNodes ? `${lon},${lat}` : null;
    if (k && nodeAt.has(k)) return nodeAt.get(k);
    const id = nextId--; elements.push({type: 'node', id, lat, lon});
    if (k) nodeAt.set(k, id);
    return id;
  };
  const wayFrom = (id, coords, tags) => {
    const closed = coords.length > 3 && coords[0][0] === coords.at(-1)[0] && coords[0][1] === coords.at(-1)[1];
    const refs = (closed ? coords.slice(0, -1) : coords).map(nodeFor);
    if (closed) refs.push(refs[0]); // closed ring references its first node again, as in OSM
    elements.push({type: 'way', id, nodes: refs, tags: {...tags}});
  };
  const bounds = g => {
    const pts = g.type === 'Point' ? [g.coordinates] : g.type === 'LineString' ? g.coordinates
      : g.type === 'MultiPolygon' ? g.coordinates.flat(2) : g.coordinates.flat();
    let w = Infinity, e = -Infinity, s = Infinity, n = -Infinity;
    for (const [lon, lat] of pts) { if (lon < w) w = lon; if (lon > e) e = lon; if (lat < s) s = lat; if (lat > n) n = lat; }
    return {west: w, east: e, south: s, north: n};
  };
  for (const g of GROUP_NAMES) if (!groups || groups.includes(g)) for (const f of data?.[g] ?? []) {
    const {sourceType, sourceId, tags} = f.properties;
    const key = g === 'pois' ? `poi:${sourceType}/${sourceId}` : `${sourceType}/${sourceId}`;
    if (emitted.has(key)) {
      for (const e of emitted.get(key)) for (const [k, v] of Object.entries(tags ?? {})) if (!(k in e.tags)) e.tags[k] = v;
      continue;
    }
    const geom = f.geometry;
    if (bbox) {
      const b = bounds(geom);
      if (b.west > bbox.east || b.east < bbox.west || b.south > bbox.north || b.north < bbox.south) continue;
    }
    const start = elements.length;
    if (g === 'pois') {
      elements.push({type: 'node', id: nextId--, lat: geom.coordinates[1], lon: geom.coordinates[0],
        tags: {...tags, 'gamegis:source': `${sourceType}/${sourceId}`}});
    } else if (geom.type === 'Point') {
      elements.push({type: 'node', id: sourceType === 'node' ? sourceId : nextId--, lat: geom.coordinates[1], lon: geom.coordinates[0], tags: {...tags}});
    } else if (geom.type === 'LineString') {
      wayFrom(sourceType === 'way' ? sourceId : nextId--, geom.coordinates, tags);
    } else if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
      const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
      polys.forEach((rings, i) => {
        wayFrom(sourceType === 'way' && polys.length === 1 ? sourceId : nextId--, rings[0], tags);
        if (holes === 'separate') for (const hole of rings.slice(1)) wayFrom(nextId--, hole, {'gamegis:hole_of': key});
      });
    } else if (geom.type === 'MultiLineString') {
      for (const line of geom.coordinates) wayFrom(nextId--, line, tags);
    }
    emitted.set(key, elements.slice(start).filter(e => e.tags && !e.tags['gamegis:hole_of'] && (e.type !== 'node' || g === 'pois' || geom.type === 'Point')));
  }
  return elements;
}

/**
 * Status of the z15 tile under a point in an area returned by getArea: 'READY' | 'INCOMPLETE' | 'MISSING', or
 * 'OUTSIDE' when the point is not in the requested area. area.data holds every feature of the READY tiles of the
 * loaded bundles (whole geometry, also beyond the request); to PLACE something, check that its spot is READY.
 */
export function tileStatusAt(area, lat, lon) {
  const z = Number(Object.keys(area?.tiles ?? {})[0]?.split('/')[0] ?? 15);
  const t = tileFor(lat, lon, z);
  return area?.tiles?.[`${z}/${t.x}/${t.y}`]?.status ?? 'OUTSIDE';
}

/** Splits a bbox into sectors of about sectorM metres (row by row) for bounded processing. */
export function splitBbox({south, west, north, east}, sectorM = 500) {
  const mid = (south + north) / 2;
  const rows = Math.max(1, Math.ceil((north - south) * 111320 / sectorM));
  const cols = Math.max(1, Math.ceil((east - west) * 111320 * Math.cos(mid * Math.PI / 180) / sectorM));
  const out = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({
    south: south + (north - south) * r / rows, north: south + (north - south) * (r + 1) / rows,
    west: west + (east - west) * c / cols, east: west + (east - west) * (c + 1) / cols});
  return out;
}

/**
 * options:
 *   mirrors: base URLs in priority order (required, at least one)
 *   fetchImpl: custom fetch (tests); timeoutMs: per request (default 15000)
 *   cacheName: Cache Storage name for offline reuse (default 'gamegis-tiles'; null disables)
 */
/**
 * Request endpoint contract v1 (any implementation: today a Google Apps Script web app, later our own server):
 *   POST <url>, body text/plain JSON {v: 1, kind: "request"|"activity", lat, lon, app} (coordinates already coarse)
 *   -> JSON {ok: true, status: "ACCEPTED"|"DUPLICATE"} or {ok: false, status: "INVALID"|"RATE_LIMITED"|"FULL"}.
 * Only endpoints with these prefixes are trusted from a manifest (a tampered mirror cannot redirect players' data);
 * a game can add its own server through createTileClient({requestEndpoints}).
 */
export const TRUSTED_REQUEST_ENDPOINTS = ['https://script.google.com/macros/s/'];

export function createTileClient({mirrors, fetchImpl = globalThis.fetch, timeoutMs = 15000, cacheName = 'gamegis-tiles',
  requestEndpoints = []} = {}) {
  if (!Array.isArray(mirrors) || !mirrors.length) throw new TypeError('mirrors: at least one base URL is required');
  let manifestPromise = null;
  // The game's mirrors first; mirrors announced by a manifest (manifest.mirrors) are appended once learned.
  // Bundles are always checked against the manifest's SHA-256, so a mirror cannot alter data.
  const known = [...mirrors];
  const learn = list => { for (const u of Array.isArray(list) ? list : []) {
    if (typeof u === 'string' && /^https:\/\/[^\s]+\/$/.test(u) && !known.includes(u)) known.push(u);
  } };
  const memory = new Map(); // bundle key -> parsed bundle (per session)
  const log = [];           // recent delivery events, useful for game diagnostics

  async function timedFetch(url, init = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try { return await fetchImpl(url, {...init, signal: ctrl.signal}); } finally { clearTimeout(t); }
  }
  async function openCache() {
    if (!cacheName || typeof caches === 'undefined') return null;
    try { return await caches.open(cacheName); } catch { return null; }
  }

  /** Manifest from the first mirror that answers with a supported manifest. */
  function getManifest({refresh = false} = {}) {
    if (!manifestPromise || refresh) manifestPromise = (async () => {
      const errors = [];
      for (const base of known) {
        try {
          const res = await timedFetch(joinUrl(base, 'manifest.json'), {cache: 'no-cache'});
          if (!res.ok) { errors.push(`${base}: HTTP ${res.status}`); continue; }
          const m = await res.json();
          if (!SUPPORTED_MANIFESTS.includes(m.format)) { errors.push(`${base}: unsupported ${m.format}`); continue; }
          log.push({event: 'manifest', mirror: base, dataTimestamp: m.dataTimestamp});
          learn(m.mirrors);
          return m;
        } catch (e) { errors.push(`${base}: ${e.name === 'AbortError' ? 'timeout' : e.message}`); }
      }
      manifestPromise = null;
      throw new Error('MANIFEST_UNAVAILABLE: ' + errors.join('; '));
    })();
    return manifestPromise;
  }

  /**
   * One bundle by key "z/x/y", or null when the area has not been prepared. precision 6/7 uses the precise layer
   * when that bundle exists there, otherwise the base layer (5 decimals); bundle.precision tells which one came.
   */
  /** A site file by path, checked against its SHA-256; from the local cache when possible, else mirror by mirror. */
  async function fetchVerified(path, sha256, failure, logEntry) {
    const cache = await openCache();
    const cacheKey = `https://gamegis.cache/${sha256}`;
    let bytes = null;
    if (cache) {
      try { const hit = await cache.match(cacheKey); if (hit) bytes = new Uint8Array(await hit.arrayBuffer()); } catch {}
    }
    if (bytes && (await sha256Hex(bytes)) !== sha256) bytes = null;
    const errors = [];
    if (!bytes) for (const base of known) {
      try {
        const res = await timedFetch(joinUrl(base, path));
        if (!res.ok) { errors.push(`${base}: HTTP ${res.status}`); continue; }
        const got = new Uint8Array(await res.arrayBuffer());
        if ((await sha256Hex(got)) !== sha256) { errors.push(`${base}: checksum mismatch`); continue; }
        bytes = got;
        log.push({...logEntry, mirror: base, bytes: got.length});
        if (cache) { try { await cache.put(cacheKey, new Response(got)); } catch {} }
        break;
      } catch (e) { errors.push(`${base}: ${e.name === 'AbortError' ? 'timeout' : e.message}`); }
    }
    if (!bytes) throw new Error(`${failure}: ${errors.join('; ')}`);
    return bytes;
  }

  /**
   * Full-map areas (1.8): every OSM object of an ordered area, all tags, whole geometry, OSM type/id
   * (Overpass "out body geom" shape). fullAreas() lists them; getFullArea(id) or getFullArea({lat, lon}) loads one:
   * {format, id, bbox, dataTimestamp, license, elements}. Returns null when no such area is published.
   */
  async function fullAreas() { return (await getManifest()).fullAreas?.areas ?? []; }
  async function getFullArea(which) {
    const list = await fullAreas();
    const e = typeof which === 'string' ? list.find(a => a.id === which)
      : list.find(a => which && which.lat >= a.bbox.south && which.lat <= a.bbox.north && which.lon >= a.bbox.west && which.lon <= a.bbox.east);
    if (!e) return null;
    const memKey = `full:${e.id}:${e.sha256}`;
    if (memory.has(memKey)) return memory.get(memKey);
    const bytes = await fetchVerified(e.path, e.sha256, `FULL_AREA_UNAVAILABLE ${e.id}`, {event: 'full-area', id: e.id});
    const area = JSON.parse(await gunzip(bytes));
    memory.set(memKey, area);
    return area;
  }

  async function getBundle(key, precision = 5) {
    const m = await getManifest();
    const layer = precision > 5 ? m.precise?.[precision] : null;
    const usePrecise = Boolean(layer?.bundles?.[key]);
    const memKey = usePrecise ? `p${precision}:${key}` : key;
    if (memory.has(memKey)) return memory.get(memKey);
    const entry = usePrecise ? layer.bundles[key] : m.bundles[key];
    if (!entry) return null;
    const [z, x, y] = key.split('/');
    const path = (usePrecise ? layer.bundlePath : m.bundlePath).replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const bytes = await fetchVerified(path, entry.sha256, `BUNDLE_UNAVAILABLE ${key}`, {event: 'bundle', key});
    const bundle = JSON.parse(m.bundleEncoding === 'gzip' ? await gunzip(bytes) : new TextDecoder().decode(bytes));
    bundle.precision = usePrecise ? precision : 5;
    memory.set(memKey, bundle);
    return bundle;
  }

  /**
   * Features for a circle ({lat, lon, radiusM}) or a box ({bbox: {south, west, north, east}}). status: READY (every z15 tile READY), PARTIAL (some READY) or UNAVAILABLE.
   * tiles: { "15/x/y": {status, reason?} } — MISSING means the area has not been prepared yet.
   * data: feature groups merged from READY tiles' bundles (features may extend beyond the circle).
   * precision: 5 (default) | 6 | 7 decimal places wanted; the answer's `precision` is what was actually delivered
   * (the lowest over the bundles used): a precise layer exists only where a game asked for it (requestRegion).
   */
  async function getArea({lat, lon, radiusM, bbox, precision = 5} = {}) {
    const m = await getManifest();
    const tz = m.tileZoom, bz = m.bundleZoom, shift = tz - bz;
    const tiles = bbox ? tilesForBbox(bbox, tz) : tilesForCircle({lat, lon, radiusM}, tz);
    const keys = [...new Set(tiles.map(t => `${bz}/${t.x >> shift}/${t.y >> shift}`))];
    const bundles = new Map();
    for (const k of keys) bundles.set(k, await getBundle(k, precision)); // sequential: gentle on free hosting
    const status = {};
    for (const t of tiles) {
      const id = `${tz}/${t.x}/${t.y}`;
      const b = bundles.get(`${bz}/${t.x >> shift}/${t.y >> shift}`);
      status[id] = b?.tiles?.[id] ?? {status: 'MISSING'};
    }
    const data = Object.fromEntries(GROUP_NAMES.map(g => [g, []]));
    const seen = new Set();
    for (const b of bundles.values()) {
      if (!b) continue;
      for (const g of GROUP_NAMES) for (const f of b.data?.[g] ?? []) {
        const id = `${g}/${f.properties.sourceType}/${f.properties.sourceId}`;
        if (!seen.has(id)) { seen.add(id); data[g].push(f); }
      }
    }
    const values = Object.values(status);
    const ready = values.filter(s => s.status === 'READY').length;
    const delivered = [...bundles.values()].filter(Boolean).map(b => b.precision ?? 5);
    return {status: ready === values.length ? 'READY' : ready ? 'PARTIAL' : 'UNAVAILABLE',
      readyTiles: ready, totalTiles: values.length, tiles: status, data,
      precision: delivered.length ? Math.min(...delivered) : 5,
      dataTimestamp: m.dataTimestamp, attribution: ATTRIBUTION};
  }

  const requested = new Set();
  const trusted = [...TRUSTED_REQUEST_ENDPOINTS, ...requestEndpoints];
  const sendSignal = async (m, lat, lon, app, kind, precision, needM = null) => {
    // Sized requests (1.6): spot ~1 km + the radius the game needs; everything else ~5 km.
    const step = needM ? 100 : 20;
    const cLat = Math.round(lat * step) / step, cLon = Math.round(lon * step) / step;
    // text/plain keeps it a "simple" request (no CORS preflight); the answer is readable JSON.
    const res = await timedFetch(m.regionRequests.url, {method: 'POST', redirect: 'follow',
      headers: {'content-type': 'text/plain;charset=utf-8'},
      body: JSON.stringify({v: 1, kind, lat: Number(cLat.toFixed(2)), lon: Number(cLon.toFixed(2)), app, ...(precision > 5 ? {precision} : {}), ...(needM ? {needM} : {})})});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const answer = await res.json();
    return {lat: cLat, lon: cLon, ok: answer?.ok === true, status: String(answer?.status ?? 'UNKNOWN')};
  };
  const endpointReady = m => m.regionRequests?.type === 'endpoint' && typeof m.regionRequests.url === 'string' &&
    trusted.some(prefix => m.regionRequests.url.startsWith(prefix));
  const checkApp = app => { if (typeof app !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(app)) throw new TypeError('app must be a short id like "my-game"'); };

  /**
   * Asks for map data around the player when it is missing (not prepared yet, or the player is near the
   * edge of a prepared area). Since 1.6 it sends the spot rounded to ~1 km plus needM = radiusM rounded up to
   * 100 m (100–3000): the broker prepares an area covering that radius (owner decision 2026-11-07). Nothing
   * personal; only the app id goes with it, to the request endpoint
   * published in the manifest; nothing personal. Requests near an existing requested area raise its rating
   * (it grows); far ones create a new small area. Returns {sent: true, lat, lon} or {sent: false, reason:
   * ALREADY_AVAILABLE | ALREADY_REQUESTED | REQUESTS_NOT_CONFIGURED | NETWORK_ERROR | RATE_LIMITED | FULL | INVALID}.
   * precision: 5 (default, ~1 m) | 6 (~10 cm) | 7 (~1 cm) decimal places the game needs in this sector — a
   * provisional rule (2026-10-17), to be confirmed by practice. What the game shows meanwhile is the game's decision.
   */
  async function requestRegion({lat, lon, app, radiusM = 1000, precision = 5}) {
    checkApp(app);
    if (![5, 6, 7].includes(precision)) throw new TypeError('precision must be 5, 6 or 7 decimal places');
    const m = await getManifest();
    const area = await getArea({lat, lon, radiusM, precision});
    // precise layers (6/7 decimals) are built only on request: a READY base area answers only precision 5
    if (area.status === 'READY' && area.precision >= precision) return {sent: false, reason: 'ALREADY_AVAILABLE'};
    if (!endpointReady(m)) return {sent: false, reason: 'REQUESTS_NOT_CONFIGURED'};
    const needM = Math.min(3000, Math.max(100, Math.ceil((Number(radiusM) || 1000) / 100) * 100));
    const key = `${Math.round(lat * 100) / 100}/${Math.round(lon * 100) / 100}/${precision}/${needM}`;
    if (requested.has(key)) return {sent: false, reason: 'ALREADY_REQUESTED'};
    let c;
    try { c = await sendSignal(m, lat, lon, app, 'request', precision, needM); } catch { return {sent: false, reason: 'NETWORK_ERROR'}; }
    if (!c.ok) return {sent: false, reason: c.status};
    requested.add(key);
    log.push({event: 'region-request', lat: c.lat, lon: c.lon, status: c.status, app});
    return {sent: true, lat: c.lat, lon: c.lon, status: c.status};
  }

  /**
   * "People play here": keeps prepared map data where it is used. Play inside an area built on request confirms it;
   * play near its edge (up to ACTIVITY_REACH_KM outside) on several days makes it grow that way. Since 1.5 it is
   * also sent inside permanent ("pinned") regions, where the broker learns which parts are really used (areas
   * nobody plays in may later be dropped). Sends at most one signal per ~5 km spot per 24 h (remembered in
   * localStorage when available), only where the site has data or a requested area is near — elsewhere call
   * requestRegion. Call it when a game session starts.
   * Returns {sent: true} or {sent: false, reason: NOT_IN_PREPARED_AREA | ALREADY_TODAY | REQUESTS_NOT_CONFIGURED | NETWORK_ERROR}.
   */
  async function reportActivity({lat, lon, app, nowMs = Date.now()}) {
    checkApp(app);
    const m = await getManifest();
    const region = (m.regions ?? []).find(r => r.kind === 'requested' && r.circle &&
      Math.hypot((lat - r.circle.lat) * 111.32, (lon - r.circle.lon) * 111.32 * Math.cos(lat * Math.PI / 180)) <= r.circle.radiusKm + ACTIVITY_REACH_KM);
    const t = tileFor(lat, lon, m.bundleZoom ?? 13);
    const published = Boolean(m.bundles?.[`${m.bundleZoom ?? 13}/${t.x}/${t.y}`]);
    if (!region && !published) return {sent: false, reason: 'NOT_IN_PREPARED_AREA'};
    if (!endpointReady(m)) return {sent: false, reason: 'REQUESTS_NOT_CONFIGURED'};
    // one signal per day per coarse spot (~5 km): play at home and at the edge on one day are both heard
    const key = `gamegis-activity:${region?.id ?? 'site'}:${Math.round(lat * 20) / 20}/${Math.round(lon * 20) / 20}`;
    let last = activity.get(key);
    try { last ??= Number(globalThis.localStorage?.getItem(key)) || undefined; } catch {}
    if (last && nowMs - last < 86400000) return {sent: false, reason: 'ALREADY_TODAY'};
    let c;
    try { c = await sendSignal(m, lat, lon, app, 'activity'); } catch { return {sent: false, reason: 'NETWORK_ERROR'}; }
    if (!c.ok) return {sent: false, reason: c.status};
    activity.set(key, nowMs);
    try { globalThis.localStorage?.setItem(key, String(nowMs)); } catch {}
    log.push({event: 'activity', region: region?.id ?? null, app});
    return {sent: true, region: region?.id ?? null};
  }
  const activity = new Map();

  /**
   * Editors (1.9, owner 2026-11-30): what an order for a full-map area would give, before ordering. Works on the phone
   * or in the editor from the published manifest only (no request to Broker). area: {bbox: {south, west, north, east}}
   * or {polygon: [[lon, lat], ...]} (its surrounding box is what Broker builds). Returns {bbox, areaKm2, estimatedBytes,
   * overlaps: [{id, frozen}], land: extract | null, autoApproved, needsOwner: [codes], rejected: code | null}.
   * Codes: TOO_BIG (over the hard limit), TOO_BIG_FOR_AUTO, NEW_LAND (Broker has no data source there yet),
   * OVER_BUDGET (all full areas together). The final decision is the planner's (it also checks frozen areas).
   */
  async function estimateFullArea(area) {
    const m = await getManifest({refresh: true});
    const bbox = orderBox(area);
    const e = m.fullAreas?.estimate ?? {bytesPerKm2: 819200, usedBytes: 0, budgetBytes: 52428800, autoMaxKm2: 9, maxKm2: 25, lands: []};
    const km2 = boxKm2(bbox), estimatedBytes = Math.round(km2 * e.bytesPerKm2);
    const overlaps = (m.fullAreas?.areas ?? []).filter(a => boxesMeet(a.bbox, bbox)).map(a => ({id: a.id, frozen: Boolean(a.frozen)}));
    const land = (e.lands ?? []).find(l => l.bbox && bbox.south >= l.bbox.south && bbox.north <= l.bbox.north && bbox.west >= l.bbox.west && bbox.east <= l.bbox.east)?.extract ?? null;
    const rejected = km2 > e.maxKm2 ? 'TOO_BIG' : null;
    const needsOwner = [];
    if (km2 > e.autoMaxKm2) needsOwner.push('TOO_BIG_FOR_AUTO');
    if (!land) needsOwner.push('NEW_LAND');
    if (e.usedBytes + estimatedBytes > e.budgetBytes) needsOwner.push('OVER_BUDGET');
    return {bbox, areaKm2: Number(km2.toFixed(2)), estimatedBytes, overlaps, land, autoApproved: !rejected && !needsOwner.length, needsOwner, rejected};
  }

  /**
   * Orders a full-map area (1.9). {bbox | polygon, app, freezeUntil?: 'YYYY-MM-DD' (data kept unchanged until then),
   * replaces?: id, extends?: id}. Returns {sent: true, orderId, status: 'ACCEPTED'} (received; the planner decides within
   * minutes) or {sent: false, reason}. Follow it with fullAreaOrder(orderId).
   */
  async function orderFullArea({app, freezeUntil, replaces, extends: ext, ...area} = {}) {
    checkApp(app);
    if (freezeUntil !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(freezeUntil))) throw new TypeError('freezeUntil must be YYYY-MM-DD');
    if (replaces && ext) throw new TypeError('replaces and extends exclude each other');
    const m = await getManifest();
    if (!endpointReady(m)) return {sent: false, reason: 'REQUESTS_NOT_CONFIGURED'};
    let answer;
    try {
      const res = await timedFetch(m.regionRequests.url, {method: 'POST', redirect: 'follow', headers: {'content-type': 'text/plain;charset=utf-8'},
        body: JSON.stringify({v: 1, kind: 'full-area', app, bbox: orderBox(area), ...(freezeUntil ? {freezeUntil} : {}), ...(replaces ? {replaces} : {}), ...(ext ? {extends: ext} : {})})});
      if (!res.ok) return {sent: false, reason: 'NETWORK_ERROR'};
      answer = await res.json();
    } catch { return {sent: false, reason: 'NETWORK_ERROR'}; }
    if (answer?.ok !== true) return {sent: false, reason: String(answer?.status ?? 'UNKNOWN')};
    log.push({event: 'full-area-order', orderId: answer.orderId});
    return {sent: true, orderId: answer.orderId, status: answer.status};
  }

  /**
   * Status of an order (1.9), from a fresh manifest: {status: 'PENDING' (not planned yet) | 'ACCEPTED' (being built) |
   * 'NEEDS_OWNER' | 'REJECTED' | 'READY', reason: [codes], areaId}. READY: getFullArea(areaId) loads it.
   */
  async function fullAreaOrder(orderId) {
    const m = await getManifest({refresh: true});
    const o = (m.fullAreas?.orders ?? []).find(x => x.orderId === orderId);
    if (!o) return {status: 'PENDING', reason: [], areaId: null};
    const built = (m.fullAreas?.areas ?? []).find(a => a.orderId === orderId);
    return {status: built ? 'READY' : o.status, reason: o.reason ?? [], areaId: built?.id ?? o.areaId ?? null};
  }

  return {getManifest, getBundle, getArea, fullAreas, getFullArea, estimateFullArea, orderFullArea, fullAreaOrder,
    requestRegion, reportActivity, log, mirrors: () => [...known]};
}
