#!/usr/bin/env node
/**
 * Manual: lists one folder of a fallback source (one small polite request, counted in the journal), to learn how the
 * source names its regions before mapping them (owner 2026-12-16, alternative names for Russia).
 *   node tools/listSource.js osmfr russia --ledger source-usage.json
 */
import {openLedger, politeText} from '../src/sources/politeSources.js';

const BASES = {osmfr: 'https://download.openstreetmap.fr/extracts/'};
export function listingEntries(html) {
  const out = [];
  for (const m of String(html).matchAll(/<a href="([^"?/][^"]*)">[^<]*<\/a>\s*([^<\n]*)/g)) {
    const name = decodeURIComponent(m[1]);
    if (name.startsWith('..')) continue;
    out.push({name, info: m[2].trim().replace(/\s+/g, ' ')});
  }
  return out;
}

const [id, path = ''] = process.argv.slice(2);
if (!BASES[id] || !/^[a-z0-9_/-]*$/.test(path)) { console.error('Usage: node tools/listSource.js osmfr <folder, e.g. russia>'); process.exit(2); }
const i = process.argv.indexOf('--ledger'), ledger = openLedger(i > 0 ? process.argv[i + 1] : null);
try {
  const {res, text} = await politeText(ledger, id, BASES[id] + (path ? path.replace(/\/?$/, '/') : ''));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const entries = listingEntries(text);
  console.log(`::notice::${id} ${path || '/'}: ${entries.length} entries`);
  for (const e of entries) console.log(`${e.name}\t${e.info}`);
} catch (e) { console.log(`::error::${id} ${path}: ${e.message}`); process.exitCode = 1; }
finally { ledger.save(); }
