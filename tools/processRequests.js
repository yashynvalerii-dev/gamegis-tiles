#!/usr/bin/env node
/**
 * Reads region requests submitted by games (published form-responses CSV), plans new regions and writes
 * requested-regions.json. Runs in GitHub Actions of the tiles repository (network: the CSV URL,
 * the tiles site manifest and download.geofabrik.de/index-v1.json).
 *
 *   node tools/processRequests.js [--config regions.json] [--out requested-regions.json]
 * Prints a JSON summary; writes "changed=true|false" to $GITHUB_OUTPUT when available.
 */
import {readFileSync, writeFileSync, existsSync, appendFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readRequests, planDemand, planPrecise, planPinnedUsage} from '../src/requests/regionRequests.js';
import {openLedger, politeText} from '../src/sources/politeSources.js';
import {overpassFor, OVERPASS_FULL_MAX_KM2} from '../src/sources/overpassArea.js';
import {readOrders, planFullOrders, boxAreaKm2, DEFAULT_BYTES_PER_KM2} from '../src/requests/fullOrders.js';
import {tileFor} from '../src/client/gamegis-client.js';

const pick = (o, keys) => Object.fromEntries(keys.filter(k => Number.isFinite(o[k])).map(k => [k, o[k]]));
const UA = {'user-agent': 'GameGIS-Broker/0.1 region-requests'};

/**
 * The responses CSV link is private (it reveals coarse player locations and times): it comes from the
 * REQUESTS_CSV_URL secret of the tiles repository, never from the public regions.json.
 */
