export async function readText(url, { limit = 512_000, timeout = 6500, headers = {}, redirect = 'follow', allowRedirect } = {}) {
  const options = {
    headers: { Accept: '*/*', ...headers },
    redirect: allowRedirect ? 'manual' : redirect,
    signal: AbortSignal.timeout(timeout),
  };
  let target = url;
  for (let redirected = 0; ; redirected++) {
    const response = await fetch(target, options);
    if (response.ok) return { url: response.url || String(target), text: await limitedText(response, limit) };
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (allowRedirect && response.status >= 300 && response.status < 400 && location && redirected < 2) {
      const next = new URL(location, target);
      if (allowRedirect(next)) {
        target = next.href;
        continue;
      }
    }
    const error = new Error(`Upstream status ${response.status}`);
    error.status = response.status;
    throw error;
  }
}

export async function limitedText(request, limit) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('Response is too large');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readJson(url, options = {}) {
  const { text } = await readText(url, { ...options, headers: { Accept: 'application/json', ...options.headers } });
  return JSON.parse(text);
}

const namedEntities = { amp: '&', apos: "'", quot: '"', nbsp: ' ', lt: '<', gt: '>', ndash: '–', mdash: '—', pound: '£', rsquo: '’', lsquo: '‘', trade: '™' };

export function decodeHtml(value) {
  return String(value ?? '').replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (all, entity) => {
    if (entity[0] !== '#') return namedEntities[entity.toLowerCase()] ?? all;
    const hex = entity[1].toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

export function structuredData(html) {
  const blocks = html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  return Array.from(blocks, ([, block]) => {
    try { return JSON.parse(block); } catch { return []; }
  }).flatMap(value => [value].flat().flatMap(node => [node, ...[node?.['@graph'] ?? []].flat()]));
}

export function compact(value, max = 200) {
  return decodeHtml(value).replace(/[\s\u200B-\u200F\u202A-\u202E]+/gu, ' ').trim().slice(0, max);
}
