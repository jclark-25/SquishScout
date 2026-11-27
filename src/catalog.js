import { canonicalProduct, coverageUrl, retailers } from './retailers.js';
import { readRetailer } from './retailer-readers.js';
import { readReports } from './stock-reports.js';
import seed from './seed.json' with { type: 'json' };

const CACHE_MS = 290_000;
const MIN_REFRESH_MS = 15_000;
const CHECK_BUDGET_MS = 17_000;
const SIMULTANEOUS_RETAILERS = 4;
const statusRank = { in: 0, out: 1, unknown: 2 };
const featured = [
  'needoh nice cube', 'needoh dream drop', 'needoh gumdrop', 'needoh nice cube swirl',
  'needoh nice ice baby', 'needoh niceberg', 'needoh sploot splat', 'needoh fuzz ball',
];
const savedByShop = new Map(retailers.map(shop => {
  const rows = seed.filter(item => item.retailerId === shop.id).flatMap(item => {
    const url = canonicalProduct(item.url, shop);
    return url ? [[url, { ...item, url, image: item.image ?? null, price: null, priceVaries: false, status: 'unknown' }]] : [];
  });
  return [shop.id, new Map(rows)];
}));
const savedByUrl = new Map([...savedByShop.values()].flatMap(shop => [...shop]));
let cached;

export function savedCatalog() {
  return {
    listings: sortListings([...savedByUrl.values()]),
    sources: retailers.map(shop => stockSource(shop, 'pending', savedByShop.get(shop.id).size)),
    reports: [],
    checkedAt: null,
    lastAttemptAt: null,
  };
}

export async function getCatalog(refresh = false) {
  const start = Date.now();
  if (cached && start - cached.start < (refresh ? MIN_REFRESH_MS : CACHE_MS)) return cached.data;
  const data = await loadCatalog(start, cached?.data);
  if (!cached || cached.start <= start) cached = { start, data };
  return data;
}

async function loadCatalog(start, previous) {
  const deadline = start + CHECK_BUDGET_MS;
  const reportsRequest = readReports(savedByUrl);
  const results = [];
  for (let index = 0; index < retailers.length; index += SIMULTANEOUS_RETAILERS) {
    const batch = retailers.slice(index, index + SIMULTANEOUS_RETAILERS);
    results.push(...await Promise.all(batch.map(shop => checkShop(shop, deadline))));
  }
  const reports = await reportsRequest;
  const byUrl = new Map(savedByUrl);
  // Retain newly discovered listing links during a retailer outage. Stock and
  // prices still need new evidence from the retailer or an independent report.
  for (const item of previous?.listings ?? []) {
    if (!byUrl.has(item.url)) byUrl.set(item.url, { ...item, status: 'unknown', price: null, evidence: undefined });
  }
  for (const result of results) for (const row of result.listings) byUrl.set(row.url, row);
  for (const report of reports) {
    for (const row of report.readings) {
      const current = byUrl.get(row.url);
      if (current && (current.status !== 'unknown' || current.evidence)) continue;
      byUrl.set(row.url, { ...row, price: current?.price ?? null });
    }
  }

  const listings = [...byUrl.values()];
  const byRetailer = new Map(retailers.map(shop => [shop.id, { listings: 0, direct: 0, reported: 0 }]));
  for (const listing of listings) {
    const counts = byRetailer.get(listing.retailerId);
    counts.listings++;
    if (listing.status !== 'unknown') counts[listing.evidence ? 'reported' : 'direct']++;
  }
  const sources = results.map(({ source }) => {
    const count = byRetailer.get(source.id);
    return { ...source, listingCount: count.listings, directCount: count.direct, reportedCount: count.reported };
  });
  const checkedAt = [
    ...sources.map(source => source.checkedAt),
    ...reports.filter(report => report.freshStockReport).map(report => report.observedAt),
  ].filter(Boolean).sort().at(-1) ?? null;
  return {
    listings: sortListings(listings),
    sources,
    reports: reports.map(({ readings, ...report }) => ({ ...report, listingCount: readings.length })),
    checkedAt,
    lastAttemptAt: new Date(start).toISOString(),
  };
}

function stockSource(shop, state, listingCount, checkedAt = null, failure = null) {
  return { id: shop.id, name: shop.name, url: coverageUrl(shop), state, listingCount, checkedAt, failure };
}

async function checkShop(shop, deadline) {
  const saved = savedByShop.get(shop.id);
  if (Date.now() >= deadline) return { source: stockSource(shop, 'unavailable', saved.size, null, 'timeout'), listings: [] };
  try {
    const { listings, partial } = await readRetailer(shop, saved, deadline);
    const known = listings.filter(item => item.status !== 'unknown').length;
    const state = !listings.length ? 'empty' :
      known < Math.max(listings.length, saved.size) || partial ? 'partial' : 'checked';
    return { source: stockSource(shop, state, listings.length, known ? new Date().toISOString() : null), listings };
  } catch (error) {
    const failure = error.status === 403 ? 'blocked' : error.status === 429 ? 'rate-limited' :
      error.name === 'TimeoutError' ? 'timeout' : 'unavailable';
    return { source: stockSource(shop, 'unavailable', saved.size, null, failure), listings: [] };
  }
}

function compareListings(a, b) {
  const rank = title => {
    const index = featured.indexOf(title.toLowerCase());
    return index < 0 ? featured.length : index;
  };
  return statusRank[a.status] - statusRank[b.status] || rank(a.title) - rank(b.title) ||
    a.title.localeCompare(b.title, 'en-GB') || a.retailerId.localeCompare(b.retailerId);
}

function sortListings(listings) {
  const seen = new Map();
  return [...listings].sort(compareListings).map(item => {
    const key = item.status + ':' + item.title.toLowerCase();
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    return { item, repeat };
  }).sort((a, b) => statusRank[a.item.status] - statusRank[b.item.status] || a.repeat - b.repeat)
    .map(row => row.item);
}
