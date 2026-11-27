import { assessWebsite, parseWebsite } from '../src/site-check.js';

const $ = id => document.getElementById(id);
const PAGE_SIZE = 7;
const REFRESH_MS = 5 * 60_000;
const WATCH_INTERVAL_MS = 20_000;
const WATCH_DURATION_MS = 5 * 60_000;
const MAX_CHECK_AGE_MS = 15 * 60_000;
const MAX_REPORT_AGE_MS = 30 * 60_000;
const statusLabels = { in: 'In stock', out: 'Sold out', unknown: 'Check retailer' };
const stockRank = { in: 0, out: 1, unknown: 2 };
const sourceLabels = {
  checked: 'Online stock checked',
  partial: 'Some listings checked',
  empty: 'No stock data returned',
  unavailable: 'Direct check unavailable',
  pending: 'Waiting for check',
};
const currency = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const ukTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const ukDay = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' });
const stockSection = $('stock');
const shopInput = $('site-url');
const refreshButton = $('refresh-stock');
const refreshStatus = $('refresh-status');
const scanWorkflow = $('scan-workflow');
const checkButton = $('check-button');
const nav = [...document.querySelectorAll('.site-nav a')];
const suggestions = [...document.querySelectorAll('[data-query]')];
const stockFilters = [...document.querySelectorAll('[data-stock]')];
const params = new URL(location.href).searchParams;

let catalog = { listings: [], sources: [], reports: [], checkedAt: null, lastAttemptAt: null };
let query = (params.get('q') ?? '').trim().slice(0, 100);
let stockFilter = 'all';
let retailerFilter = '';
let visible = PAGE_SIZE;
let initial = true;
let refreshing = false;
let refreshFailed = false;
let lastRequestStarted = 0;
let refreshTimer;
let scanWatch;
let listingMarkup;

