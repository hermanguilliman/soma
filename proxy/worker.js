const UPSTREAMS = [
  'https://de1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
];
const ALLOWED_PREFIX = '/json/';
const ICY_PREFIX = '/icy';
const SNAPSHOT_KEYS = {
  '/snapshot/rb-top.json': 'rb-top-v1',
  '/snapshot/rb-facets.json': 'rb-facets-v1',
};
const SNAPSHOT_TTL = 900; // seconds
const CACHE_TTL = 300; // seconds (upstream cf cache)
const UPSTREAM_TIMEOUT = 4500; // ms
const HEDGE_DELAY = 900; // ms before starting the next mirror
const ICY_TIMEOUT = 6000; // ms
const ICY_MAX_BYTES = 512 * 1024;
const CONTACT = 'https://radio.guilliman.ru';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://radio.guilliman.ru',
  'https://hermanguilliman.github.io',
  'http://localhost:8080',
  'http://localhost:8087',
  'http://localhost:8787',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:8087',
  'http://127.0.0.1:8787',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isSnapshot = Object.hasOwn(SNAPSHOT_KEYS, url.pathname);

    // Всё, что не API и не снимок, отдаём статике (если подключён ASSETS binding)
    if (
      url.pathname !== ICY_PREFIX &&
      !url.pathname.startsWith(ALLOWED_PREFIX) &&
      !isSnapshot
    ) {
      if (env?.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return json({ error: 'not found' }, 404, '*');
    }

    const allowed = allowedOrigins(env);
    const caller = requestOrigin(request, url);

    // Проверяем, что запрос со своего сайта, а не списочный перебор origin
    if (!caller || (!allowed.includes(caller) && caller !== url.origin)) {
      return json({ error: 'forbidden origin' }, 403, allowed[0] ?? '*');
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(caller) });
    }
    if (request.method !== 'GET') {
      return json({ error: 'method not allowed' }, 405, caller);
    }

    if (url.pathname === ICY_PREFIX) {
      return handleIcy(url, caller);
    }

    if (isSnapshot) {
      return handleSnapshot(url, env, ctx, caller);
    }

    const cacheable =
      !url.pathname.startsWith('/json/url/') && typeof caches !== 'undefined';
    const cache = cacheable ? caches.default : null;
    const cacheKey = cacheable ? originCacheKey(url, caller) : null;
    const ttl = liveCacheTtl(url.pathname);

    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }

    let result;
    try {
      result = await fetchUpstream(url.pathname + url.search);
    } catch {
      return json({ error: 'upstream unavailable' }, 504, caller);
    }

    const headers = new Headers(corsHeaders(caller));
    headers.set(
      'Content-Type',
      result.contentType || 'application/json; charset=utf-8',
    );
    headers.set(
      'Cache-Control',
      `public, max-age=${ttl}, stale-while-revalidate=86400`,
    );
    headers.set('X-Proxy', 'radio-browser');

    const response = new Response(result.body, {
      status: result.status,
      headers,
    });

    if (cache && result.status === 200) {
      ctx?.waitUntil?.(cache.put(cacheKey, response.clone()).catch(() => {}));
    }

    return response;
  },
};

/* ------------------------------------------------ snapshot --- */

async function handleSnapshot(url, env, ctx, caller) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = originCacheKey(url, caller);

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const kv = env?.RB_KV;
  if (!kv) {
    return json(
      { error: 'snapshot not found' },
      404,
      caller,
      { 'Cache-Control': 'no-store' },
    );
  }

  let value;
  try {
    value = await kv.get(SNAPSHOT_KEYS[url.pathname]);
  } catch {
    value = null;
  }
  if (!value) {
    return json(
      { error: 'snapshot not found' },
      404,
      caller,
      { 'Cache-Control': 'no-store' },
    );
  }

  const headers = new Headers(corsHeaders(caller));
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set(
    'Cache-Control',
    `public, max-age=${SNAPSHOT_TTL}, stale-while-revalidate=86400`,
  );
  headers.set('X-Proxy', 'snapshot-kv');

  const response = new Response(value, { status: 200, headers });

  if (cache) {
    ctx?.waitUntil?.(cache.put(cacheKey, response.clone()).catch(() => {}));
  }

  return response;
}

/* ------------------------------------------------- upstream --- */

function liveCacheTtl(pathname) {
  if (pathname.startsWith('/json/stations')) return 1800;
  if (
    pathname.startsWith('/json/tags') ||
    pathname.startsWith('/json/countries')
  ) {
    return 3600;
  }
  return 1800;
}

// Отдельный ключ кэша на каждый origin: ответ содержит CORS-заголовок с этим origin.
function originCacheKey(url, caller) {
  const key = new URL(url.toString());
  key.searchParams.set('__origin', caller);
  return new Request(key.toString(), { method: 'GET' });
}

