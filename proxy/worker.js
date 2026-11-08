const UPSTREAMS = [
  'https://de1.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];
const ALLOWED_PREFIX = '/json/';
const ICY_PREFIX = '/icy';
const CACHE_TTL = 300; // seconds
const UPSTREAM_TIMEOUT = 6000; // ms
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
  async fetch(request, env) {
    const url = new URL(request.url);

    // Если запрос не к API прокси, отдаём статику (если подключён ASSETS binding)
    if (url.pathname !== ICY_PREFIX && !url.pathname.startsWith(ALLOWED_PREFIX)) {
      if (env?.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return json({ error: 'not found' }, 404, '*');
    }

    const allowed = allowedOrigins(env);
    const caller = requestOrigin(request, url);

    // Разрешаем запросы со своего же домена и из списка разрешённых origin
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

    let result;
    try {
      result = await fetchUpstream(url.pathname + url.search);
    } catch {
      return json({ error: 'upstream unavailable' }, 504, caller);
    }

    const headers = new Headers(corsHeaders(caller));
    headers.set('Content-Type', result.contentType || 'application/json; charset=utf-8');
    headers.set('Cache-Control', `public, max-age=${CACHE_TTL}, stale-while-revalidate=86400`);
    headers.set('X-Proxy', 'radio-browser');

    return new Response(result.body, { status: result.status, headers });
  },
};

async function fetchUpstream(pathAndQuery) {
  let lastError;
  for (const base of UPSTREAMS) {
    const target = new URL(pathAndQuery, base);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT);
    try {
      const response = await fetch(target, {
        headers: {
          Accept: 'application/json',
          'User-Agent': `soma-guilliman-proxy/1.1 (+${CONTACT})`,
        },
        signal: controller.signal,
        cf: { cacheTtl: CACHE_TTL, cacheEverything: true },
      });

      // На 5xx или 429 пробуем следующее зеркало, чтобы не кэшировать ошибку
      if (response.status >= 500 || response.status === 429) {
        throw new Error(`HTTP ${response.status}`);
      }

      const body = await response.arrayBuffer();
      clearTimeout(timer);
      return {
        body,
        status: response.status,
        contentType: response.headers.get('Content-Type'),
      };
    } catch (error) {
      clearTimeout(timer);
      lastError = error;
    }
  }
  throw lastError ?? new Error('upstream unavailable');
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

  // Для same-origin GET-запросов (браузер не шлёт Origin) и прямой проверки в браузере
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

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8' },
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
        'User-Agent': `soma-guilliman-proxy/1.1 (+${CONTACT})`,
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
