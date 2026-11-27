import { compact, decodeHtml, readJson, readText, structuredData } from './http.js';
import { bareHost, canonicalProduct, coverageUrl, preferredTitles } from './retailers.js';

const FEED_PAGE_SIZE = 100;
const PAGE_LIMIT = 10;
const HTML_LIMIT = 2_300_000;
const brand = /\bnee[\s-]*doh\b/i;
const titles = /\bnee[\s-]*doh\b/gi;

export async function readRetailer(shop, saved, deadline) {
  if (shop.collection) {
    return readFeed(shop, saved, deadline, page => {
      const path = `/collections/${shop.collection}/products.json?limit=${FEED_PAGE_SIZE}&page=${page}`;
      return readJson(shop.url + path, { limit: 1_750_000, timeout: 4200 }).then(data => data.products);
    }, shopifyProduct);
  }
  if (shop.catalogueType === 'woocommerce') {
    try {
      return await readFeed(shop, saved, deadline, page => {
        const path = `/wp-json/wc/store/v1/products?search=needoh&per_page=${FEED_PAGE_SIZE}&page=${page}`;
        return readJson(shop.url + path, { limit: 1_950_000, timeout: 4200 });
      }, wooProduct);
    } catch (error) {
      if (error.status === 403 || error.status === 429) throw error;
    }
  }
  return readCatalogue(shop, saved, deadline);
}

async function readFeed(shop, saved, deadline, pageLoader, formatProduct) {
  const byUrl = new Map();
  let partial = false;
  for (let page = 1; page <= PAGE_LIMIT; page++) {
    if (Date.now() >= deadline) { partial = true; break; }
    let items;
    try {
      items = await pageLoader(page);
      if (!Array.isArray(items)) throw new Error('Retailer feed format changed');
    } catch (error) {
      if (page === 1) throw error;
      partial = true;
      break;
    }
    for (const item of items) {
      const row = formatProduct(shop, item, saved, byUrl);
      if (row) byUrl.set(row.url, row);
    }
    if (items.length < FEED_PAGE_SIZE) break;
    if (page === PAGE_LIMIT) partial = true;
  }
  return { listings: [...byUrl.values()], partial };
}

function shopifyProduct(shop, product, saved) {
  if (![product?.title, product?.vendor].some(value => brand.test(value ?? ''))) return null;
  if (!/^[a-z\d][a-z\d-]*$/i.test(product.handle ?? '')) return null;
  const url = canonicalProduct('/products/' + product.handle, shop);
  const variants = Array.isArray(product.variants) ? product.variants : [];
  const available = variants.filter(variant => variant.available === true);
  const unknown = /\b(?:pre[ -]?order|coming soon)\b/i.test(product.title ?? '');
  const status = unknown ? 'unknown' : available.length ? 'in' :
    variants.length && variants.every(variant => variant.available === false) ? 'out' : 'unknown';
  const prices = (available.length ? available : variants).map(variant => validPrice(variant.price)).filter(price => price !== null);
  return makeListing(shop, url, {
    sellerTitle: product.title,
    title: preferredTitles[shop.id]?.[product.handle],
    image: imageUrl(product.images?.[0]?.src, shop),
    status,
    price: prices.length ? Math.min(...prices) : null,
    priceVaries: new Set(prices).size > 1,
  }, saved);
}

function wooProduct(shop, product, saved) {
  if (!brand.test(product?.name ?? '')) return null;
  const url = canonicalProduct(product.permalink, shop);
  const scale = product.prices?.currency_minor_unit ?? 2;
  const value = validPrice(product.prices?.price);
  const price = product.prices?.currency_code === 'GBP' && value !== null ? value / 10 ** scale : null;
  const status = product.is_on_backorder || /\bpre[ -]?order\b/i.test(product.name) ? 'unknown' :
    product.is_in_stock === false ? 'out' : product.is_in_stock === true && product.is_purchasable === true ? 'in' : 'unknown';
  return makeListing(shop, url, { sellerTitle: product.name, price, status, image: imageUrl(product.images?.[0]?.thumbnail, shop) }, saved);
}

async function readCatalogue(shop, saved, deadline) {
  const byUrl = new Map();
  const visited = new Set();
  let current = coverageUrl(shop);
  let partial = false;
  while (current && !visited.has(current)) {
    if (visited.size >= PAGE_LIMIT || Date.now() >= deadline) { partial = true; break; }
    let result;
    try {
      result = await readText(current, { limit: HTML_LIMIT, timeout: 4300 });
    } catch (error) {
      if (!visited.size) throw error;
      partial = true;
      break;
    }
    visited.add(current);
    const listingRows = shop.catalogueType === 'waterstones' ? waterstonesRows(result.text, shop, saved) : catalogueRows(result.text, shop, saved);
    listingRows.forEach(row => byUrl.set(row.url, row));
    current = nextCataloguePage(result.text, current, shop);
  }

  return { listings: [...byUrl.values()], partial };
}