export async function processRequests({configPath = 'regions.json', outPath = 'requested-regions.json', usagePath = 'pinned-usage.json', fullPath = 'full-areas.json', fetchImpl = fetch,
  indexCachePath = null, ledgerPath = null, sleep = undefined,
  now = new Date(), csvUrl = process.env.REQUESTS_CSV_URL, siteUrl = process.env.TILES_SITE_URL,
  apps = (process.env.REQUESTS_APPS ?? '').split(',').map(x => x.trim()).filter(Boolean)} = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const s = config.regionRequests ?? {};
  if (!csvUrl) return {configured: false, changed: false, note: 'REQUESTS_CSV_URL secret is not set'};
  const requested = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : {regions: []};
  requested.precise ??= [];
  const previousUsage = existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, 'utf8')).areas ?? [] : [];

  const get = async (url, kind) => {
    const res = await fetchImpl(url, {headers: UA, cache: 'no-store'});
    if (!res.ok) throw new Error(`${kind} unavailable: HTTP ${res.status}`);
    return res;
  };
  const csv = await (await get(csvUrl, 'requests CSV')).text();
  const {requests, rejected} = readRequests(csv, {columns: s.columns, apps});

  let bundles = {}, report = null, manifest = null;
  const site = siteUrl ?? s.siteUrl;
  if (site) {
    manifest = await (await get(new URL('manifest.json', site).href, 'manifest')).json();
    bundles = manifest.bundles ?? {};
    try { report = await (await get(new URL('export-report.json', site).href, 'export report')).json(); } catch { report = null; }
  }
  const isPublished = p => { const t = tileFor(p.lat, p.lon, 13); return Boolean(bundles[`13/${t.x}/${t.y}`]); };
  const sizesMB = Object.fromEntries((report?.regions ?? []).map(r => [r.id, (r.storedBytes ?? 0) / 1048576]));
  const pinnedMB = config.regions.reduce((a, r) => a + (sizesMB[r.id] ?? 0), 0);

  // Geofabrik sometimes refuses build machines (2026-11-16): fall back to the last saved copy of its index
  // (region outlines change rarely), so planning does not stop and does not hammer the server.
  // Polite (owner 2026-11-18): the index is fetched at most once a day, counted in the source journal.
  const ledger = openLedger(ledgerPath, {now: () => now});
  const today = now.toISOString().slice(0, 10), haveCopy = indexCachePath && existsSync(indexCachePath);
  let index;
  try {
    if (haveCopy && ledger.file('geofabrik:index-v1.json')?.checkedOn === today) {
      index = JSON.parse(readFileSync(indexCachePath, 'utf8'));
    } else {
      const {res, text} = await politeText(ledger, 'geofabrik', 'https://download.geofabrik.de/index-v1.json', {fetchImpl, ...(sleep ? {sleep} : {})});
      if (!res.ok) throw new Error(`Geofabrik index unavailable: HTTP ${res.status}`);
      index = JSON.parse(text);
      ledger.setFile('geofabrik:index-v1.json', {checkedOn: today});
      if (indexCachePath) writeFileSync(indexCachePath, text);
    }
  } catch (e) {
    if (!haveCopy) throw e;
    console.log(`::warning::Geofabrik index unavailable (${e.message}); using the saved copy`);
    index = JSON.parse(readFileSync(indexCachePath, 'utf8'));
  } finally { ledger.save(); }
  const {regions, changes, pinnedRequests} = planDemand(requests, config.regions, requested.regions, index, {
    maxNewPerRun: s.maxNewPerRun ?? 2, maxTotalRegions: s.maxTotalRegions ?? 15, budgetMB: s.budgetMB ?? 700,
    sizesMB, pinnedMB, isPublished, now, ...pick(s, ['windowDays', 'activityDays', 'minRadiusKm', 'maxRadiusKm', 'marginKm', 'reachKm'])});
  // Base areas first; precise copies get only the space left (they are evicted first).
  const est = r => sizesMB[r.id] ?? 0.02 * r.publish.circle.radiusKm ** 2;
  const baseMB = pinnedMB + regions.reduce((a, r) => a + est(r), 0);
  const {precise, changes: preciseChanges} = planPrecise(requests, requested.precise, index, {baseMB, budgetMB: s.budgetMB ?? 700, sizesMB, now});
  const {usage: pinnedUsage, changes: usageChanges} = planPinnedUsage(pinnedRequests, previousUsage, index, {now,
    ...pick(s, ['windowDays', 'activityDays', 'minRadiusKm', 'maxRadiusKm', 'marginKm', 'reachKm'])});
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const changed = !same(regions, requested.regions) || !same(precise, requested.precise);
  const usageChanged = !same(pinnedUsage, previousUsage);
  if (changed) writeFileSync(outPath, JSON.stringify({regions, precise, updatedAt: now.toISOString()}, null, 2) + '\n');
  // Observation only: a separate file that no build reads (it never triggers or changes a tiles build).
  if (usageChanged) writeFileSync(usagePath, JSON.stringify({note: 'Where people play inside pinned regions (coarse areas, ISO weeks). Observation only.',
    areas: pinnedUsage, updatedAt: now.toISOString()}, null, 2) + '\n');

  // Full-map area orders (owner 2026-11-30): closed orders sheet -> public full-areas.json (no dates, no app ids).
  let fullChanged = false, fullChanges = null;
  if (fullPath && existsSync(fullPath)) {
    const fullState = JSON.parse(readFileSync(fullPath, 'utf8'));
    let orders = [];
    try { orders = readOrders(await (await get(`${csvUrl}${csvUrl.includes('?') ? '&' : '?'}sheet=orders`, 'orders CSV')).text()); }
    catch (e) { console.log(`::warning::full-area orders unavailable (${String(e.message).replace(/https?:\/\/\S+/g, '<url>')})`); orders = null; }
    if (orders) {
      const haveExtracts = new Set([...config.regions, ...regions, ...(fullState.full ?? [])].map(r => r.extract).filter(Boolean));
      const built = manifest?.fullAreas?.areas ?? [];
      const usedBytes = built.reduce((a, x) => a + (x.bytes ?? 0), 0);
      const densities = built.map(x => x.bytes / Math.max(0.05, boxAreaKm2(x.bbox)));
      const bytesPerKm2 = densities.length ? Math.max(DEFAULT_BYTES_PER_KM2, ...densities) : DEFAULT_BYTES_PER_KM2;
      const r = planFullOrders(orders, fullState, {index, haveExtracts, now, usedBytes, bytesPerKm2});
      const next = {...fullState, full: r.full, orders: r.orders, lands: r.lands};
      fullChanged = !same(next.full, fullState.full) || !same(next.orders ?? [], fullState.orders ?? []) || !same(next.lands, fullState.lands);
      if (fullChanged) writeFileSync(fullPath, JSON.stringify(next, null, 2) + '\n');
      fullChanges = r.changes;
    }
  }
  // Accepted orders whose area is not on the site yet (an earlier build failed, e.g. the source refused): build again —
  // only when a source for them is not paused (Geofabrik, or Overpass for small areas), so no refusing source is asked
  // again before its pause ends.
  let retryFull = [];
  if (manifest && fullPath && existsSync(fullPath)) {
    const onSite = new Set((manifest?.fullAreas?.areas ?? []).map(a => a.orderId).filter(Boolean));
    const st = JSON.parse(readFileSync(fullPath, 'utf8'));
    const pending = (st.full ?? []).filter(d => d.orderId && !onSite.has(d.orderId));
    // buildable now: Geofabrik is not paused, or the area is small enough for its (not paused) Overpass fallback
    const canTry = d => !ledger.isPaused('geofabrik') || (d.bbox && boxAreaKm2(d.bbox) <= OVERPASS_FULL_MAX_KM2 && !ledger.isPaused(overpassFor(d.extract)));
    retryFull = pending.filter(canTry).map(d => d.orderId);
    if (pending.length > retryFull.length) console.log(`::notice::${pending.length - retryFull.length} ordered area(s) wait: their sources are paused`);
  }
  return {configured: true, changed: changed || fullChanged || retryFull.length > 0, fullChanged, retryFull, fullChanges, requests: requests.length, rejected, ...changes,
    regions: regions.map(r => ({id: r.id, radiusKm: r.publish.circle.radiusKm, rating: r.rating, extract: r.extract})),
    precise: precise.map(r => ({id: r.id, radiusKm: r.publish.circle.radiusKm, precision: r.precision})), preciseChanges,
    pinnedUsage: pinnedUsage.map(r => ({id: r.id, radiusKm: r.publish.circle.radiusKm, rating: r.rating})), usageChanged, usageChanges};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  processRequests({configPath: opt('--config') ?? 'regions.json', outPath: opt('--out') ?? 'requested-regions.json', indexCachePath: opt('--index-cache') ?? null, ledgerPath: opt('--ledger') ?? null}).then(r => {
    console.log(JSON.stringify(r, null, 2));
    console.log(`::notice::requests ${r.requests ?? 0}, rejected ${r.rejected ?? 0}, added ${(r.added ?? []).length}, resized ${(r.resized ?? []).length}, changed ${r.changed}${r.configured === false ? ' (not configured)' : ''}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${r.changed}\nusage_changed=${Boolean(r.usageChanged)}\n`);
  }, e => {
    // GitHub shows "::error::" lines as annotations, readable without the full log; never print the CSV URL.
    const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, '<url>');
    console.error(`::error::processRequests failed: ${msg}${e?.cause ? ` (cause: ${String(e.cause.message ?? e.cause).replace(/https?:\/\/\S+/g, '<url>')})` : ''}`);
    process.exitCode = 1;
  });
}
