import { readText } from './http.js';
import { attr, imageUrl, makeListing, markupText } from './retailer-readers.js';
import { bareHost, canonicalProduct, retailers } from './retailers.js';

const DROP_RADAR = { name: 'Drop Radar', url: 'https://dropradar.co.uk/needoh-restock-uk' };
const FIDGET_FINDER = { name: 'Fidget Finder', url: 'https://fidgetfinder.co.uk/needoh-uk' };
const byHost = new Map(retailers.map(shop => [bareHost(new URL(shop.url).hostname), shop]));
const brand = /\bnee[\s-]*doh\b/i;
const MAX_STOCK_AGE = 30 * 60_000;

export async function readReports(saved) {
  return Promise.all([
    readReport(DROP_RADAR, text => dropRadarRows(text, saved)),
    readReport(FIDGET_FINDER, text => fidgetFinderRows(text, saved)),
  ]);
}

async function readReport(report, parse) {
  try {
    const { text } = await readText(report.url, { limit: 320_000, timeout: 4700 });
    const result = parse(text);
    return { ...report, ...result, state: 'read' };
  } catch {
    return { ...report, readings: [], observedAt: null, state: 'unavailable' };
  }
}

export function dropRadarRows(html, saved, now = Date.now()) {
  const timestamp = html.match(/<time\b[^>]*class=["']status-checked["'][^>]*>/i)?.[0];
  const observedAt = validTimestamp(attr(timestamp, 'datetime'), now);
  const stockIsRecent = observedAt !== null && now - Date.parse(observedAt) <= MAX_STOCK_AGE;
  const readings = [];
  for (const [, card] of html.matchAll(/<li\b[^>]*class=["']now-line["'][^>]*>([\s\S]*?)<\/li>/gi)) {
    const link = card.match(/<a\b[^>]*class=["']stock-status__open["'][^>]*>/i)?.[0];
    const title = markupText(card.match(/<b>([\s\S]*?)<\/b>/i)?.[1]);
    const image = attr(card.match(/<img\b[^>]*>/i)?.[0], 'src');
    const listing = reportListing(attr(link, 'href'), title, image, saved);
    if (!listing) continue;
    readings.push({
      ...listing,
      status: stockIsRecent ? 'in' : 'unknown',
      evidence: { source: DROP_RADAR.name, url: DROP_RADAR.url, observedAt, type: stockIsRecent ? 'stock' : 'past-stock' },
    });
  }
  return { readings, observedAt, freshStockReport: stockIsRecent };
}

export function fidgetFinderRows(html, saved) {
  const readings = [];
  for (const [, header, body] of html.matchAll(/<a\b([^>]*class=["']ping["'][^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/class=["']kind kind-restock["']/i.test(body)) continue;
    const title = markupText(body.match(/<span\b[^>]*class=["']ping-name["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]);
    const when = markupText(body).match(/(?:just now|\d+ (?:minutes?|hours?|days?) ago)\b/i)?.[0];
    const img = attr(body.match(/<img\b[^>]*>/i)?.[0], 'src');
    const row = reportListing(attr(header, 'href'), title, img, saved);
    if (!row) continue;
    readings.push({
      ...row,
      evidence: { source: FIDGET_FINDER.name, url: FIDGET_FINDER.url, ageText: when, type: 'restock' },
    });
  }
  return { readings, observedAt: null, freshStockReport: false };
}

function reportListing(href, title, picture, saved) {
  try {
    const url = new URL(href);
    const shop = byHost.get(bareHost(url.hostname));
    if (!shop || !brand.test(title)) return null;
    const canonical = canonicalProduct(url, shop);
    return makeListing(shop, canonical, { sellerTitle: title, image: imageUrl(picture, shop) }, saved);
  } catch { return null; }
}

function validTimestamp(value, now) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now + 60_000 ? new Date(time).toISOString() : null;
}
