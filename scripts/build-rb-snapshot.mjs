#!/usr/bin/env node
/* Собирает компактный снимок каталога radio-browser.info (топ-3000 станций + фасеты)
   и загружает его в Cloudflare Workers KV. Без внешних зависимостей, Node 20+.

   --dry-run  собрать данные и записать их в .tmp/rb-top.json / .tmp/rb-facets.json,
              не обращаясь к Cloudflare API.

   Без --dry-run нужны CF_ACCOUNT_ID, CF_KV_NAMESPACE_ID, CF_API_TOKEN. */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];
const USER_AGENT = 'guilliman-radio-snapshot/1.0 (+https://radio.guilliman.ru)';
const FETCH_TIMEOUT = 12_000;
const RETRIES = 2;
const TARGET_STATIONS = 3000;
const PAGE_SIZE = 500;
const TAGS_LIMIT = 100;
const COUNTRIES_LIMIT = 120;
const KV_TOP_KEY = 'rb-top-v1';
const KV_FACETS_KEY = 'rb-facets-v1';
const MIN_STATIONS = 500;
const MIN_TAGS = 20;
const MIN_COUNTRIES = 20;

const DRY_RUN = process.argv.includes('--dry-run');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP_DIR = join(ROOT, '.tmp');

async function fetchJson(path) {
  let lastError = null;

  for (const base of MIRRORS) {
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
      try {
        const response = await fetch(new URL(path, base), {
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        return data;
      } catch (error) {
        lastError = error;
        if (attempt < RETRIES - 1) await sleep(400 * (attempt + 1));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw new Error(`${path}: ${lastError?.message ?? 'недоступно'}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function compactStation(station, streamUrl) {
  const urlResolved = streamUrl;
  const url = station.url && station.url !== urlResolved ? station.url : '';
  return {
    stationuuid: station.stationuuid,
    name: station.name || '',
    tags: station.tags || '',
    country: station.country || '',
    countrycode: station.countrycode || '',
    state: station.state || '',
    language: station.language || '',
    codec: station.codec || '',
    bitrate: Number.parseInt(station.bitrate, 10) || 0,
    votes: Number.parseInt(station.votes, 10) || 0,
    clickcount: Number.parseInt(station.clickcount, 10) || 0,
    clicktrend: Number.parseInt(station.clicktrend, 10) || 0,
    url_resolved: urlResolved,
    url,
    homepage: station.homepage || '',
    favicon: station.favicon || '',
    lastcheckok: station.lastcheckok === 1 ? 1 : 0,
    lastchecktime: station.lastchecktime || '',
    hls: station.hls === 1 ? 1 : 0,
  };
}

async function collectStations() {
  const seen = new Set();
  const stations = [];

  for (let offset = 0; offset < TARGET_STATIONS; offset += PAGE_SIZE) {
    const limit = Math.min(PAGE_SIZE, TARGET_STATIONS - offset);
    const page = await fetchJson(
      `/json/stations/search?limit=${limit}&offset=${offset}&hidebroken=true&order=votes&reverse=true`,
    );
    if (!Array.isArray(page)) throw new Error('каталог вернул не массив станций');

    for (const station of page) {
      const streamUrl = station?.url_resolved || station?.url;
      const uuid = station?.stationuuid;
      if (!uuid || !streamUrl || seen.has(uuid)) continue;
      seen.add(uuid);
      stations.push(compactStation(station, streamUrl));
    }

    console.log(`  страница offset=${offset}: всего ${stations.length}`);
    if (page.length < limit) break;
  }

  stations.sort((a, b) => b.votes - a.votes);
  return stations.slice(0, TARGET_STATIONS);
}

async function collectFacets() {
  const [tagsRaw, countriesRaw] = await Promise.all([
    fetchJson(
      `/json/tags?order=stationcount&reverse=true&limit=${TAGS_LIMIT}`,
    ),
    fetchJson(
      `/json/countries?order=stationcount&reverse=true&limit=${COUNTRIES_LIMIT}`,
    ),
  ]);

  const tags = Array.isArray(tagsRaw)
    ? [...new Set(tagsRaw.map((tag) => String(tag?.name ?? '').trim()).filter(Boolean))]
    : [];

  const countries = [];
  const seen = new Set();
  if (Array.isArray(countriesRaw)) {
    for (const country of countriesRaw) {
      const code = String(country?.iso_3166_1 ?? '').trim().toUpperCase();
      const name = String(country?.name ?? '').trim();
      if (!code || !name || seen.has(code)) continue;
      seen.add(code);
      countries.push({ code, name });
    }
  }

  return { tags, countries };
}

function validate(stations, tags, countries) {
  const problems = [];
  if (stations.length < MIN_STATIONS) {
    problems.push(`станций ${stations.length} < ${MIN_STATIONS}`);
  }
  if (tags.length < MIN_TAGS) problems.push(`тегов ${tags.length} < ${MIN_TAGS}`);
  if (countries.length < MIN_COUNTRIES) {
    problems.push(`стран ${countries.length} < ${MIN_COUNTRIES}`);
  }
  return problems;
}

async function upload(key, payload) {
  const { CF_ACCOUNT_ID, CF_KV_NAMESPACE_ID, CF_API_TOKEN } = process.env;
  const missing = ['CF_ACCOUNT_ID', 'CF_KV_NAMESPACE_ID', 'CF_API_TOKEN'].filter(
    (name) => !process.env[name],
  );
  if (missing.length) {
    throw new Error(`не заданы переменные окружения: ${missing.join(', ')}`);
  }

  const url =
    'https://api.cloudflare.com/client/v4/accounts/' +
    `${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE_ID}` +
    `/values/${encodeURIComponent(key)}`;

  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${CF_API_TOKEN}`,
      'Content-Type': 'application/octet-stream',
    },
    body: payload,
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    /* ignore */
  }

  if (!response.ok || data?.success !== true) {
    throw new Error(
      `KV ${key}: HTTP ${response.status} ${JSON.stringify(data?.errors ?? '')}`,
    );
  }
  console.log(`  KV ${key}: загружено (${kb(payload)} КБ)`);
}

const kb = (text) => (Buffer.byteLength(text, 'utf8') / 1024).toFixed(1);

async function main() {
  console.log(`Сбор снимка radio-browser${DRY_RUN ? ' (dry-run)' : ''}…`);

  const stations = await collectStations();
  console.log(`Станции: ${stations.length}`);
  const { tags, countries } = await collectFacets();
  console.log(`Теги: ${tags.length}; страны: ${countries.length}`);

  const generatedAt = new Date().toISOString();
  const top = {
    version: 1,
    generatedAt,
    count: stations.length,
    stations,
  };
  const facets = { version: 1, generatedAt, tags, countries };
  const topJson = JSON.stringify(top);
  const facetsJson = JSON.stringify(facets);

  console.log(`rb-top-v1: ${kb(topJson)} КБ`);
  console.log(`rb-facets-v1: ${kb(facetsJson)} КБ`);

  const problems = validate(stations, tags, countries);
  if (problems.length) {
    console.error(`Валидация не прошла: ${problems.join('; ')}. KV не изменён.`);
    process.exit(1);
  }

  if (DRY_RUN) {
    await mkdir(TMP_DIR, { recursive: true });
    await writeFile(join(TMP_DIR, 'rb-top.json'), topJson);
    await writeFile(join(TMP_DIR, 'rb-facets.json'), facetsJson);
    console.log(`Dry-run: записано в ${TMP_DIR}`);
    return;
  }

  await upload(KV_TOP_KEY, topJson);
  await upload(KV_FACETS_KEY, facetsJson);
  console.log('Готово');
}

main().catch((error) => {
  console.error(`Ошибка: ${error?.message ?? error}`);
  process.exit(1);
});
