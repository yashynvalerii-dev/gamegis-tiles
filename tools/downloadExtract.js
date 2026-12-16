#!/usr/bin/env node
/**
 * Gets the regional extracts (.osm.pbf) and boundaries (.poly) a build needs — politely (owner 2026-11-18).
 * Main source: download.geofabrik.de. Fallbacks, strictly one after another and only after a refusal: our own copy
 * (≤ 30 days), Movisda, geo2day, openstreetmap.fr. Every request is counted in a journal with limits and pauses
 * (src/sources/politeSources.js); the order and the cache rules are in src/sources/extractFetcher.js.
 *
 *   npm.cmd run download-extract                                          Thuringia (default)
 *   npm.cmd run download-extract -- --region europe/ukraine               one extract + its .poly
 *   npm.cmd run download-extract -- --config regions.json                 every extract and publish boundary in the config
 *   options: --ledger source-usage.json   the journal (kept in memory without it)
 *            --cache-days N               use our copy without any request when it is younger than N days
 *            --prune                      drop extracts no region uses (full builds)
 */
import {readdirSync, mkdirSync, rmSync, readFileSync, existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openLedger} from '../src/sources/politeSources.js';
import {fetchExtract, fetchPublishPoly} from '../src/sources/extractFetcher.js';
import {fetchOverpassArea, fetchOverpassFull, overpassFullName, overpassFor, OVERPASS_FULL_MAX_KM2} from '../src/sources/overpassArea.js';
import {boxAreaKm2} from '../src/export/fullArea.js';
export {idleAbort} from '../src/sources/extractFetcher.js';

const projectDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = join(projectDir, 'data', 'extracts');
const valid = r => /^[a-z-]+(\/[a-z-]+){0,3}$/.test(r ?? '');
const lastPart = p => p.split('/').pop();
/** openstreetmap.fr names use underscores: europe/germany/nordrhein-westfalen -> europe/germany/nordrhein_westfalen. */
export const osmfrPath = region => region.replaceAll('-', '_');

export function plan(args) {
  const extracts = new Set(), polys = new Set(), areas = [], overpassFull = [], orderedFull = [];
  let prune = false, ledger = null, cacheDays = 0;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prune') prune = true;
    else if (args[i] === '--ledger') ledger = args[++i];
    else if (args[i] === '--cache-days') cacheDays = Number(args[++i]);
    else if (args[i] === '--region') { extracts.add(args[++i]); polys.add(args[i]); }
    else if (args[i] === '--config') {
      const path = resolve(args[++i]);
      if (!existsSync(path)) continue;   // optional configs (requested-regions.json) may not exist yet
      const config = JSON.parse(readFileSync(path, 'utf8'));
      for (const r of [...(config.regions ?? []), ...(config.precise ?? [])]) {
        extracts.add(r.extract); polys.add(r.extract);
        areas.push({id: r.id, extract: r.extract, requested: Boolean(r.addedOn), publish: r.publish});
        if (r.publish?.poly) polys.add(r.publish.poly);
      }
      // full-map areas: their region's extract, or (no extract) one stored Overpass query
      for (const f of config.full ?? []) {
        if (f.source === 'overpass-eu') overpassFull.push(f);
        else { extracts.add(f.extract); polys.add(f.extract); if (f.orderId) orderedFull.push(f); }
      }
    } else throw new Error(`Unknown argument ${args[i]}`);
  }
  if (!extracts.size && !overpassFull.length) { extracts.add('europe/germany/thueringen'); polys.add('europe/germany/thueringen'); }
  for (const r of [...extracts, ...polys]) if (!valid(r)) throw new Error(`Invalid region path: ${r}`);
  if (!Number.isFinite(cacheDays) || cacheDays < 0) throw new Error('--cache-days must be a number >= 0');
  return {extracts: [...extracts], polys: [...polys], prune, ledger, cacheDays, areas, overpassFull, orderedFull};
}

/** Extract files in dir that no configured region uses (e.g. Germany after Thuringia got its own extract). */
export function staleExtracts(files, extracts, areaIds = null, keepNames = []) {
  const keep = new Set([...extracts.map(r => `${lastPart(r)}-latest.osm.pbf`), ...(areaIds ?? []).map(id => `ovp-${id}-latest.osm.pbf`),
    ...keepNames.map(n => `${n}-latest.osm.pbf`)]);
  return files.filter(f => /\.osm\.pbf(\.part)?$/.test(f) && !keep.has(f) && !(areaIds === null && /^ovp-/.test(f)));
}

