import { parse } from 'tldts';
import { compact, readJson } from './http.js';
import { retailers } from './retailers.js';

const DAY_MS = 86_400_000;
const NEW_DOMAIN_DAYS = 90;
const rdapBootstrap = 'https://data.iana.org/rdap/dns.json';
const rdapDefaults = {
  com: 'https://rdap.verisign.com/com/v1/',
  net: 'https://rdap.verisign.com/net/v1/',
  org: 'https://rdap.publicinterestregistry.org/rdap/',
  uk: 'https://rdap.nominet.uk/uk/',
  shop: 'https://rdap.gmoregistry.net/rdap/',
  store: 'https://rdap.radix.host/rdap/',
};
const followedShops = new Map(retailers.map(shop => [parse(shop.url).domain, shop.name]));
const watchedNames = ['needoh', 'schylling', 'bigjigstoys', 'boostoys', 'thekidcollective', 'jukupop', 'menkind', 'thetoyshop', 'smythstoys'];
const ukClaimPattern = /\b(?:(?:a |an )?(?:family[- ]run |family[- ]owned )?uk[- ]based (?:shop|store|business|company|brand|retailer)|(?:we are |we’re |we're |is )?based in (?:the )?(?:united kingdom|uk|england|scotland|wales|northern ireland)|registered in (?:england and wales|the united kingdom))\b/i;
const cnCity = /\b(?:shenzhen|guangzhou|shanghai|yiwu|beijing|dongguan|foshan|hangzhou|qingdao|shantou|ningbo|guangdong|zhejiang|fujian|chengdu|shandong|suzhou|tianjin|jiangsu|hebei|xiamen|henan|hunan)\b|中国|中國|深圳|广州|廣州|上海|义乌|義烏|北京|广东|廣東|浙江|福建|东莞|東莞/i;
const ukPostcode = /\b(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\b/i;
const street = /\b(?:address|room|suite|floor|unit|building|street|road|lane|avenue|drive|district|industrial estate|business park|postcode|postal code)\b|\d{1,4}\s*号|路|区|區/i;
const addressLabel = /\b(?:(?:registered|return(?:s)?|business|mailing|office|shop|warehouse|postal) address|address\s*:|ship(?:ping)? returns? to|registered office|visit us|find us)\b|地址/i;
let bootstrapCache;

export function parseWebsite(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 500 || /[\\\s]/u.test(text)) return null;
  const hasScheme = /^https?:\/\//i.test(text);
  if (!hasScheme && /^[a-z][a-z\d+.-]*:/i.test(text)) return null;
  try {
    const url = new URL(hasScheme ? text : `https://${text}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const registration = parse(host);
    const tenant = parse(host, { allowPrivateDomains: true });
    if (registration.isIp || !registration.isIcann || !registration.domain || !tenant.domain) return null;
    url.hostname = host;
    url.hash = '';
    url.search = '';
    return { url, host, domain: registration.domain, tenant: tenant.domain, suffix: registration.publicSuffix.split('.').at(-1) };
  } catch { return null; }
}

export async function assessWebsite(website, { sellerAddress = '', listingTitle = '', claimsUk = false } = {}) {
  const [registration, shop] = await Promise.all([
    lookupRegistration(website),
    inspectPublicPages(website),
  ]);
  const issues = [];
  const knownShop = followedShops.get(website.tenant);
  const original = website.tenant === 'schylling.com';
  const add = (title, detail, weight = 0, more = {}) => issues.push({ title, detail, weight, ...more });

  if (registration) {
    const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(registration.createdAt);
    const age = registration.days === 0 ? 'less than a day old' : `${registration.days.toLocaleString('en-GB')} ${registration.days === 1 ? 'day' : 'days'} old`;
    const subject = website.domain === website.tenant ? 'Registered' : `${website.domain} registered`;
    const isNew = registration.days < NEW_DOMAIN_DAYS;
    add(isNew ? 'Recently registered domain' : 'Domain registration', `${subject} ${date} · ${age}.`, isNew ? 2 : 0, {
      source: { label: 'Registry record', url: registration.recordUrl },
    });
  } else {
    add('Domain age unavailable', 'The registry did not return a creation date for this domain.');
  }

  if (original) {
    add('Official NeeDoh brand domain', 'Schylling identifies schylling.com as the official NeeDoh website.');
  } else if (knownShop) {
    add('Tracked retailer domain', `This is a shop domain we track for ${knownShop}.`);
  }

  const domainWarning = lookalike(website, Boolean(original || knownShop));
  if (domainWarning) add(domainWarning.title, domainWarning.detail, domainWarning.weight);
  const title = compact(listingTitle, 180);
  const titleTypos = [...new Set([title, ...shop.titles].map(findBrandTypo).filter(Boolean))];
  if (titleTypos.length) {
    const words = titleTypos.map(word => `“${word}”`).join(', ');
    add('Possible brand misspelling', `Found ${words}. The brand is spelled NeeDoh.`, 1);
  } else if (!domainWarning) {
    add('Spelling and lookalikes', title || shop.titles.length ?
      'No close brand misspelling was detected in the domain or the titles we could read.' :
      'No close brand misspelling was detected in the domain. Listing text was unavailable.');
  }

  const address = compact(sellerAddress, 600);
  const addressRecords = [...shop.addresses];
  if (address) addressRecords.unshift({ country: addressCountry(address), text: address.slice(0, 175), source: 'Seller details you entered' });
  const byCountry = [...new Map(addressRecords.reverse().map(record => [record.country ?? record.source, record])).values()];
  const ukClaim = claimsUk || shop.claimsUk;
  const conflicting = byCountry.filter(record => ['China', 'Hong Kong'].includes(record.country));
  if (ukClaim && conflicting.length) {
    const countries = conflicting.map(record => record.country).join(' and ');
    add('Seller location needs checking', `The shop claims to be UK-based and lists an address in ${countries}. Check which company sells the product and handles returns.`, 2);
  }
  for (const record of byCountry.slice(0, 3)) {
    add(record.country ? `Seller address · ${record.country}` : 'Seller address supplied', `${record.text} · ${record.source}.`);
  }
  if (!byCountry.length) {
    add('Seller address unavailable', shop.read ? 'A business or returns address could not be confirmed from the public pages read.' :
      'The public shop pages could not be read. You can paste the business or returns address above.');
  }

  if (shop.redirected) add('Redirects to another domain', `The public page redirected to ${shop.redirected}. Check the seller name at the destination.`, 1);
  if (shop.usesHttp) add('Unencrypted page', 'The public page loaded over HTTP. Payment and personal details should use HTTPS.', 1);

  const score = issues.reduce((total, item) => total + item.weight, 0);
  const enoughEvidence = registration && (byCountry.some(record => record.country) || original || knownShop && shop.read);
  return {
    host: website.host,
    state: score >= 4 ? 'high' : score ? 'caution' : enoughEvidence ? 'clear' : 'incomplete',
    checkedAt: new Date().toISOString(),
    findings: issues.sort((a, b) => b.weight - a.weight).map(({ weight, ...item }) => ({ ...item, warning: weight > 0 })),
  };
}

async function lookupRegistration({ domain, suffix }) {
  try {
    const base = rdapDefaults[suffix] ?? (await registryDirectory()).get(suffix);
    if (!base) return null;
    const recordUrl = new URL(`domain/${encodeURIComponent(domain)}`, base).href;
    const data = await readJson(recordUrl, { timeout: 5000, limit: 150_000, headers: { Accept: 'application/rdap+json, application/json' } });
    const reportedName = String(data.ldhName ?? data.unicodeName ?? '').toLowerCase().replace(/\.$/, '');
    if (reportedName && reportedName !== domain && parseWebsite(reportedName)?.domain !== domain) return null;
    const event = data.events?.find(item => item.eventAction?.toLowerCase() === 'registration');
    const createdAt = Date.parse(event?.eventDate ?? '');
    if (!Number.isFinite(createdAt) || createdAt > Date.now()) return null;
    return { createdAt, days: Math.floor((Date.now() - createdAt) / DAY_MS), recordUrl };
  } catch { return null; }
}

async function registryDirectory() {
  if (bootstrapCache?.until > Date.now()) return bootstrapCache.directory;
  const raw = await readJson(rdapBootstrap, { limit: 200_000, timeout: 4000 });
  const directory = new Map();
  for (const [suffixes, urls] of raw.services) {
    const base = urls.find(value => value.startsWith('https://'));
    if (!base) continue;
    suffixes.forEach(suffix => directory.set(suffix, base.endsWith('/') ? base : base + '/'));
  }
  bootstrapCache = { until: Date.now() + DAY_MS, directory };
  return directory;
}

function lookalike(website, knownShop) {
  if (knownShop) return null;
  const slug = parse(website.tenant, { allowPrivateDomains: true }).domainWithoutSuffix ?? '';
  const key = slug.replaceAll('-', '');
  const stem = key.replace(/(?:official|clearance|store|shop|outlet|online|uk)$/i, '');
  const subdomains = website.host.slice(0, Math.max(0, website.host.length - website.tenant.length)).split('.').filter(Boolean);
  const tokens = [key, stem, ...slug.split('-'), ...subdomains];
  for (const brand of watchedNames) {
    const suspicious = tokens.find(token => token === brand || (
      token.length >= 5 && nearSpelling(token, brand)
    ));
    if (suspicious && suspicious !== 'needoh') return {
      title: 'Lookalike domain name',
      detail: `“${suspicious}” resembles “${brand}”, but the site uses a different domain.`,
      weight: 2,
    };
  }
  if (key.includes('needoh') || subdomains.includes('needoh')) {
    const brandClaim = /(?:official|clearance|outlet|warehouse|factory|distribution)/i.test(key);
    return {
      title: brandClaim ? 'Possible brand impersonation' : 'Domain uses the NeeDoh name',
      detail: 'Check the shop’s identity against Schylling’s official site at schylling.com.',
      weight: brandClaim ? 2 : 1,
    };
  }
  if (slug.startsWith('xn--')) return {
    title: 'Internationalised domain name',
    detail: 'The domain uses an encoded spelling. Compare the exact address with the shop you intended to visit.',
    weight: 0,
  };
  return null;
}

function nearSpelling(value, target) {
  if (Math.abs(value.length - target.length) > 1) return false;
  if (value.length === target.length) {
    const differences = [...value].map((char, i) => char === target[i] ? -1 : i).filter(i => i >= 0);
    if (differences.length <= 1) return true;
    const [a, b] = differences;
    return differences.length === 2 && b === a + 1 && value[a] === target[b] && value[b] === target[a];
  }
  const [longer, shorter] = value.length > target.length ? [value, target] : [target, value];
  const position = [...shorter].findIndex((char, i) => char !== longer[i]);
  return position < 0 || longer.slice(position + 1) === shorter.slice(position);
}

export function findBrandTypo(text) {
  const words = String(text).match(/\b[a-z0-9]{5,8}\b/gi) ?? [];
  return words.find(word => {
    const lower = word.toLowerCase();
    return lower !== 'needoh' && /(?:d[o0][h]?|nee[dtr])/i.test(lower) && nearSpelling(lower, 'needoh');
  }) ?? null;
}

function addressCountry(text) {
  if (/\bhong\s*kong\b|香港/i.test(text)) return 'Hong Kong';
  if (/\b(?:china|p\.?\s?r\.?\s?c\.?)\b|中华人民共和国|中華人民共和國/i.test(text) || cnCity.test(text) ||
      /\b\d{6}\s*,?\s*CN\b/i.test(text)) return 'China';
  if (/\b(?:united kingdom|uk|england|scotland|wales|northern ireland)\b/i.test(text) || ukPostcode.test(text)) return 'United Kingdom';
  if (/\b(?:united states(?: of america)?|usa)\b|,\s*(?:MA|CA|NY|TX|FL|IL|NJ|WA|PA|OH)\s+\d{5}\b/i.test(text)) return 'United States';
  if (/\b(?:ireland|eire)\b/i.test(text)) return 'Ireland';
  return null;
}

function plainLine(line) {
  return compact(line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^[\s*#>-]+/, ''), 300);
}

export function extractAddresses(pageText, source) {
  const lines = pageText.split(/\r?\n/).map(plainLine).filter(Boolean).slice(0, 1800);
  const records = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/manufactur(?:ed|ing) in|made in china|ships? from china|cookie|jurisdiction/i.test(line)) continue;
    const country = addressCountry(line);
    if (!country) continue;
    const nearby = lines.slice(Math.max(0, i - 3), i + 1);
    const locationLine = /^(?:china|united kingdom|hong kong|u\.?k\.?|united states)$/i.test(line) || ukPostcode.test(line) ||
      cnCity.test(line) || /\d{5,6}\b/.test(line) || street.test(line);
    if (!locationLine || !nearby.some(part => addressLabel.test(part) || street.test(part)) || records.has(country)) continue;
    const start = nearby.findIndex(part => addressLabel.test(part) || street.test(part));
    const text = nearby.slice(Math.max(0, start)).join(', ').slice(0, 185);
    records.set(country, { country, text, source });
  }
  return [...records.values()];
}

async function inspectPublicPages(website) {
  const root = new URL('/', website.url);
  const page = await readPublicPage(root);
  if (!page) return { read: false, titles: [], addresses: [], claimsUk: false };
  const finish = parseWebsite(page.finalUrl ?? root.href);
  if (finish?.tenant && finish.tenant !== website.tenant) {
    return { read: false, titles: [], addresses: [], claimsUk: false, redirected: finish.host, usesHttp: finish.url.protocol === 'http:' };
  }

  const addresses = extractAddresses(page.content, 'Shop homepage');
  const pages = suggestedPages(page.content, root, website.tenant);
  const specific = website.url.pathname !== '/' && (
    /^\/(?:products?|shop)\//i.test(website.url.pathname) ||
    /\/p\/[^/]+\/?$/i.test(website.url.pathname) ||
    /^\/[^/]*needoh[^/]*\/?$/i.test(website.url.pathname)
  );
  if (specific) pages.unshift({ url: website.url, label: 'Product listing' });
  const loaded = await Promise.all(pages.slice(0, 3).map(async candidate => {
    const result = await readPublicPage(candidate.url);
    const actual = result && parseWebsite(result.finalUrl ?? candidate.url.href);
    if (!result || actual?.tenant !== website.tenant) return null;
    return { ...result, label: candidate.label };
  }));
  const inspected = loaded.filter(Boolean);
  return {
    read: true,
    titles: [page, ...inspected].map(item => item.title).filter(Boolean),
    addresses: [...addresses, ...inspected.flatMap(item => extractAddresses(item.content, item.label))],
    claimsUk: [page, ...inspected].some(item => ukClaimPattern.test(item.content)),
    usesHttp: finish?.url.protocol === 'http:',
  };
}

function suggestedPages(markdown, url, tenant) {
  const choices = new Map();
  for (const [, name, target] of markdown.matchAll(/(?<!!)\[([^\]\n]{2,80})\]\(([^\s)]+)\)/g)) {
    const label = /contact|customer service|get in touch/i.test(name) ? 'Contact page' :
      /return|refund/i.test(name) ? 'Returns page' : /about us|legal notice|impressum/i.test(name) ? 'Company information' : null;
    if (!label || choices.has(label)) continue;
    try {
      const candidate = parseWebsite(new URL(target, url).href);
      if (!candidate || candidate.tenant !== tenant || candidate.url.pathname === '/') continue;
      choices.set(label, { url: candidate.url, label });
    } catch { /* Ignore malformed links. */ }
  }
  if (!choices.has('Contact page')) choices.set('Contact page', { url: new URL('/pages/contact', url), label: 'Contact page' });
  if (!choices.has('Returns page')) choices.set('Returns page', { url: new URL('/policies/refund-policy', url), label: 'Returns page' });
  return ['Contact page', 'Returns page', 'Company information'].map(label => choices.get(label)).filter(Boolean).slice(0, 2);
}

async function readPublicPage(url) {
  // Keep user-provided hosts out of Worker fetch targets. The reader serves public pages as text.
  try {
    const result = await readJson(`https://r.jina.ai/${url.href}`, {
      redirect: 'error', limit: 260_000, timeout: 6800, headers: { 'X-Timeout': '5' },
    });
    const page = result?.data;
    if (result.code !== 200 || typeof page?.content !== 'string' || !page.content.trim() ||
        (page.httpStatus && page.httpStatus !== 200)) return null;
    return { title: compact(page.title, 180), content: page.content, finalUrl: page.finalUrl ?? page.url };
  } catch { return null; }
}
