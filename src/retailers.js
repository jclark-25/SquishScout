import sources from './retailer-sources.json' with { type: 'json' };

export const retailers = sources.map(shop => ({
  ...shop,
  productPath: new RegExp(shop.productPath || '^/(?:collections/[^/]+/)?products/[^/]+/?$', 'i'),
}));

export function coverageUrl(shop) {
  if (shop.collection) return `${shop.url}/collections/${shop.collection}`;
  return shop.url + shop.catalogue;
}

export function canonicalProduct(value, shop) {
  try {
    const url = new URL(value, shop.url);
    const canonical = new URL(shop.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        bareHost(url.hostname) !== bareHost(canonical.hostname) || !shop.productPath.test(url.pathname)) return null;
    let path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '');
    if (shop.collection) path = path.replace(/^\/collections\/[^/]+/, '');
    if (shop.catalogueType === 'woocommerce') path += '/';
    return canonical.origin + path;
  } catch { return null; }
}

export function bareHost(hostname) {
  return hostname.toLowerCase().replace(/^www\./, '');
}

export const preferredTitles = {
  bigjigs: {
    'needoh-nice-cube': 'NeeDoh Nice Cube',
    'dream-drop-needoh': 'NeeDoh Dream Drop',
    'needoh-nice-cube-swirl': 'NeeDoh Nice Cube Swirl',
    'needoh-niceberg': 'NeeDoh Niceberg',
    'needoh-sploot-splat': 'NeeDoh Sploot Splat',
    'needoh-fuzz-ball': 'NeeDoh Fuzz Ball',
    'needoh-gumdrop': 'NeeDoh Gumdrop',
  },
  boos: {
    'nice-cube-swirl-needoh-1-supplied': 'NeeDoh Nice Cube Swirl',
    'needoh-candy-swirl-nice-cube-a-swirl-of-squishy-fun': 'NeeDoh Candy Swirl Nice Cube',
  },
};