const icon = (name, className = '') =>
  `<svg class="icon ${className}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function safeHttps(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : '';
  } catch { return ''; }
}

function normalize(text) {
  return String(text ?? '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/\bnee[\s-]+doh\b/g, 'needoh').replace(/[^a-z0-9]+/g, '');
}

function productsToShow() {
  const term = normalize(query);
  const tokens = query.split(/\s+/).map(normalize).filter(Boolean);
  return catalog.listings.map(productAvailability).filter(product => {
    if (stockFilter === 'in' && product.status !== 'in') return false;
    if (retailerFilter && product.retailerId !== retailerFilter) return false;
    if (!term) return true;
    const label = normalize(product.search + ' ' + product.title);
    return label.includes(term) || (tokens.length > 1 && tokens.every(token => label.includes(token)));
  }).sort((a, b) => stockRank[a.status] - stockRank[b.status]);
}

function productAvailability(product) {
  if (product.status === 'unknown') return product;
  const seen = Date.parse(product.evidence?.observedAt ?? catalog.checkedAt);
  const maxAge = product.evidence?.type === 'stock' ? MAX_REPORT_AGE_MS : MAX_CHECK_AGE_MS;
  if (Number.isFinite(seen) && Date.now() - seen <= maxAge) return product;
  return {
    ...product,
    status: 'unknown',
    price: null,
    evidence: product.evidence ? { ...product.evidence, type: 'past-stock' } : undefined,
  };
}

function renderStock() {
  const matches = productsToShow();
  const shops = new Map(catalog.sources.map(source => [source.id, source]));
  const countIn = matches.filter(item => item.status === 'in').length;
  const summary = $('stock-summary');
  if (initial) {
    summary.textContent = 'Loading stock results…';
  } else {
    const shopCount = new Set(matches.map(item => item.retailerId)).size;
    const state = stockFilter === 'in' || countIn === 0 ? '' : ` · ${countIn} available`;
    const across = shopCount > 0 ? ` across ${shopCount} ${shopCount === 1 ? 'shop' : 'shops'}` : '';
    summary.textContent = `${matches.length} ${matches.length === 1 ? 'listing' : 'listings'}${across}${state}`;
  }

  $('active-search').hidden = !query;
  $('active-search-text').textContent = `Results for “${query}”`;
  for (const suggestion of suggestions) suggestion.setAttribute('aria-pressed', String(query === suggestion.dataset.query));
  for (const filter of stockFilters) filter.setAttribute('aria-pressed', String(stockFilter === filter.dataset.stock));

  const markup = matches.slice(0, visible).map(product => listingRow(product, shops.get(product.retailerId))).join('');
  if (markup !== listingMarkup) {
    listingMarkup = markup;
    $('listings').innerHTML = markup;
    for (const image of $('listings').querySelectorAll('img')) {
      image.addEventListener('error', () => {
        const thumb = image.parentElement;
        thumb.classList.remove('has-image');
        thumb.innerHTML = icon('brand');
      }, { once: true });
    }
  }

  const message = $('listing-message');
  const pager = $('stock-pager');
  message.hidden = matches.length > 0;
  document.querySelector('.listing-table').hidden = !matches.length;
  pager.hidden = matches.length <= PAGE_SIZE;
  if (!matches.length) {
    const detail = initial ? 'Stock results will appear here.' : stockFilter === 'in' ?
      'Try all listings to see other results and shop links.' :
      'Try a different product name or clear your filters.';
    const title = initial ? 'Loading the catalogue' : stockFilter === 'in' ? 'No available listings match' : 'No matching listings';
    message.innerHTML = icon(initial ? 'refresh' : 'search', initial ? 'loading-icon' : '') + `<strong>${title}</strong><span>${detail}</span>` +
      (!initial && (query || stockFilter !== 'all' || retailerFilter) ? '<button type="button" class="button button-outline" data-reset>Clear filters</button>' : '');
  }
  $('shown-count').textContent = `Showing ${Math.min(visible, matches.length)} of ${matches.length}`;
  $('more-stock').hidden = visible >= matches.length;

  const note = $('stock-note');
  const refreshMessage = 'This page looks for a new published scan every 5 minutes.';
  const snapshotTime = publishedTime(catalog);
  const age = Date.now() - snapshotTime;
  if (refreshFailed) {
    note.textContent = `The latest results could not be loaded. ${refreshMessage}`;
  } else if (Number.isFinite(snapshotTime) && age > MAX_CHECK_AGE_MS) {
    note.textContent = `Latest scan from ${formatTime(snapshotTime)} UK time. Check the shop for current availability. ${refreshMessage}`;
  } else if (catalog.pageScan && Number.isFinite(snapshotTime)) {
    const scan = catalog.pageScan;
    const limited = scan.limitedShops ? ` ${scan.limitedShops} ${scan.limitedShops === 1 ? 'shop limited' : 'shops limited'} access.` : '';
    note.textContent = `Scan from ${formatTime(snapshotTime)} UK time. ${scan.readable} of ${scan.total} product pages read.${limited} ${refreshMessage}`;
  } else if (!initial) {
    note.textContent = `Stock readings appear after the first scheduled scan. ${refreshMessage}`;
  }
}

function listingRow(product, shop) {
  const url = safeHttps(product.url);
  const image = safeHttps(product.image);
  const label = product.evidence?.type === 'stock' ? 'Reported in stock' : statusLabels[product.status] ?? statusLabels.unknown;
  const status = statusLabels[product.status] ? product.status : 'unknown';
  const price = product.price === null ? '—' :
    `${product.priceVaries ? '<span class="price-from">From</span>' : ''}${currency.format(product.price)}`;
  const title = escapeHtml(product.title);
  const shopName = escapeHtml(shop?.name);
  return `<div class="listing-row listing-grid" role="row">
    <div class="product-cell" role="cell">
      <span class="product-thumb${image ? ' has-image' : ''}" aria-hidden="true">${image
        ? `<img src="${escapeHtml(image)}" alt="" width="45" height="45" loading="lazy" referrerpolicy="no-referrer">`
        : icon('brand')}</span>
      <span class="product-name" title="${title}">${title}</span>
    </div>
    <div class="retailer-cell" role="cell">${shopName}</div>
    <div class="price-cell" role="cell">${price}</div>
    <div class="availability-cell" role="cell"><span class="stock-pill ${status}"><span class="availability-dot"></span>${label}</span>${stockEvidence(product.evidence)}</div>
    <div class="shop-cell" role="cell">${url ? `<a class="button button-outline shop-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" aria-label="View ${title} at ${shopName}">View shop</a>` : ''}</div>
  </div>`;
}

function stockEvidence(evidence) {
  const url = safeHttps(evidence?.url);
  if (!url) return '';
  const label = evidence.type === 'restock' ? 'Restock history' :
    evidence.type === 'past-stock' ? 'Earlier stock reading' : evidence.source;
  const time = evidence.observedAt ? ` · ${formatTime(evidence.observedAt)}` : '';
  return `<a class="stock-evidence" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label + time)}</a>`;
}

function populateRetailers() {
  const select = $('retailer-filter');
  const sources = [...catalog.sources].sort((a, b) => a.name.localeCompare(b.name, 'en-GB'));
  select.innerHTML = '<option value="">All retailers</option>' + sources.map(shop =>
    `<option value="${escapeHtml(shop.id)}">${escapeHtml(shop.name)}</option>`).join('');
  select.value = retailerFilter;
  $('retailer-sources').innerHTML = sources.map(shop => {
    const url = escapeHtml(safeHttps(shop.url));
    const name = escapeHtml(shop.name);
    const state = shop.failure === 'blocked' ? 'Retailer blocked direct check' :
      shop.failure === 'rate-limited' ? 'Retailer rate limit' : sourceLabels[shop.state] ?? '';
    const listings = `${shop.listingCount ?? 0} ${shop.listingCount === 1 ? 'listing' : 'listings'}`;
    const pages = shop.pageChecks?.readable ? `${shop.pageChecks.readable} product pages read` : null;
    const limited = shop.pageChecks?.limited ? 'Product page access limited' : null;
    const label = [listings, pages ?? state, limited, shop.reportedCount ? 'Stock report available' : ''].filter(Boolean).join(' · ');
    return `<li>${url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${name}</a>` : name}<span>${label}</span></li>`;
  }).join('');
  const reportSources = $('report-sources');
  const reports = (catalog.reports ?? []).filter(report => report.state === 'read' && safeHttps(report.url));
  reportSources.hidden = !reports.length;
  reportSources.innerHTML = reports.length ? 'Public reports from ' + reports.map(report =>
    `<a href="${escapeHtml(report.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(report.name)}</a>`).join(' and ') + '.' : '';
}