// Hedged requests: первое зеркало стартует сразу, следующее — если за HEDGE_DELAY
// успеха нет (и мгновенно при ошибке). Первый успешный ответ отменяет остальные.
async function fetchUpstream(pathAndQuery) {
  const controllers = [];
  let finished = false;
  let index = 0;
  let failures = 0;
  let hedgeTimer = 0;

  return new Promise((resolve, reject) => {
    const cancelOthers = () => {
      clearTimeout(hedgeTimer);
      for (const controller of controllers) controller.abort();
    };

    const scheduleNext = (delay) => {
      if (finished || index >= UPSTREAMS.length) return;
      clearTimeout(hedgeTimer);
      hedgeTimer = setTimeout(launch, delay);
    };

    const fail = (error) => {
      if (finished) return;
      failures += 1;
      if (failures >= UPSTREAMS.length) {
        finished = true;
        cancelOthers();
        reject(error);
        return;
      }
      scheduleNext(0);
    };

    const launch = () => {
      if (finished || index >= UPSTREAMS.length) return;
      const base = UPSTREAMS[index];
      index += 1;

      const controller = new AbortController();
      controllers.push(controller);
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT);

      fetch(new URL(pathAndQuery, base), {
        headers: {
          Accept: 'application/json',
          'User-Agent': `soma-guilliman-proxy/1.2 (+${CONTACT})`,
        },
        signal: controller.signal,
        cf: { cacheTtl: CACHE_TTL, cacheEverything: true },
      })
        .then(async (response) => {
          // На 5xx или 429 пробуем следующие зеркала, чтобы не отдавать ошибку
          if (response.status >= 500 || response.status === 429) {
            throw new Error(`HTTP ${response.status}`);
          }
          const body = await response.arrayBuffer();
          clearTimeout(timer);
          if (finished) return;
          finished = true;
          cancelOthers();
          resolve({
            body,
            status: response.status,
            contentType: response.headers.get('Content-Type'),
          });
        })
        .catch((error) => {
          clearTimeout(timer);
          fail(error);
        });

      scheduleNext(HEDGE_DELAY);
    };

    launch();
  });
}

function allowedOrigins(env) {
  const raw = String(env?.ALLOWED_ORIGINS ?? '').trim();
  if (raw) return raw.split(',').map((item) => item.trim()).filter(Boolean);
  return DEFAULT_ALLOWED_ORIGINS;
}

function requestOrigin(request, reqUrl) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== 'null') return origin;

  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch { /* ignore */ }
  }

  // Для same-origin GET-запросов (браузер не шлёт Origin) считаем проверку пройденной
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite === 'same-origin' || fetchSite === 'none') {
    return reqUrl.origin;
  }

  return '';
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

/* ------------------------------------------------------- icy --- */

async function handleIcy(url, caller) {
  const raw = url.searchParams.get('url') || '';
  let target;
  try {
    target = new URL(raw);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('scheme');
  } catch {
    return json({ ok: false, title: '', error: 'bad url' }, 400, caller);
  }

  let info;
  try {
    info = await readIcy(target);
  } catch {
    info = { ok: false, title: '' };
  }

  const headers = new Headers(corsHeaders(caller));
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=15');
  headers.set('X-Proxy', 'icy');
  return new Response(JSON.stringify(info), { status: 200, headers });
}

async function readIcy(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ICY_TIMEOUT);
  try {
    const response = await fetch(target.href, {
      headers: {
        'Icy-MetaData': '1',
        Accept: '*/*',
        'User-Agent': `soma-guilliman-proxy/1.2 (+${CONTACT})`,
      },
      signal: controller.signal,
      redirect: 'follow',
    });

    const name = (response.headers.get('icy-name') || '').trim();
    const br = (response.headers.get('icy-br') || '').trim();

    const headerTitle = (response.headers.get('icy-title') || '').trim();
    if (headerTitle) return { ok: true, title: headerTitle, name, br };

    const metaint = Number.parseInt(response.headers.get('icy-metaint') || '0', 10);
    if (!response.body || !Number.isFinite(metaint) || metaint <= 0) {
      return { ok: false, title: '', name, br };
    }

    const title = await readStreamTitle(response.body, metaint);
    return { ok: Boolean(title), title, name, br };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function readStreamTitle(stream, metaint) {
  const reader = stream.getReader();
  const cap = Math.min(ICY_MAX_BYTES, Math.max(64 * 1024, metaint * 6));
  let skip = metaint;
  let block = null;
  let pos = 0;
  let seen = 0;

  try {
    while (seen < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.length;

      let i = 0;
      while (i < value.length) {
        if (skip > 0) {
          const step = Math.min(skip, value.length - i);
          i += step;
          skip -= step;
        } else if (block === null) {
          const len = value[i] * 16;
          i += 1;
          if (len === 0) skip = metaint;
          else { block = new Uint8Array(len); pos = 0; }
        } else {
          const step = Math.min(block.length - pos, value.length - i);
          block.set(value.subarray(i, i + step), pos);
          i += step;
          pos += step;
          if (pos >= block.length) {
            const title = extractStreamTitle(decodeIcy(block));
            if (title) return title;
            block = null;
            skip = metaint;
          }
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream already gone */ }
  }
  return '';
}

function decodeIcy(bytes) {
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('windows-1251').decode(bytes); } catch { return utf8; }
}

function extractStreamTitle(text) {
  const match = /StreamTitle\s*=\s*'([\s\S]*?)'\s*;/i.exec(text)
    || /StreamTitle\s*=\s*"([\s\S]*?)"\s*;/i.exec(text)
    || /StreamTitle\s*=\s*'([\s\S]*?)'/i.exec(text);
  return match ? match[1].replace(/\0+$/, '').trim() : '';
}
