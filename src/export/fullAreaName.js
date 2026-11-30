/**
 * System id of an ordered full area (owner 2026-11-30), assigned once by the build and never changed:
 *   <place>-<km2>km2, e.g. "johannesplatz-0_85km2", "thueringer-wald-9km2"; "-2", "-3"... when taken.
 * <place>: the named OSM outline that covers the largest part of the box (places, land use, parks, woods, water,
 * campuses...; administrative boundaries only as a fallback); if none covers a real part of it — the smallest named
 * outline containing the centre; else "area". Local `name`; German letters ü→ue ö→oe ä→ae ß→ss; Cyrillic by ISO 9
 * (diacritics then folded to plain Latin); lower case, digits, "-" and "_" only.
 */
const CYR = {а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'e', ж: 'z', з: 'z', и: 'i', і: 'i', ї: 'i', й: 'j',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ў: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'c', ш: 's',
  щ: 's', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'u', я: 'a'};   // ISO 9 (ž č š ŝ û â ...) folded to ASCII

export function slugify(name) {
  let s = String(name ?? '').toLowerCase()
    .replace(/ü/g, 'ue').replace(/ö/g, 'oe').replace(/ä/g, 'ae').replace(/ß/g, 'ss');
  s = [...s].map(ch => CYR[ch] ?? ch).join('');
  s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return s.slice(0, 60).replace(/-$/, '') || 'area';
}

/** "0_85", "9", "1_5" (two decimals at most, comma/point -> "_"). */
export const km2Label = km2 => String(Number(km2.toFixed(2))).replace('.', '_');

const ADMIN = t => t.boundary === 'administrative' || t.boundary === 'political' || t.boundary === 'postal_code' || t.type === 'boundary';
const PLACEY = t => t.place || t.landuse || t.leisure || t.natural || t.amenity || t.tourism || t.historic || t.waterway ||
  t.water || t['landcover'] || t.boundary === 'protected_area' || t.boundary === 'national_park' || t.man_made || t.aeroway;

/** Local metres around the box centre. */
function projector(b) {
  const lat0 = (b.south + b.north) / 2, lon0 = (b.west + b.east) / 2, k = Math.cos(lat0 * Math.PI / 180);
  return ([lon, lat]) => [(lon - lon0) * 111320 * k, (lat - lat0) * 111320];
}
function ringArea(r) { let a = 0; for (let i = 0; i < r.length - 1; i++) a += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]; return Math.abs(a) / 2; }
/** Sutherland–Hodgman: polygon ring clipped to an axis-aligned box (projected). */
function clip(ring, [minX, minY, maxX, maxY]) {
  let pts = ring.slice(0, -1);
  const edges = [[p => p[0] >= minX, (a, b) => [minX, a[1] + (b[1] - a[1]) * (minX - a[0]) / (b[0] - a[0])]],
    [p => p[0] <= maxX, (a, b) => [maxX, a[1] + (b[1] - a[1]) * (maxX - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= minY, (a, b) => [a[0] + (b[0] - a[0]) * (minY - a[1]) / (b[1] - a[1]), minY]],
    [p => p[1] <= maxY, (a, b) => [a[0] + (b[0] - a[0]) * (maxY - a[1]) / (b[1] - a[1]), maxY]]];
  for (const [inside, cross] of edges) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i], prev = pts[(i + pts.length - 1) % pts.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cross(prev, cur)); out.push(cur); }
      else if (inside(prev)) out.push(cross(prev, cur));
    }
    pts = out; if (!pts.length) return [];
  }
  return [...pts, pts[0]];
}
function contains(ring, [x, y]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Named outlines from full-area data ({coords, ways, relations} of collectFull): [{name, admin, rings: [[lon,lat]...]}].
 * Multipolygons: their outer member ways joined only when each is already closed (good enough for naming).
 */
export function namedOutlines({coords, ways, relations}) {
  const ringOf = refs => { const r = refs.map(id => coords.get(id)).filter(Boolean).map(([lat, lon]) => [lon, lat]); return r.length >= 4 && refs[0] === refs.at(-1) && r.length === refs.length ? r : null; };
  const out = [];
  for (const w of ways.values()) {
    const name = w.tags?.name; if (!name || !(PLACEY(w.tags) || ADMIN(w.tags))) continue;
    const r = ringOf(w.refs); if (r) out.push({name, admin: ADMIN(w.tags), rings: [r]});
  }
  for (const rel of relations.values()) {
    const t = rel.tags ?? {}, name = t.name;
    if (!name || !(t.type === 'multipolygon' || t.type === 'boundary') || !(PLACEY(t) || ADMIN(t))) continue;
    const rings = rel.members.filter(m => m.type === 'way' && (m.role === 'outer' || m.role === '') && ways.has(m.ref)).map(m => ringOf(ways.get(m.ref).refs)).filter(Boolean);
    if (rings.length) out.push({name, admin: ADMIN(t), rings});
  }
  return out;
}

/** Picks the place name for a box from named outlines. */
export function placeName(outlines, b) {
  const P = projector(b), [x0, y0] = P([b.west, b.south]), [x1, y1] = P([b.east, b.north]), box = [x0, y0, x1, y1];
  const boxArea = (x1 - x0) * (y1 - y0), centre = [0, 0];
  let best = null;
  for (const o of outlines.filter(x => !x.admin)) {
    const covered = o.rings.reduce((a, r) => a + ringArea(clip(r.map(P), box)), 0);
    if (!best || covered > best.covered) best = {name: o.name, covered};
  }
  if (best && best.covered >= 0.05 * boxArea) return best.name;
  let smallest = null;
  for (const o of outlines) {
    const rings = o.rings.map(r => r.map(P));
    if (!rings.some(r => contains(r, centre))) continue;
    const area = rings.reduce((a, r) => a + ringArea(r), 0);
    if (!smallest || area < smallest.area) smallest = {name: o.name, area};
  }
  return smallest?.name ?? null;
}

/** The id for a new ordered area; `taken`: ids already in use. */
export function fullAreaId(name, km2, taken = new Set()) {
  const base = `${slugify(name)}-${km2Label(km2)}km2`;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}