function showWorkflowLink() {
  const locationUrl = new URL(location.href);
  const owner = locationUrl.hostname.match(/^([a-z0-9][a-z0-9-]*)\.github\.io$/i)?.[1];
  const firstPath = locationUrl.pathname.split('/').find(Boolean);
  const repo = catalog.githubRepository ?? (owner && `${owner}/${firstPath && firstPath !== 'index.html' ? firstPath : owner + '.github.io'}`);
  scanWorkflow.hidden = typeof repo !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo);
  if (scanWorkflow.hidden) scanWorkflow.removeAttribute('href');
  else scanWorkflow.href = `https://github.com/${repo}/actions/workflows/pages.yml`;
}

function formatTime(date) {
  const checked = new Date(date);
  const sameDay = ukDay.format(checked) === ukDay.format();
  return sameDay ? ukTime.format(checked) : `${ukDay.format(checked)}, ${ukTime.format(checked)}`;
}

function publishedTime(snapshot) {
  return Date.parse(snapshot.generatedAt ?? snapshot.checkedAt);
}

function setRefreshStatus(message) {
  if (refreshStatus.textContent !== message) refreshStatus.textContent = message;
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  const due = scanWatch ? Math.min(scanWatch.until, Date.now() + WATCH_INTERVAL_MS) : lastRequestStarted + REFRESH_MS;
  refreshTimer = setTimeout(refreshStock, Math.max(0, due - Date.now()));
}

