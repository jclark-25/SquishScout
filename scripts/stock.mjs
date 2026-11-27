import { getCatalog, savedCatalog } from '../src/catalog.js';
import { checkProductBatch, PRODUCT_BATCH_SIZE } from '../src/product-stock.js';
import { retailers } from '../src/retailers.js';

const SCAN_BUDGET_MS = 180_000;
const SHOPS_AT_ONCE = 8;
const shopsById = new Map(retailers.map(shop => [shop.id, shop]));

export async function stockSnapshot({ refresh = false } = {}) {
  if (!refresh) return { ...savedCatalog(), generatedAt: null, pageScan: null };

  const catalogue = await getCatalog(true);
  const grouped = new Map();
  for (const row of catalogue.listings) {
    if (!grouped.has(row.retailerId)) grouped.set(row.retailerId, []);
    grouped.get(row.retailerId).push(row.url);
  }

  const queue = [...grouped.entries()];
  const stats = new Map();
  const readingsByUrl = new Map();
  const deadline = Date.now() + SCAN_BUDGET_MS;
  async function scanRetailers() {
    for (let group = queue.shift(); group; group = queue.shift()) {
      const [retailerId, urls] = group;
      const shop = shopsById.get(retailerId);
      if (!shop) continue;
      const counts = { total: urls.length, attempted: 0, readable: 0, limited: false };
      stats.set(retailerId, counts);
      const ordered = [...urls].sort();
      for (let offset = 0; offset < ordered.length && Date.now() < deadline; offset += PRODUCT_BATCH_SIZE) {
        const batch = ordered.slice(offset, offset + PRODUCT_BATCH_SIZE);
        const { readings, stopReason } = await checkProductBatch(shop, batch);
        counts.attempted += readings.length;
        for (const reading of readings) {
          if (reading.reason === 'blocked' || reading.reason === 'rate-limited') counts.limited = true;
          if (reading.status === 'unknown') continue;
          counts.readable++;
          readingsByUrl.set(reading.url, reading);
        }
        if (stopReason) break;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SHOPS_AT_ONCE, queue.length) }, scanRetailers));

  const sources = catalogue.sources.map(shop => ({ ...shop, pageChecks: stats.get(shop.id) ?? null }));
  const sourcesById = new Map(sources.map(source => [source.id, source]));
  const listings = catalogue.listings.map(row => {
    const reading = readingsByUrl.get(row.url);
    if (reading) {
      return {
        ...row,
        status: reading.status,
        price: reading.price ?? row.price,
        priceVaries: reading.price === null ? row.priceVaries : reading.priceVaries,
        evidence: { type: 'page', source: 'Product page', url: row.url, observedAt: reading.checkedAt },
      };
    }
    const source = sourcesById.get(row.retailerId);
    if (row.status !== 'unknown' && !row.evidence && source?.checkedAt) {
      return {
        ...row,
        evidence: { type: 'catalogue', source: 'Retailer catalogue', url: source.url, observedAt: source.checkedAt },
      };
    }
    return row;
  });
  const checkedAt = [catalogue.checkedAt, ...Array.from(readingsByUrl.values(), reading => reading.checkedAt)]
    .filter(Boolean).sort().at(-1) ?? null;
  return {
    ...catalogue, listings, sources, checkedAt,
    generatedAt: new Date().toISOString(),
    pageScan: {
      total: listings.length,
      readable: readingsByUrl.size,
      attempted: [...stats.values()].reduce((total, shop) => total + shop.attempted, 0),
      limitedShops: [...stats.values()].filter(shop => shop.limited).length,
    },
  };
}