/** Gets everything in the plan; returns a summary per region. Always saves the journal. */
export async function run({extracts, polys, prune, ledger: ledgerPath, cacheDays, areas = [], overpassFull = [], orderedFull = []}, {fetchImpl = fetch, extractsDir = dir, log = console.log,
  warn = m => console.log(`::warning::${m}`), sleep = undefined} = {}) {
  mkdirSync(extractsDir, {recursive: true});
  const ledger = openLedger(ledgerPath);
  const results = [];
  try {
    if (prune) for (const f of staleExtracts(readdirSync(extractsDir), extracts, areas.map(a => a.id), [...overpassFull, ...orderedFull].map(overpassFullName))) { rmSync(join(extractsDir, f), {force: true}); log(`Removed unused extract ${f}`); }
    for (const r of extracts) {
      try { results.push(await fetchExtract(r, {ledger, dir: extractsDir, fetchImpl, cacheDays, log, warn, sleep})); continue; } catch (e) {
        // Only NEW requested areas (circles) and small ordered full areas may fall back to one Overpass query each;
        // permanent regions fail loudly.
        const users = areas.filter(a => a.extract === r), fullUsers = orderedFull.filter(f => f.extract === r);
        if (!users.length && !fullUsers.length) throw e;
        if (users.length && !users.every(a => a.requested && a.publish?.circle)) throw e;
        warn(e.message);
        for (const f of fullUsers) {
          const name = overpassFullName(f), source = overpassFor(r);
          if (existsSync(join(extractsDir, `${name}-latest.osm.pbf`)) && existsSync(join(extractsDir, `${name}.poly`))) { log(`OK: ${name} from our copy (no request)`); results.push({name, source: 'cache'}); continue; }
          if (boxAreaKm2(f.bbox) > OVERPASS_FULL_MAX_KM2) { warn(`ordered area ${f.orderId}: ${boxAreaKm2(f.bbox).toFixed(2)} km² is too big for Overpass (max ${OVERPASS_FULL_MAX_KM2}) — waits for the extract`); results.push({name, source: 'none'}); continue; }
          try { await fetchOverpassFull(f, {ledger, dir: extractsDir, fetchImpl, log, source}); results.push({name, source}); }
          catch (e2) { warn(`ordered area ${f.orderId}: Overpass unavailable too (${e2.message}) — skipped this time`); results.push({name, source: 'none'}); }
        }
        for (const a of users) {
          if (existsSync(join(extractsDir, `ovp-${a.id}-latest.osm.pbf`))) { log(`OK: ovp-${a.id} from our copy (no request)`); results.push({name: `ovp-${a.id}`, source: 'cache'}); continue; }
          try { await fetchOverpassArea(a, {ledger, dir: extractsDir, fetchImpl, log}); results.push({name: `ovp-${a.id}`, source: 'overpass-eu'}); }
          catch (e2) { warn(`${a.id}: Overpass Europe unavailable too (${e2.message}) — area skipped this time`); results.push({name: a.id, source: 'none'}); }
        }
      }
    }
    // Overpass-sourced full areas: fetched once, then kept (no request while the stored copy exists)
    for (const f of overpassFull) {
      const name = overpassFullName(f);
      if (existsSync(join(extractsDir, `${name}-latest.osm.pbf`)) && existsSync(join(extractsDir, `${name}.poly`))) { log(`OK: ${name} from our copy (no request)`); results.push({name, source: 'cache'}); continue; }
      try { await fetchOverpassFull(f, {ledger, dir: extractsDir, fetchImpl, log}); results.push({name, source: 'overpass-eu'}); }
      catch (e) { warn(`full area ${f.id}: ${e.message} — skipped this time`); results.push({name, source: 'none'}); }
    }
    const own = new Set(extracts.map(lastPart));
    for (const p of polys) if (!own.has(lastPart(p))) await fetchPublishPoly(p, {ledger, dir: extractsDir, fetchImpl, log});
  } finally { ledger.save(); }
  const used = Object.entries(ledger.data.sources).map(([id, s]) => {
    const t = s.days[new Date().toISOString().slice(0, 10)] ?? {};
    return `${id}: ${t.requests ?? 0} requests, ${((t.bytes ?? 0) / 1048576).toFixed(1)} MB today${s.pausedUntil && s.pausedUntil > new Date().toISOString() ? `, paused until ${s.pausedUntil}` : ''}`;
  });
  log(`Sources: ${used.join('; ') || 'no requests'}`);
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(plan(process.argv.slice(2))).then(
    results => { for (const r of results) console.log(`  ${r.name}: ${r.source}${r.note ? ` (${r.note})` : ''}`); },
    e => { console.error('FAILED:', e.message); process.exitCode = 1; });
}
