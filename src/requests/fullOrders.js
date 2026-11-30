/**
 * Full-map area orders (owner 2026-11-30): a game's editor orders an area by its box; this planner decides.
 *
 * Auto-approved within the limits (owner 2026-11-19): area <= AUTO_MAX_KM2, the region's extract is one Broker already
 * uses, all full areas together <= BUDGET_BYTES (estimated), and a replaced/extended area is not frozen. Otherwise the
 * order waits for the owner ("yes"/"no" in the approval column of the closed orders sheet). Hard limits: MAX_KM2, an
 * extract must exist (never a continent).
 *
 * State lives in the public full-areas.json: `full` (area definitions: box, extract, frozen flag — never dates or app
 * ids) and `orders` (orderId -> status, reason codes, areaId). Freeze dates stay in the closed sheet; only a boolean
 * `frozen` is published and recomputed every run. Broker never deletes an area on its own: only a `replaces`/`extends`
 * order removes the old area, after the new one is built.
 */
import {parseCsv, chooseExtractForBox, extractBox} from './regionRequests.js';

export const AUTO_MAX_KM2 = 9;
export const MAX_KM2 = 25;
export const BUDGET_BYTES = 50 * 1024 * 1024;
export const DEFAULT_BYTES_PER_KM2 = 800 * 1024;   // conservative (Erfurt city ~0.6 MB/km², forest ~0.12 MB/km²)

export function boxAreaKm2(b) {
  const h = (b.north - b.south) * 111.32, w = (b.east - b.west) * 111.32 * Math.cos((b.north + b.south) / 2 * Math.PI / 180);
  return h * w;
}
const union = (a, b) => ({south: Math.min(a.south, b.south), west: Math.min(a.west, b.west), north: Math.max(a.north, b.north), east: Math.max(a.east, b.east)});
const sameBox = (a, b) => ['south', 'west', 'north', 'east'].every(k => Math.abs(a[k] - b[k]) < 1e-6);
const keyOf = d => d.id ?? d.orderId;

/** Orders CSV (timestamp,orderId,app,south,west,north,east,freezeUntil,replaces,extends,approval) -> sorted orders. */
export function readOrders(csv) {
  const rows = parseCsv(csv);
  const h = (rows.shift() ?? []).map(x => x.trim().toLowerCase());
  const col = n => h.indexOf(n.toLowerCase());
  if (col('orderid') < 0 || col('south') < 0) throw new Error('ORDERS_COLUMNS_MISSING');
  const out = [];
  for (const r of rows) {
    const get = n => (r[col(n)] ?? '').trim();
    const b = {south: Number(get('south')), west: Number(get('west')), north: Number(get('north')), east: Number(get('east'))};
    if (!/^o[0-9a-f]{1,32}$/.test(get('orderId')) || !Object.values(b).every(Number.isFinite) || b.south >= b.north || b.west >= b.east) continue;
    out.push({timestamp: get('timestamp'), orderId: get('orderId'), bbox: b, freezeUntil: /^\d{4}-\d{2}-\d{2}$/.test(get('freezeUntil')) ? get('freezeUntil') : null,
      replaces: get('replaces') || null, extends: get('extends') || null, approval: get('approval').toLowerCase()});
  }
  return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Plans the full-area list from the orders. state = {full, orders}; ctx = {index, haveExtracts: Set, now, usedBytes,
 * bytesPerKm2}. Returns {full, orders, lands, changes: {accepted, needsOwner, rejected, replaced}}.
 */
export function planFullOrders(orders, state, {index, haveExtracts, now = new Date(), usedBytes = 0, bytesPerKm2 = DEFAULT_BYTES_PER_KM2} = {}) {
  const today = now.toISOString().slice(0, 10);
  let full = (state.full ?? []).map(d => ({...d}));
  const status = new Map((state.orders ?? []).map(o => [o.orderId, {...o}]));
  const changes = {accepted: [], needsOwner: [], rejected: [], replaced: []};
  const freezeOf = new Map(orders.filter(o => o.freezeUntil).map(o => [o.orderId, o.freezeUntil]));
  // ordered areas: from the (closed) freeze date, recomputed every run; areas added by hand: their own flag
  const isFrozen = d => (d.orderId ? (freezeOf.get(d.orderId) ?? '') >= today : Boolean(d.frozen));
  let planned = usedBytes;
  const set = (o, st, reason = [], areaId = null) => {
    status.set(o.orderId, {orderId: o.orderId, status: st, ...(reason.length ? {reason} : {}), ...(areaId ? {areaId} : {})});
    (st === 'ACCEPTED' ? changes.accepted : st === 'NEEDS_OWNER' ? changes.needsOwner : changes.rejected).push(o.orderId);
  };
  for (const o of orders) {
    const prev = status.get(o.orderId);
    if (prev && prev.status !== 'NEEDS_OWNER') continue;               // decided before
    if (prev && o.approval !== 'yes' && o.approval !== 'no') continue;  // still waiting for the owner
    if (o.approval === 'no') { set(o, 'REJECTED', ['OWNER_DECLINED']); continue; }
    const targetId = o.replaces ?? o.extends;
    const target = targetId ? full.find(d => keyOf(d) === targetId) : null;
    if (targetId && !target) { set(o, 'REJECTED', ['UNKNOWN_AREA']); continue; }
    const bbox = o.extends ? union(target.bbox, o.bbox) : o.bbox;
    const km2 = boxAreaKm2(bbox);
    if (km2 > MAX_KM2) { set(o, 'REJECTED', ['TOO_BIG']); continue; }
    const ex = chooseExtractForBox(index, bbox);
    if (!ex) { set(o, 'REJECTED', ['NO_EXTRACT']); continue; }
    const dup = full.find(d => sameBox(d.bbox, bbox) && d !== target);
    if (dup) { set(o, 'REJECTED', ['DUPLICATE'], keyOf(dup)); continue; }
    const est = Math.round(km2 * bytesPerKm2);
    const needs = [];
    if (km2 > AUTO_MAX_KM2) needs.push('TOO_BIG_FOR_AUTO');
    if (!haveExtracts.has(ex.extract)) needs.push('NEW_LAND');
    if (planned + est > BUDGET_BYTES) needs.push('OVER_BUDGET');
    if (target && isFrozen(target)) needs.push('TARGET_FROZEN');
    if (needs.length && o.approval !== 'yes') { set(o, 'NEEDS_OWNER', needs); continue; }
    full.push({orderId: o.orderId, extract: ex.extract, bbox, addedOn: today, ...(target ? {replaceOf: keyOf(target)} : {})});
    planned += est;
    set(o, 'ACCEPTED', needs.length ? ['OWNER_APPROVED'] : []);
  }
  // New areas that were built (they have an id now) take the place of the areas they replace.
  for (const d of full.filter(x => x.replaceOf && x.id)) {
    const before = full.length;
    full = full.filter(x => keyOf(x) !== d.replaceOf);
    if (full.length < before) changes.replaced.push(d.replaceOf);
    delete d.replaceOf;
  }
  for (const d of full) {
    if (!d.orderId) continue;
    if (isFrozen({orderId: d.orderId})) d.frozen = true; else delete d.frozen;
    const st = status.get(d.orderId);
    if (st && d.id && st.status === 'ACCEPTED') { st.status = 'READY'; st.areaId = d.id; }
  }
  const lands = [...haveExtracts].sort().map(e => ({extract: e, bbox: extractBox(index, e)})).filter(l => l.bbox);
  return {full, orders: [...status.values()], lands, changes};
}