function watchForScan() {
  scanWatch = { previous: publishedTime(catalog), until: Date.now() + WATCH_DURATION_MS };
  setRefreshStatus('Select Run workflow on GitHub. This page is watching for the published results.');
  scheduleRefresh();
}

function reportRefresh(manual, previousTime) {
  const currentTime = publishedTime(catalog);
  const hasScan = Number.isFinite(currentTime);
  const description = hasScan ? `the stock scan from ${formatTime(currentTime)} UK time` : 'saved listings';
  if (scanWatch) {
    const arrived = hasScan && (!Number.isFinite(scanWatch.previous) || currentTime > scanWatch.previous);
    if (arrived || Date.now() >= scanWatch.until) {
      scanWatch = undefined;
      setRefreshStatus(arrived ? `Loaded ${description}.` : `Still showing ${description}. Check the workflow status on GitHub.`);
    } else {
      setRefreshStatus('Waiting for the new scan to reach GitHub Pages.');
    }
    return;
  }
  if (refreshFailed) {
    if (manual || !Number.isFinite(previousTime)) setRefreshStatus(`Could not reload results. Showing ${description}.`);
  } else if (hasScan && (!Number.isFinite(previousTime) || currentTime > previousTime)) {
    setRefreshStatus(`Loaded ${description}.`);
  } else if (manual) {
    setRefreshStatus(hasScan ? `Still showing ${description}.` : 'Showing saved listings. Run the workflow for a stock scan.');
  }
}

async function refreshStock(manual = false) {
  if (refreshing) return;
  refreshing = true;
  lastRequestStarted = Date.now();
  clearTimeout(refreshTimer);
  const previousTime = publishedTime(catalog);
  refreshButton.disabled = true;
  refreshButton.setAttribute('aria-busy', 'true');
  refreshButton.querySelector('span').textContent = 'Loading results';
  if (manual) setRefreshStatus('Reloading the latest published results…');
  try {
    const stockUrl = new URL('./catalog.json', location.href);
    stockUrl.searchParams.set('reload', manual || scanWatch ? lastRequestStarted : Math.floor(lastRequestStarted / REFRESH_MS));
    const response = await fetch(stockUrl, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error('Stock results unavailable');
    const snapshot = await response.json();
    if (!Array.isArray(snapshot.listings) || !Array.isArray(snapshot.sources)) throw new Error('Invalid stock results');
    if (!Number.isFinite(previousTime) || publishedTime(snapshot) > previousTime) {
      catalog = snapshot;
      populateRetailers();
      showWorkflowLink();
    }
    refreshFailed = false;
  } catch {
    refreshFailed = true;
  } finally {
    initial = false;
    refreshing = false;
    refreshButton.disabled = false;
    refreshButton.removeAttribute('aria-busy');
    refreshButton.querySelector('span').textContent = 'Reload results';
    renderStock();
    reportRefresh(manual, previousTime);
    scheduleRefresh();
  }
}

function setNav(active) {
  for (const item of nav) {
    if (item.hash === active) item.setAttribute('aria-current', 'location');
    else item.removeAttribute('aria-current');
  }
}

function applyQuery(value, jump) {
  query = value.trim().slice(0, 100);
  $('product-query').value = query;
  const url = new URL(location.href);
  if (query) url.searchParams.set('q', query);
  else url.searchParams.delete('q');
  history.replaceState(null, '', url);
  visible = PAGE_SIZE;
  renderStock();
  if (jump) {
    setNav('#stock');
    stockSection.scrollIntoView({ block: 'start' });
  }
}

function clearFilters() {
  stockFilter = 'all';
  retailerFilter = '';
  $('retailer-filter').value = '';
  applyQuery('', false);
}

const verdicts = {
  high: ['Several warning signs', 'alert'],
  caution: ['Review before buying', 'alert'],
  clear: ['No warning signs found', 'check'],
  incomplete: ['Limited information', 'info'],
};

function showCheck(data) {
  const [title, glyph] = verdicts[data.state] ?? verdicts.incomplete;
  const state = verdicts[data.state] ? data.state : 'incomplete';
  const findings = data.findings.map(item => {
    const url = safeHttps(item.source?.url);
    return `<li><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.detail)}</span>${url
      ? `<br><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.source.label)}</a>` : ''}</li>`;
  }).join('');
  $('check-result').innerHTML = `<div class="verdict ${state}">
    <div class="verdict-head">${icon(glyph)}<strong>${title}</strong></div>
    <div class="verdict-domain">${escapeHtml(data.host)}</div>
  </div><ul class="findings">${findings}</ul>
  <p class="check-footnote">These checks are based on the public information available at the time.</p>`;
}

