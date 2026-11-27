import { parseDocument } from 'htmlparser2';
import { readText } from './http.js';
import { productSchema, schemaProduct } from './retailer-readers.js';
import { canonicalProduct } from './retailers.js';

export const PRODUCT_BATCH_SIZE = 6;
const PAGE_READS_AT_ONCE = 2;
const MAX_PAGE_BYTES = 2_500_000;
const brand = /\bnee[\s\-‑–]*doh\b/i;
const stockText = /\b(?:sold[\s-]+out|out[\s-]+of[\s-]+stock)\b/i;
const accessPage = /^(?:access denied|attention required|just a moment|forbidden|request blocked|verify you are human|robot check|please enable (?:javascript|cookies))\b/i;
const ignoredTags = new Set(['script', 'style', 'template', 'noscript', 'nav', 'footer', 'aside', 'option', 'dialog', 'product-recommendations']);
const unrelatedSection = /(?:^|[\s_-])(?:recommendations?|related|recently[-_ ]viewed|you[-_ ](?:may|might)[-_ ]also|cross[-_ ]sell|complementary|upsell|product[-_ ]grid|product[-_ ]card|cart[-_ ]drawer|reviews?)(?:$|[\s_-])/i;

export async function checkProductBatch(shop, urls) {
  const readings = [];
  let stopReason = null;
  for (let index = 0; index < urls.length; index += PAGE_READS_AT_ONCE) {
    const group = urls.slice(index, index + PAGE_READS_AT_ONCE);
    const groupReadings = await Promise.all(group.map(url => checkProduct(url, shop)));
    readings.push(...groupReadings);
    if (groupReadings.some(row => row.reason === 'rate-limited')) {
      stopReason = 'rate-limited';
    } else if (groupReadings.length === PAGE_READS_AT_ONCE && groupReadings.every(row => row.reason === 'blocked')) {
      stopReason = 'blocked';
    }
    if (stopReason) break;
  }
  return { readings, stopReason };
}

async function checkProduct(url, shop) {
  if (canonicalProduct(url, shop) !== url) return { url, status: 'unknown', reason: 'unreadable', checkedAt: null };
  try {
    const { text } = await readText(url, {
      limit: MAX_PAGE_BYTES,
      timeout: 4500,
      headers: { Accept: 'text/html, application/xhtml+xml' },
      allowRedirect: next => canonicalProduct(next, shop) === url,
    });
    const result = classifyProductPage(text, url, shop);
    return { url, ...result, checkedAt: result.status === 'unknown' ? null : new Date().toISOString() };
  } catch (error) {
    const reason = error.status === 429 ? 'rate-limited' :
      [401, 403, 451].includes(error.status) ? 'blocked' : 'unreadable';
    return { url, status: 'unknown', reason, checkedAt: null };
  }
}

export function classifyProductPage(html, url, shop) {
  const root = parseDocument(html);
  const title = nodeText(findNode(root, node => node.name === 'title'));
  const headings = findNodes(root, node => node.name === 'h1');
  if (accessPage.test(title) || headings.some(node => accessPage.test(nodeText(node)))) {
    return { status: 'unknown', reason: 'blocked' };
  }

  const heading = headings.find(node => brand.test(nodeText(node)));
  const canon = findNode(root, node => node.name === 'link' && node.attribs?.rel?.toLowerCase() === 'canonical');
  if (canon?.attribs.href && canonicalProduct(canon.attribs.href, shop) !== url) {
    return { status: 'unknown', reason: 'unreadable' };
  }
  const schema = productSchema(html, url, shop);
  if (!heading && !schema?.url && !schema?.offers?.url && !schema?.['@id']) return { status: 'unknown', reason: 'unreadable' };

  const body = findNode(root, node => node.name === 'body');
  const main = enclosingMain(heading) ?? findNode(body, isMain) ?? body;
  if (!main) return { status: 'unknown', reason: 'unreadable' };
  const facts = schema && schemaProduct(schema, shop);
  const text = visibleProductText(main, url, shop).replace(/\bnot\s+(?:sold\s+out|out\s+of\s+stock)\b/gi, '');
  const soldOut = stockText.test(text) || facts?.status === 'out';
  return {
    status: soldOut ? 'out' : 'in',
    price: facts?.price ?? null,
    priceVaries: Boolean(facts?.priceVaries),
  };
}

function isMain(node) {
  return node.name === 'main' || node.attribs?.role === 'main';
}

function enclosingMain(heading) {
  for (let node = heading; node; node = node.parent) if (isMain(node)) return node;
  return null;
}

function nodeText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.data;
  return (node.children ?? []).map(nodeText).join(' ').replace(/\s+/g, ' ').trim();
}

function findNode(root, predicate) {
  return findNodes(root, predicate, true)[0];
}

function findNodes(root, predicate, first = false) {
  const matches = [];
  const pending = root ? [root] : [];
  while (pending.length) {
    const node = pending.pop();
    if (predicate(node)) {
      matches.push(node);
      if (first) break;
    }
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
  return matches;
}

function visibleProductText(root, url, shop) {
  const pieces = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'text') {
      const clean = node.data.trim();
      if (clean) pieces.push(clean);
      continue;
    }
    if (node !== root && (isUnrelated(node, url, shop) || (root.name === 'body' && node.name === 'header'))) continue;
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
  return pieces.join(' ').replace(/\s+/g, ' ');
}

function isUnrelated(node, url, shop) {
  if (ignoredTags.has(node.name)) return true;
  const attrs = node.attribs;
  if (!attrs) return false;
  if (Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden'] === 'true' ||
      /(?:^|;)\s*(?:display:\s*none|visibility:\s*hidden)\b/i.test(attrs.style ?? '')) return true;
  if (/(?:^|\s)(?:hidden|d-none)(?:\s|$)/i.test(attrs.class ?? '')) return true;
  if (/(?:^|\s)price__badge-sold-out(?:\s|$)/i.test(attrs.class ?? '')) {
    let parent = node.parent;
    while (parent && !/(?:^|\s)price--sold-out(?:\s|$)/i.test(parent.attribs?.class ?? '')) parent = parent.parent;
    if (!parent) return true;
  }
  if (unrelatedSection.test(`${attrs.id ?? ''} ${attrs.class ?? ''}`)) return true;
  const linkedProduct = node.name === 'a' && attrs.href && canonicalProduct(attrs.href, shop);
  return Boolean(linkedProduct && linkedProduct !== url);
}
