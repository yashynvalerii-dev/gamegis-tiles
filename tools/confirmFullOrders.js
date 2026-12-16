#!/usr/bin/env node
/**
 * After a successful deploy (owner 2026-12-16): confirms ordered full areas on the PUBLISHED site and records READY in
 * full-areas.json at once, instead of waiting for the next planning run (GitHub's 3-hour schedule is not punctual).
 *
 *   node tools/confirmFullOrders.js --site <primary site URL> [--mirror <URL>]... [--file full-areas.json]
 *
 * An order becomes READY only when the primary site's manifest lists its area AND the area file downloads with the
 * published SHA-256. Mirrors are checked and reported separately; a lagging mirror never blocks READY. Idempotent:
 * READY orders are left as they are; nothing is written when nothing changed. Exit 0 also when the site is unreachable
 * (the planner confirms later); prints a JSON summary. Exit 3 (CLI only): an order already has its area id but is not
 * confirmed yet — the workflow waits a minute and runs again.
 */
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const sha256 = b => createHash('sha256').update(b).digest('hex');

async function fetchBytes(url, fetchImpl) {
  const res = await fetchImpl(url, {cache: 'no-store'});
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Which orders are confirmed on one copy of the site: Map orderId -> areaId. */
export async function publishedOrders(siteUrl, fetchImpl = fetch) {
  const base = siteUrl.endsWith('/') ? siteUrl : siteUrl + '/';
  const manifest = JSON.parse((await fetchBytes(base + 'manifest.json', fetchImpl)).toString('utf8'));
  const ok = new Map(), problems = [];
  for (const a of manifest.fullAreas?.areas ?? []) {
    if (!a.orderId) continue;
    try {
      const bytes = await fetchBytes(base + a.path, fetchImpl);
      if (sha256(bytes) !== a.sha256) throw new Error(`checksum mismatch ${a.path}`);
      ok.set(a.orderId, a.id);
    } catch (e) { problems.push({orderId: a.orderId, error: e.message}); }
  }
  return {ok, problems};
}

/** Sets READY (with areaId) for confirmed orders; returns {state, changed: [orderId]}. */
export function applyConfirmed(state, confirmed) {
  const changed = [];
  const orders = (state.orders ?? []).map(o => {
    const areaId = confirmed.get(o.orderId);
    if (!areaId || (o.status === 'READY' && o.areaId === areaId)) return o;
    changed.push(o.orderId);
    return {orderId: o.orderId, status: 'READY', areaId};
  });
  return {state: {...state, orders}, changed};
}

export async function confirmFullOrders({site, mirrors = [], file = 'full-areas.json'}, {fetchImpl = fetch, log = console.log} = {}) {
  const summary = {site, confirmed: [], changed: [], pending: [], problems: [], mirrors: []};
  let primary;
  try { primary = await publishedOrders(site, fetchImpl); } catch (e) {
    summary.problems.push({error: `primary site: ${e.message}`}); log(JSON.stringify(summary)); return summary;
  }
  summary.confirmed = [...primary.ok.keys()]; summary.problems = primary.problems;
  for (const m of mirrors) {
    try { const r = await publishedOrders(m, fetchImpl); summary.mirrors.push({url: m, confirmed: r.ok.size, problems: r.problems.length}); }
    catch (e) { summary.mirrors.push({url: m, error: e.message}); }
  }
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const {state, changed} = applyConfirmed(before, primary.ok);
  summary.changed = changed;
  // built (the area has its id) but not confirmed yet: the CDN may still serve the previous manifest for a few minutes
  const named = new Set((state.full ?? []).filter(d => d.orderId && d.id).map(d => d.orderId));
  summary.pending = state.orders.filter(o => named.has(o.orderId) && o.status !== 'READY').map(o => o.orderId);
  if (changed.length) writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
  log(JSON.stringify(summary));
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2), get = k => args.flatMap((a, i) => a === k ? [args[i + 1]] : []);
  const site = get('--site')[0];
  if (!site) { console.error('Usage: node tools/confirmFullOrders.js --site <URL> [--mirror <URL>]... [--file full-areas.json]'); process.exit(2); }
  const r = await confirmFullOrders({site, mirrors: get('--mirror'), file: get('--file')[0] ?? 'full-areas.json'});
  if (r.pending?.length) process.exitCode = 3;
}