function showCheckError(message, fieldError = false) {
  const error = $('site-error');
  error.textContent = message;
  error.hidden = false;
  $('check-result').hidden = true;
  $('check-explainer').hidden = false;
  if (fieldError) {
    shopInput.setAttribute('aria-invalid', 'true');
    shopInput.focus();
  }
}

async function checkSite(event) {
  event.preventDefault();
  if (checkButton.disabled) return;
  const website = parseWebsite(shopInput.value);
  if (!website) {
    showCheckError('Enter a public shop domain or product link, for example schylling.com.', true);
    return;
  }
  $('site-error').hidden = true;
  shopInput.removeAttribute('aria-invalid');
  checkButton.disabled = true;
  checkButton.querySelector('span').textContent = 'Checking website…';
  const result = $('check-result');
  result.innerHTML = `<div class="verdict incomplete"><div class="verdict-head">${icon('refresh', 'loading-icon')}Checking public records and shop pages…</div></div>`;
  result.hidden = false;
  $('check-explainer').hidden = true;
  try {
    const data = await assessWebsite(website, {
      sellerAddress: $('seller-address').value.trim(),
      listingTitle: $('seller-title').value.trim(),
      claimsUk: $('claims-uk').checked,
    });
    showCheck(data);
  } catch {
    showCheckError('The website check didn’t finish. Please try again.');
  } finally {
    checkButton.disabled = false;
    checkButton.querySelector('span').textContent = 'Check website';
  }
}

$('product-search').addEventListener('submit', event => {
  event.preventDefault();
  applyQuery($('product-query').value, true);
});
$('product-query').addEventListener('search', () => {
  if (!$('product-query').value && query) applyQuery('', false);
});
suggestions.forEach(button => button.addEventListener('click', () => applyQuery(button.dataset.query, true)));
stockFilters.forEach(button => button.addEventListener('click', () => {
  stockFilter = button.dataset.stock;
  visible = PAGE_SIZE;
  renderStock();
}));
$('retailer-filter').addEventListener('change', event => {
  retailerFilter = event.target.value;
  visible = PAGE_SIZE;
  renderStock();
});
$('clear-search').addEventListener('click', () => applyQuery('', false));
$('listing-message').addEventListener('click', event => {
  if (event.target.closest('[data-reset]')) clearFilters();
});
$('more-stock').addEventListener('click', () => {
  visible += PAGE_SIZE;
  renderStock();
});
refreshButton.addEventListener('click', () => refreshStock(true));
scanWorkflow.addEventListener('click', watchForScan);
$('site-check').addEventListener('submit', checkSite);
$('footer-coverage').addEventListener('click', () => { $('sources').open = true; });
nav.forEach(link => link.addEventListener('click', () => setNav(link.hash)));
window.addEventListener('hashchange', () => setNav(location.hash === '#checker' ? '#checker' : '#stock'));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (scanWatch || Date.now() - lastRequestStarted >= REFRESH_MS)) refreshStock();
});

$('product-query').value = query;
if (location.hash === '#checker') setNav('#checker');
showWorkflowLink();
refreshStock();