export function waterstonesRows(html, shop, saved) {
  const result = [];
  const parts = html.split(/<div class=["']book-preview book-preview-grid-item[^>]*>/i).slice(1);
  for (const card of parts) {
    const titleLink = card.match(/<a\b([^>]*class=["']title [^"']*["'][^>]*)>([\s\S]*?)<\/a>/i);
    const title = markupText(titleLink?.[2]);
    const url = canonicalProduct(attr(titleLink?.[1], 'href'), shop);
    if (!url || !brand.test(title)) continue;
    const price = validPrice(markupText(card.match(/<span\b[^>]*class=["']price["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]).replace(/^£/, ''));
    const availability = markupText(card.match(/<span\b[^>]*class=["']format["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]);
    const stock = /\bin stock online\b/i.test(availability) ? 'in' :
      /\b(?:out of stock|unavailable online)\b/i.test(availability) ? 'out' : 'unknown';
    const image = imageUrl(card.match(/data-src=["'](https:\/\/cdn\.waterstones\.com\/[^"']+)["']/i)?.[1], shop);
    const listing = makeListing(shop, url, { sellerTitle: title, image, price, status: stock }, saved);
    if (listing) result.push(listing);
  }
  return result;
}

function catalogueRows(html, shop, saved) {
  const rows = new Map();
  for (const listing of structuredData(html)) {
    if (![listing?.['@type']].flat().includes('Product') || !brand.test(listing.name ?? '')) continue;
    const url = canonicalProduct(listing.url ?? listing.offers?.url, shop);
    const row = makeListing(shop, url, schemaProduct(listing, shop), saved);
    if (row) rows.set(row.url, row);
  }
  for (const [, attributes, body] of html.matchAll(/<a\b([^>]*\bhref\s*=\s*["'][^>]+)>([\s\S]*?)<\/a>/gi)) {
    const url = canonicalProduct(attr(attributes, 'href'), shop);
    if (!url || rows.has(url) || url === coverageUrl(shop)) continue;
    const samples = [markupText(body), attr(attributes, 'title'), attr(attributes, 'aria-label'), attr(body, 'alt')];
    const title = samples.find(sample => brand.test(sample) && sample.length <= 160);
    if (!title) continue;
    const row = makeListing(shop, url, { sellerTitle: title, image: imageUrl(attr(body, 'src'), shop) }, saved);
    if (row) rows.set(row.url, row);
  }
  return [...rows.values()];
}

export function productSchema(html, url, shop) {
  return structuredData(html).find(item => {
    if (![item?.['@type']].flat().includes('Product') || !brand.test(item.name ?? '')) return false;
    const declared = item.url ?? item.offers?.url ?? item['@id'];
    return !declared || canonicalProduct(declared, shop) === url;
  });
}

export function schemaProduct(product, shop) {
  const offers = [product.offers ?? []].flat().flatMap(offer => [offer, ...[offer?.offers ?? []].flat()]);
  const statuses = offers.map(offer => String(offer?.availability ?? '').split('/').at(-1).toLowerCase());
  const outOfStock = ['outofstock', 'soldout', 'discontinued'];
  const inStock = ['instock', 'limitedavailability'];
  const status = statuses.some(value => inStock.includes(value)) ? 'in' :
    statuses.some(value => outOfStock.includes(value)) &&
    statuses.every(value => !value || outOfStock.includes(value)) ? 'out' : 'unknown';
  const validOffers = offers.filter(offer => offer?.priceCurrency === 'GBP' &&
    (status !== 'in' || inStock.includes(String(offer.availability).split('/').at(-1).toLowerCase())));
  const prices = validOffers.map(offer => validPrice(offer.price ?? offer.lowPrice)).filter(price => price !== null);
  const picture = [product.image ?? []].flat()[0];
  return {
    sellerTitle: product.name,
    image: imageUrl(picture?.url ?? picture, shop),
    status,
    price: prices.length ? Math.min(...prices) : null,
    priceVaries: new Set(prices).size > 1,
  };
}

export function makeListing(shop, url, details, saved = new Map()) {
  if (!url) return null;
  const fallback = saved.get(url);
  const title = compact(details.sellerTitle, 200).replace(titles, 'NeeDoh');
  if (!title && !fallback) return null;
  return {
    id: fallback?.id ?? `${shop.id}:${new URL(url).pathname}`,
    retailerId: shop.id,
    title: details.title ?? fallback?.title ?? title,
    search: title || fallback?.search,
    url,
    image: details.image ?? fallback?.image ?? null,
    price: details.price ?? null,
    priceVaries: Boolean(details.priceVaries),
    status: details.status ?? 'unknown',
  };
}

export function nextCataloguePage(html, current, shop) {
  const currentUrl = new URL(current);
  for (const [, attributes] of html.matchAll(/<(?:link|a)\b([^>]+)>/gi)) {
    const rel = attr(attributes, 'rel');
    const cls = attr(attributes, 'class');
    if (rel !== 'next' && !/(?:^|\s)next(?:\s|$)/.test(cls)) continue;
    const href = attr(attributes, 'href');
    if (!href) continue;
    try {
      const url = new URL(href, currentUrl);
      const samePath = url.pathname.replace(/\/page\/\d+\/?$/, '') === currentUrl.pathname.replace(/\/page\/\d+\/?$/, '');
      const hasPage = /\/page\/\d+\/?$/.test(url.pathname) || ['page', 'pagenumber'].some(key => /^\d+$/.test(url.searchParams.get(key) ?? ''));
      if (url.protocol === 'https:' && bareHost(url.hostname) === bareHost(new URL(shop.url).hostname) && samePath && hasPage && url.href !== current) {
        return url.href;
      }
    } catch { /* Ignore links that the retailer did not publish as usable URLs. */ }
  }
  return null;
}

export function attr(text, name) {
  return decodeHtml(String(text ?? '').match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1] ?? '');
}

export function markupText(value) {
  return compact(String(value ?? '').replace(/<[^>]+>/g, ' '), 300);
}

export function imageUrl(value, shop) {
  if (!value) return null;
  try {
    const url = new URL(String(value).replace(/^\/\//, 'https://'), shop.url);
    const hosts = [bareHost(new URL(shop.url).hostname), 'cdn.shopify.com', 'bigcommerce.com', 'bigcommerce.net'];
    if (url.protocol !== 'https:' || !hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return null;
    if (url.hostname === 'cdn.shopify.com') url.searchParams.set('width', '160');
    return url.href;
  } catch { return null; }
}

function validPrice(value) {
  if (value === null || value === undefined || value === '') return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}
