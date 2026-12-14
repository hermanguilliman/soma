/* ============================================================
   Guilliman's Radio (radio.guilliman.ru) — client-side receiver & playlist builder.
   Sources:
     1. SomaFM — fetch channels.xml, pick stream quality (mp3 / aac / aacp),
        resolve every .pls into a direct stream URL.
     2. Всё радио — query the world radio catalogue for ready-made streams.
   Features: M3U8 export, active tuner deck, recent track history, OLED scope,
   random tune, vibe filters, sleep timer with fade-out, Zen receiver mode.
   ============================================================ */

"use strict";

/* ------------------------------------------------ config --- */

const CHANNELS_URL = "https://api.somafm.com/channels.xml";
const songsUrl = (id) =>
    `https://somafm.com/songs/${encodeURIComponent(id)}.json`;
const METRIKA_ID = 113958796;

const KINDS = {
    mp3: {
        key: "mp3",
        tag: "fastpls",
        fmt: "mp3",
        label: "MP3, 128 kbps",
        short: "MP3 128",
    },
    aac: {
        key: "aac",
        tag: "highestpls",
        fmt: "aac",
        label: "AAC, ~130 kbps",
        short: "AAC 130",
    },
    aacp: {
        key: "aacp",
        tag: "fastpls",
        fmt: "aacp",
        label: "AAC+, 64 kbps",
        short: "AAC+ 64",
    },
};
const KIND_ORDER = ["mp3", "aac", "aacp"];

const CACHE_KEY = "soma.streams.v1";
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const KIND_KEY = "soma.kind";
const VOLUME_KEY = "soma.volume";
const NOISE_KEY = "soma.noise.v1";
const FAVORITES_KEY = "soma.favorites.v1";
const HISTORY_KEY = "soma.history.v1";
const HISTORY_LIMIT = 80;
const CONCURRENCY = 6;
const NOW_PLAYING_INTERVAL = 20_000;
const ICY_INTERVAL = 30_000;
const SLEEP_STEPS = [0, 15, 30, 60];

/* --------------------------------------- radio-browser.info --- */

const RB_API_OFFICIAL = "https://all.api.radio-browser.info";
const RB_API_PROXY =
    window.location.port === "8787"
        ? window.location.origin
        : "https://radio-api.guilliman.ru";
const RB_API_BUILTIN = [RB_API_PROXY, RB_API_OFFICIAL].filter(Boolean);
const RB_API_MEMO_KEY = "soma.rb.endpoint.v4";
const RB_API_MEMO_TTL_MS = 12 * 60 * 60 * 1000;
const RB_API_TIMEOUT = 10_000;
const RB_SNAPSHOT_TIMEOUT = 10_000;

const RB_PAGE_SIZE = 100;
const RB_FACET_LIMIT = 80;
const RB_FACET_KEY = "soma.rb.facets.v1";
const RB_FACET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCE_KEY = "soma.source";
const VIEW_KEY = "soma.view";

const SOURCES = {
    somafm: {
        id: "somafm",
        label: "SomaFM",
        pageTitle: "Плейлист SomaFM",
        file: "SomaFM.m3u8",
        searchPlaceholder: "Поиск: название, жанр, описание…",
        nowPrefix: "",
        listenersTitle: "слушателей",
        album: "SomaFM (radio.guilliman.ru)",
        cols: {
            title: "Станция",
            genre: "Жанр",
            now: "Сейчас играет",
            listeners: "Слушат.",
        },
        sortLabels: {
            title: "станции",
            genre: "жанру",
            now: "текущему треку",
            listeners: "слушателям",
        },
    },
    radiobrowser: {
        id: "radiobrowser",
        label: "Весь мир",
        pageTitle: "Все станции мира",
        file: "Radio.m3u8",
        searchPlaceholder: "Поиск по названию станции…",
        nowPrefix: "",
        listenersTitle: "голосов",
        album: "Guilliman's Radio (radio.guilliman.ru)",
        cols: {
            title: "Станция",
            genre: "Теги",
            now: "Страна",
            listeners: "Голоса",
        },
        sortLabels: {
            title: "станции",
            genre: "тегам",
            now: "стране",
            listeners: "голосам",
        },
    },
    favorites: {
        id: "favorites",
        label: "Избранное",
        pageTitle: "Избранное",
        file: "Favorites.m3u8",
        searchPlaceholder: "Поиск по любимым станциям…",
        nowPrefix: "",
        listenersTitle: "рейтинг",
        album: "Guilliman's Radio (radio.guilliman.ru)",
        cols: {
            title: "Станция",
            genre: "Жанр",
            now: "Детали",
            listeners: "Рейтинг",
        },
        sortLabels: {
            title: "станции",
            genre: "жанру",
            now: "деталям",
            listeners: "рейтингу",
        },
    },
    history: {
        id: "history",
        label: "История",
        pageTitle: "История прослушивания",
        file: "History.m3u8",
        searchPlaceholder: "Поиск по истории (станция, жанр, трек)…",
        nowPrefix: "",
        listenersTitle: "рейтинг",
        album: "Guilliman's Radio (radio.guilliman.ru)",
        cols: {
            title: "Станция",
            genre: "Жанр",
            now: "Прослушано",
            listeners: "Рейтинг",
        },
        sortLabels: {
            title: "станции",
            genre: "жанру",
            now: "времени прослушивания",
            listeners: "рейтингу",
        },
    },
};

/* ------------------------------------------------- state --- */

const state = {
    source: "somafm",
    kind: "mp3",
    channels: [],
    streams: new Map(), // `${kind}|${plsUrl}` -> direct stream url
    loading: true,
    error: null,
    resolve: { generation: 0, done: 0, total: 0, active: false },
    query: "",
    sort: { key: "listeners", dir: "desc" },
    limit: 0,
    rb: {
        stations: [],
        key: "",
        facets: false,
        api: "",
        snapshot: null,
        snapshotLoaded: false,
        snapshotAt: "",
        snapshotPromise: null,
        mode: "snapshot",
    },
    favorites: [],
    history: [],
    lastNonHistorySort: null,
    rbTag: "",
    rbCountry: "",
    rbLimit: 60,
    currentId: null,
    playing: false,
    streamStatus: "idle", // idle | buffering | live | paused
    now: null, // { current, recent } or { icy }
    airSeconds: 0,
    userVolume: 0.8,
    noise: {
        active: false,
        type: "pink", // pink | brown | white | surf | womb
        volume: 0.35,
        tone: 0.65,
        bpm: 64, // частота сердцебиения для womb, 50..120
    },
    sleepTotalMin: 0,
    sleepRemaining: 0,
};

/* -------------------------------------------------- dom --- */

const $ = (id) => document.getElementById(id);
const el = {
    stats: {
        root: $("stats"),
        channels: $("statChannels"),
        quality: $("statQuality"),
        streams: $("statStreams"),
    },
    pageTitle: $("pageTitle"),
    sources: $("sources"),
    statusLine: $("statusLine"),
    somafmControls: $("somafmControls"),
    rbControls: $("rbControls"),
    historyControls: $("historyControls"),
    clearHistory: $("clearHistory"),
    kinds: $("kinds"),
    limit: $("limit"),
    rbFilters: $("rbFilters"),
    rbTag: $("rbTag"),
    rbCountry: $("rbCountry"),
    rbLimit: $("rbLimit"),
    download: $("download"),
    downloadLabel: $("downloadLabel"),
    copy: $("copy"),
    search: $("search"),
    vibes: $("vibes"),
    tablehead: $("tablehead"),
    count: $("count"),
    grid: $("grid"),
    stations: document.querySelector(".stations"),
    viewSwitch: $("viewSwitch"),
    emptyBox: $("emptyBox"),
    emptyTitle: $("emptyTitle"),
    emptyHint: $("emptyHint"),
    errorBox: $("errorBox"),
    errorMessage: $("errorMessage"),
    retry: $("retry"),
    toast: $("toast"),
    audio: $("audio"),
    deck: {
        root: $("deck"),
        logo: $("deckLogo"),
        fallback: $("deckFallback"),
        status: $("deckStatus"),
        format: $("deckFormat"),
        timer: $("deckTimer"),
        title: $("deckTitle"),
        desc: $("deckDesc"),
        trackRow: $("deckTrackRow"),
        track: $("deckTrack"),
        trackText: $("deckTrackText"),
        find: $("deckFind"),
        recent: $("deckRecent"),
        scope: $("deckScope"),
        random: $("deckRandom"),
        share: $("deckShare"),
        zen: $("deckZen"),
    },
    station: {
        dialog: $("stationDialog"),
        title: $("detailTitle"),
        meta: $("detailMeta"),
        logo: $("detailLogo"),
        fallback: $("detailFallback"),
        rows: $("detailRows"),
        play: $("detailPlay"),
        fav: $("detailFav"),
        copy: $("detailCopy"),
        share: $("detailShare"),
        homepage: $("detailHomepage"),
        close: $("detailClose"),
    },
    player: {
        logo: $("playerLogo"),
        fallback: $("playerFallback"),
        title: $("playerTitle"),
        now: $("playerNow"),
        toggle: $("toggle"),
        prev: $("prev"),
        next: $("next"),
        mute: $("mute"),
        volume: $("volume"),
        format: $("playerFormat"),
        fav: $("playerFav"),
        sleepBtn: $("sleepBtn"),
        sleepLabel: $("sleepLabel"),
        noiseBtn: $("noiseBtn"),
        noisePopover: $("noisePopover"),
        noiseModes: $("noiseModes"),
        noiseBadge: $("noiseBadge"),
        noiseVolume: $("noiseVolume"),
        noiseVolumeVal: $("noiseVolumeVal"),
        noiseTone: $("noiseTone"),
        noiseToneVal: $("noiseToneVal"),
        noiseBpmRow: $("noiseBpmRow"),
        noiseBpm: $("noiseBpm"),
        noiseBpmVal: $("noiseBpmVal"),
        noiseReset: $("noiseReset"),
        zen: $("playerZen"),
    },
    zen: {
        dialog: $("zenDialog"),
        close: $("zenClose"),
        status: $("zenStatus"),
        format: $("zenFormat"),
        timer: $("zenTimer"),
        clock: $("zenClock"),
        logo: $("zenLogo"),
        fallback: $("zenFallback"),
        title: $("zenTitle"),
        desc: $("zenDesc"),
        track: $("zenTrack"),
        scope: $("zenScope"),
        random: $("zenRandom"),
        prev: $("zenPrev"),
        toggle: $("zenToggle"),
        next: $("zenNext"),
        fav: $("zenFav"),
    },
};

let failedAttempts = 0;
let rbRequestSeq = 0;
let pendingPlayId = "";
let activeSessionId = null;
let historyRecordedId = null;
let tuningTimer = 0;

/* ------------------------------------------------ helpers --- */

const esc = (value) =>
    String(value ?? "").replace(
        /[&<>"']/g,
        (c) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[c],
    );

const cleanTitle = (title, maxLen = 200) =>
    String(title ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLen);

const streamKey = (kind, pls) => `${kind}|${pls}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reducedMotion = () =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function debounce(fn, ms) {
    let timer = 0;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

const stationsWord = (n) => plural(n, "станция", "станции", "станций");
const fmtNum = (n) => new Intl.NumberFormat("ru-RU").format(Number(n) || 0);

function fmtDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

const detailRow = (label, value) => `
  <div class="station-detail__row">
    <dt>${esc(label)}</dt>
    <dd>${value}</dd>
  </div>`;

function fmtChecked(text, ok) {
    const base = ok ? "онлайн" : "офлайн";
    if (!text) return base;
    const date = new Date(String(text).replace(" ", "T") + "Z");
    if (Number.isNaN(date.getTime())) return base;
    const diff = Date.now() - date.getTime();
    const time = date.toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
    });
    if (diff < 3600_000) return ok ? "онлайн · только что" : base;
    if (diff < 86_400_000)
        return ok
            ? `онлайн · ${Math.max(1, Math.floor(diff / 3600_000))} ч назад`
            : base;
    const day = date.toLocaleDateString("ru-RU", {
        day: "numeric",
        month: "short",
    });
    return ok ? `онлайн · ${day}, ${time}` : base;
}

/* ------------------------------------ url & seo state --- */

function computeHeading() {
    const meta = SOURCES[state.source] ?? SOURCES.somafm;
    if (state.source === "radiobrowser") {
        const parts = [state.rbTag, state.rbCountry].filter(Boolean);
        if (parts.length) return `Радио онлайн: ${parts.join(", ")}`;
    }
    return meta.pageTitle;
}

function readUrlState() {
    const params = new URLSearchParams(window.location.search);
    const src = params.get("source");
    if (src && SOURCES[src]) state.source = src;

    const kind = params.get("kind");
    if (kind && KINDS[kind]) state.kind = kind;

    const tag = params.get("tag");
    state.rbTag = tag ? tag.trim() : "";

    const country = params.get("country");
    state.rbCountry = country ? country.trim().toUpperCase() : "";

    const q = params.get("q");
    state.query = q ?? "";
    if (el.search) el.search.value = state.query;

    const play = params.get("play");
    pendingPlayId = play ? play.trim() : "";
}

function updateDocumentTitle() {
    const channel = state.currentId ? byId(state.currentId) : null;
    if (state.playing && channel) {
        const track = currentTrackText();
        document.title = track
            ? `▶ ${track} (${channel.title}) — Guilliman's Radio`
            : `▶ ${channel.title} — Guilliman's Radio`;
        return;
    }
    const heading = computeHeading();
    document.title = `${heading} — слушать онлайн и скачать M3U8 | Guilliman's Radio`;
}

function syncUrlAndTitle(replace = false) {
    const params = new URLSearchParams();
    if (state.source !== "somafm") params.set("source", state.source);
    if (state.source === "somafm" && state.kind !== "mp3")
        params.set("kind", state.kind);
    if (state.source === "radiobrowser") {
        if (state.rbTag) params.set("tag", state.rbTag);
        if (state.rbCountry) params.set("country", state.rbCountry);
    }
    if (state.query.trim()) params.set("q", state.query.trim());

    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;

    const heading = computeHeading();
    el.pageTitle.textContent = heading;
    updateDocumentTitle();

    if (nextUrl !== currentUrl) {
        window.history[replace ? "replaceState" : "pushState"](
            null,
            "",
            nextUrl,
        );
        if (typeof window.ym === "function") {
            try {
                window.ym(METRIKA_ID, "hit", nextUrl, {
                    title: document.title,
                });
            } catch {
                /* ignore */
            }
        }
    }
}

function buildShareUrl(channel) {
    const url = new URL(window.location.href);
    url.search = "";
    if (channel.source !== "somafm") url.searchParams.set("source", channel.source);
    else if (state.kind !== "mp3") url.searchParams.set("kind", state.kind);
    url.searchParams.set("play", channel.id);
    return url.toString();
}

async function fetchWithRetry(
    url,
    { retries = 2, timeout = 15_000, accept = null } = {},
) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeout);
            const response = await fetch(url, {
                signal: controller.signal,
                headers: { Accept: accept ?? "*/*" },
            });
            clearTimeout(timer);
            if (!response.ok) {
                const err = new Error(`HTTP ${response.status}`);
                err.status = response.status;
                throw err;
            }
            return response;
        } catch (err) {
            lastError = err;
            if (err.status >= 400 && err.status < 500) break;
            if (attempt < retries)
                await sleep(400 * 2 ** attempt + Math.random() * 300);
        }
    }
    throw lastError ?? new Error("fetch failed");
}

function decodeXmlBuffer(buffer) {
    const head = new TextDecoder("latin1").decode(buffer.slice(0, 160));
    const declared = /encoding\s*=\s*["']([\w.-]+)["']/i.exec(head)?.[1];
    try {
        return new TextDecoder(declared ?? "utf-8").decode(buffer);
    } catch {
        return new TextDecoder().decode(buffer);
    }
}

/* ------------------------------------------------- cache --- */

const loadCache = () => {
    try {
        const raw = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null");
        if (
            !raw ||
            typeof raw.t !== "number" ||
            Date.now() - raw.t > CACHE_TTL_MS
        )
            return;
        for (const [key, url] of Object.entries(raw.m ?? {})) {
            if (typeof url === "string") state.streams.set(key, url);
        }
    } catch {
        /* ignore */
    }
};

const saveCache = debounce(() => {
    try {
        localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({
                t: Date.now(),
                m: Object.fromEntries(state.streams),
            }),
        );
    } catch {
        /* ignore */
    }
}, 400);

/* -------------------------------------------- favorites --- */

function loadFavorites() {
    try {
        const saved = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]");
        state.favorites = Array.isArray(saved)
            ? saved.filter(
                  (ch) =>
                      ch &&
                      typeof ch.id === "string" &&
                      (ch.source === "somafm" || ch.source === "radiobrowser"),
              )
            : [];
    } catch {
        state.favorites = [];
    }
}

function saveFavorites() {
    try {
        localStorage.setItem(FAVORITES_KEY, JSON.stringify(state.favorites));
    } catch {
        /* ignore */
    }
}

const isFavorite = (id) => state.favorites.some((ch) => ch.id === id);
const favoriteSnapshot = (channel) => {
    const { playedAt, lastTrack, ...clean } = channel;
    return clean;
};

function toggleFavorite(id) {
    const channel = byId(id);
    if (!channel) return;
    const wasFav = isFavorite(id);

    if (wasFav) {
        state.favorites = state.favorites.filter((ch) => ch.id !== id);
    } else {
        state.favorites.unshift(favoriteSnapshot(channel));
    }
    saveFavorites();
    toast(wasFav ? "Убрано из любимого" : "Добавлено в любимое");
    syncPlayerFav();

    if (state.source === "favorites") {
        render();
        updatePlayButtons();
        return;
    }
    const btn = el.grid.querySelector(
        `.card[data-id="${CSS.escape(id)}"] .card__fav`,
    );
    if (btn) paintFavButton(btn, !wasFav, channel.title);
}

function paintFavButton(btn, isFav, title) {
    btn.setAttribute("aria-pressed", String(isFav));
    btn.setAttribute(
        "aria-label",
        `${isFav ? "Убрать из любимого" : "Добавить в любимое"}: ${title}`,
    );
    btn.setAttribute("title", isFav ? "Убрать из любимого" : "В любимое");
}

function paintDetailFav(channel) {
    const isFav = isFavorite(channel.id);
    el.station.fav.setAttribute("aria-pressed", String(isFav));
    el.station.fav.textContent = isFav ? "В любимом" : "В любимое";
}

/* ---------------------------------------------- history --- */

function loadHistory() {
    try {
        const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
        state.history = Array.isArray(saved)
            ? saved
                  .filter(
                      (ch) =>
                          ch &&
                          typeof ch.id === "string" &&
                          (ch.source === "somafm" ||
                              ch.source === "radiobrowser"),
                  )
                  .slice(0, HISTORY_LIMIT)
            : [];
    } catch {
        state.history = [];
    }
}

function saveHistory() {
    try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
    } catch {
        /* ignore */
    }
}

function fmtPlayedAt(ts) {
    const value = Number(ts);
    if (!Number.isFinite(value)) return "—";
    const diff = Date.now() - value;
    if (diff < 60_000) return "только что";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} мин назад`;
    const date = new Date(value);
    const time = date.toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
    });
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfDay = new Date(value);
    startOfDay.setHours(0, 0, 0, 0);
    const days = Math.round((startOfToday - startOfDay) / 86_400_000);
    if (days <= 0) return `сегодня, ${time}`;
    if (days === 1) return `вчера, ${time}`;
    const day = date.toLocaleDateString("ru-RU", {
        day: "numeric",
        month: "short",
    });
    return `${day}, ${time}`;
}

const historyNowText = (channel) => {
    const when = fmtPlayedAt(channel.playedAt);
    return channel.lastTrack ? `${when} · ${channel.lastTrack}` : when;
};

function recordHistory(channel) {
    state.history = [
        {
            ...channel,
            playedAt: Date.now(),
            lastTrack:
                cleanTitle(currentTrackText(), 200) || channel.lastTrack || "",
        },
        ...state.history.filter((ch) => ch.id !== channel.id),
    ].slice(0, HISTORY_LIMIT);
    saveHistory();
    if (state.source === "history") {
        render();
        updatePlayButtons();
    }
}

function updateHistoryTrack(id, track) {
    const text = cleanTitle(track, 200);
    const entry = state.history.find((ch) => ch.id === id);
    if (!entry || !text || entry.lastTrack === text) return;
    entry.lastTrack = text;
    saveHistory();
    if (state.source === "history") {
        const line = historyNowText(entry);
        const node = el.grid.querySelector(
            `.card[data-id="${CSS.escape(id)}"] .card__now`,
        );
        if (node) {
            node.textContent = line;
            node.title = line;
        }
    }
}

function clearHistory() {
    state.history = [];
    historyRecordedId = null;
    saveHistory();
    render();
    updatePlayButtons();
    toast("История прослушивания очищена");
}

/* --------------------------------------------- fetching --- */

async function loadChannels() {
    state.loading = true;
    state.error = null;
    state.channels = [];
    setStatus("Загрузка каналов…", "is-busy");
    el.errorBox.hidden = true;
    el.grid.innerHTML = skeletons(8);
    updateStats();
    updateButtons();

    try {
        const response = await fetchWithRetry(CHANNELS_URL, {
            accept: "application/xml,text/xml,*/*",
        });
        const text = decodeXmlBuffer(await response.arrayBuffer());
        const doc = new DOMParser().parseFromString(text, "text/xml");
        if (doc.querySelector("parsererror"))
            throw new Error("channels.xml не удалось разобрать");

        state.channels = parseChannels(doc);
        if (state.channels.length === 0)
            throw new Error("в XML не найдено ни одного канала");
    } catch (err) {
        if (state.source !== "somafm") return;
        state.loading = false;
        state.error = err;
        setStatus("Ошибка загрузки", "");
        el.errorMessage.textContent = String(err?.message ?? err);
        el.errorBox.hidden = false;
        el.grid.innerHTML = "";
        updateStats();
        updateButtons();
        return;
    }

    state.loading = false;
    if (state.source !== "somafm") return;
    render();
    updateButtons();
    resolveAll();
    void consumePendingPlay();
}

function parseChannels(doc) {
    const channels = [];
    for (const node of doc.querySelectorAll("channel")) {
        const text = (tag) =>
            node.querySelector(tag)?.textContent?.trim() ?? "";
        const pls = {};
        for (const kindKey of KIND_ORDER) {
            const kind = KINDS[kindKey];
            const match = Array.from(node.children).find(
                (child) =>
                    child.tagName === kind.tag &&
                    child.getAttribute("format") === kind.fmt,
            );
            pls[kindKey] = match?.textContent?.trim() || null;
        }
        const title = cleanTitle(
            text("title") || node.getAttribute("id") || "Без названия",
        );
        if (!KIND_ORDER.some((key) => pls[key])) continue;
        channels.push({
            id:
                node.getAttribute("id") ||
                title.toLowerCase().replace(/\W+/g, "-"),
            source: "somafm",
            title,
            description: cleanTitle(text("description"), 240),
            genre: cleanTitle(text("genre"), 60).split("|")[0] || "—",
            image: text("largeimage") || text("image"),
            listeners: Number.parseInt(text("listeners"), 10) || 0,
            lastPlaying: cleanTitle(text("lastPlaying"), 160),
            pls,
        });
    }
    return channels;
}

/* -------------------------------------- radio-browser.info --- */

const currentList = () => {
    if (state.source === "somafm") return state.channels;
    if (state.source === "favorites") return state.favorites;
    if (state.source === "history") return state.history;
    return state.rb.stations;
};

function kindForChannel(channel, preferred = state.kind) {
    if (channel?.pls?.[preferred]) return preferred;
    return KIND_ORDER.find((kind) => channel?.pls?.[kind]) ?? null;
}

function streamReadyFor(channel) {
    if (channel.source === "radiobrowser") return Boolean(channel.stream);
    const kind = kindForChannel(channel);
    return Boolean(
        kind && state.streams.has(streamKey(kind, channel.pls[kind])),
    );
}

const viewResolvesStreams = () =>
    state.source === "somafm" ||
    state.source === "favorites" ||
    state.source === "history";

const rbKey = () =>
    `${state.query.trim().toLowerCase()}|${state.rbTag}|${state.rbCountry}|${state.rbLimit}`;

function rememberedRbBase() {
    try {
        const raw = JSON.parse(localStorage.getItem(RB_API_MEMO_KEY) ?? "null");
        if (!raw || typeof raw.b !== "string") return "";
        if (Date.now() - (raw.t ?? 0) > RB_API_MEMO_TTL_MS) return "";
        return RB_API_BUILTIN.includes(raw.b) ? raw.b : "";
    } catch {
        return "";
    }
}

const preferredRbBase = () =>
    state.rb.api || rememberedRbBase() || RB_API_BUILTIN[0] || "";

function rbApiBases() {
    const preferred = preferredRbBase();
    return preferred
        ? [preferred, ...RB_API_BUILTIN.filter((base) => base !== preferred)]
        : [...RB_API_BUILTIN];
}

function rememberRbBase(base) {
    try {
        localStorage.setItem(
            RB_API_MEMO_KEY,
            JSON.stringify({ b: base, t: Date.now() }),
        );
    } catch {
        /* ignore */
    }
}

function forgetRbBase() {
    try {
        localStorage.removeItem(RB_API_MEMO_KEY);
    } catch {
        /* ignore */
    }
}

async function fetchRbSnapshot(name) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RB_SNAPSHOT_TIMEOUT);
    try {
        const response = await fetch(
            `${RB_API_PROXY}/snapshot/${name}.json`,
            {
                signal: controller.signal,
                headers: { Accept: "application/json" },
            },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

async function loadRbSnapshot() {
    const data = await fetchRbSnapshot("rb-top");
    if (!Array.isArray(data?.stations) || data.stations.length === 0) {
        throw new Error("пустой снимок");
    }
    state.rb.snapshot = data.stations
        .map(normalizeRb)
        .filter((station) => station.stream);
    state.rb.snapshotLoaded = state.rb.snapshot.length > 0;
    state.rb.snapshotAt = String(data.generatedAt || "");
    return state.rb.snapshotLoaded;
}

function ensureRbSnapshot() {
    if (state.rb.snapshotLoaded) return Promise.resolve(true);
    if (state.rb.snapshotPromise) return state.rb.snapshotPromise;
    state.rb.snapshotPromise = loadRbSnapshot().catch(() => false);
    state.rb.snapshotPromise.finally(() => {
        state.rb.snapshotPromise = null;
    });
    return state.rb.snapshotPromise;
}

async function rbFetchJson(path, options = {}) {
    const bases = rbApiBases();
    const timeout = options.timeout ?? RB_API_TIMEOUT;
    const attempts = Math.max(1, options.attempts ?? 2);
    let lastError = null;

    for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        const isProxy = base === RB_API_PROXY;
        const attemptTimeout = isProxy ? Math.min(timeout, 8000) : timeout;
        const tries = i === 0 ? Math.min(attempts, isProxy ? 2 : attempts) : 1;
        for (let attempt = 0; attempt < tries; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), attemptTimeout);
            try {
                const response = await fetch(`${base}${path}`, {
                    signal: controller.signal,
                    headers: { Accept: "application/json" },
                });
                if (!response.ok) {
                    const err = new Error(`HTTP ${response.status}`);
                    err.status = response.status;
                    throw err;
                }
                const data = await response.json();
                clearTimeout(timer);
                state.rb.api = base;
                rememberRbBase(base);
                return data;
            } catch (err) {
                clearTimeout(timer);
                lastError = err;
                if (err.status >= 400 && err.status < 500) break;
                if (attempt < tries - 1)
                    await new Promise((resolve) =>
                        setTimeout(resolve, 250 * (attempt + 1)),
                    );
            }
        }
    }

    state.rb.api = "";
    forgetRbBase();
    throw lastError ?? new Error("каталог радио недоступен");
}

function rbErrorMessage(err) {
    if (err?.name === "AbortError") {
        return "Сервер не ответил вовремя. Каталог радио временно недоступен — попробуйте позже.";
    }
    if (!err?.status) {
        return "Не удалось соединиться: каталог радио недоступен из вашей сети. Попробуйте позже.";
    }
    return String(err?.message ?? err);
}

function rbSearchPath(limit, offset = 0) {
    const params = new URLSearchParams({
        limit: String(limit),
        offset: String(offset),
        hidebroken: "true",
        order: "votes",
        reverse: "true",
    });
    const query = state.query.trim();
    if (query) params.set("name", query);
    if (state.rbTag) params.set("tag", state.rbTag);
    if (state.rbCountry) params.set("countrycode", state.rbCountry);
    return `/json/stations/search?${params.toString()}`;
}

async function rbFetchStations(onPage) {
    const total = state.rbLimit;
    const seen = new Set();
    const stations = [];

    for (let offset = 0; offset < total; offset += RB_PAGE_SIZE) {
        const limit = Math.min(RB_PAGE_SIZE, total - offset);
        let page;
        try {
            page = await rbFetchJson(rbSearchPath(limit, offset), {
                timeout: 9_000,
                attempts: 3,
            });
        } catch (err) {
            if (stations.length) break;
            throw err;
        }
        if (!Array.isArray(page))
            throw new Error("Каталог вернул неожиданный ответ");
        for (const station of page) {
            const uuid = station.stationuuid;
            if (uuid) {
                if (seen.has(uuid)) continue;
                seen.add(uuid);
            }
            stations.push(station);
        }
        if (onPage) onPage(stations.slice(0, total));
        if (page.length < limit) break;
    }

    return stations.slice(0, total);
}

function normalizeRb(station) {
    const tags = String(station.tags ?? "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);
    const format = [station.codec, station.bitrate ? `${station.bitrate}k` : ""]
        .filter(Boolean)
        .join(" ");
    const details = [station.country, format].filter(Boolean).join(" · ");
    return {
        id: `rb:${station.stationuuid}`,
        source: "radiobrowser",
        uuid: station.stationuuid,
        title: cleanTitle(
            station.name || station.stationuuid || "Без названия",
        ),
        description: cleanTitle(tags.join(", "), 240),
        genre: cleanTitle(
            tags.slice(0, 2).join(", ") || station.country || "—",
            60,
        ),
        image: station.favicon || "",
        listeners: Number.parseInt(station.votes, 10) || 0,
        lastPlaying: cleanTitle(details, 80),
        stream: station.url_resolved || station.url || "",
        country: station.country || "",
        countrycode: String(station.countrycode || "").toUpperCase(),
        state: station.state || "",
        language: station.language || "",
        codec: station.codec || "",
        bitrate: Number.parseInt(station.bitrate, 10) || 0,
        homepage: station.homepage || "",
        url: station.url || "",
        tagsList: tags.map((tag) => tag.toLowerCase()),
        clickcount: Number.parseInt(station.clickcount, 10) || 0,
        clicktrend: Number.parseInt(station.clicktrend, 10) || 0,
        checkedOk: station.lastcheckok === 1,
        checkedAt: station.lastchecktime || "",
        hls: station.hls === 1,
    };
}

const rbHasFilters = () =>
    Boolean(state.query.trim() || state.rbTag || state.rbCountry);

function rbSnapshotMatches() {
    const snapshot = state.rb.snapshot ?? [];
    const query = state.query.trim().toLowerCase();
    const tag = state.rbTag.trim().toLowerCase();
    const country = state.rbCountry.trim().toUpperCase();
    const out = [];

    for (const channel of snapshot) {
        if (country && channel.countrycode !== country) continue;
        if (
            tag &&
            !channel.tagsList.some((item) => item === tag || item.includes(tag))
        ) {
            continue;
        }
        if (query) {
            const hay =
                `${channel.title} ${channel.description} ${channel.country} ${channel.genre}`.toLowerCase();
            if (!hay.includes(query)) continue;
        }
        out.push(channel);
        if (out.length >= state.rbLimit) break;
    }

    return out;
}

function rbApplySnapshot() {
    const list = rbSnapshotMatches();
    state.rb.stations = list;
    state.rb.mode = "snapshot";
    state.rb.key = rbKey();
    state.loading = false;
    state.error = null;
    el.errorBox.hidden = true;
    render();
    updateButtons();
    return list;
}

async function rbLiveLoad(seq, key) {
    state.rb.mode = "live";
    try {
        const data = await rbFetchStations((partial) => {
            if (seq !== rbRequestSeq) return;
            state.rb.stations = partial
                .map(normalizeRb)
                .filter((station) => station.stream);
            render();
        });
        if (seq !== rbRequestSeq || state.source !== "radiobrowser") return;
        state.rb.stations = data
            .map(normalizeRb)
            .filter((station) => station.stream);
        state.rb.key = key;
    } catch (err) {
        if (seq !== rbRequestSeq || state.source !== "radiobrowser") return;
        state.loading = false;
        state.error = err;
        setStatus("Ошибка загрузки", "");
        el.errorMessage.textContent = rbErrorMessage(err);
        el.errorBox.hidden = false;
        el.grid.innerHTML = "";
        updateStats();
        updateButtons();
        return;
    }

    if (seq !== rbRequestSeq || state.source !== "radiobrowser") return;
    state.loading = false;
    render();
    updateButtons();
    void consumePendingPlay();
}

// Живой запрос только если снимок недоступен или локальный фильтр дал 0 совпадений.
const rbLiveSearch = debounce(() => {
    if (state.source !== "radiobrowser") return;
    if (!state.rb.snapshotLoaded && state.rb.snapshotPromise) return;
    if (
        state.rb.snapshotLoaded &&
        (!rbHasFilters() || state.rb.stations.length > 0)
    ) {
        return;
    }
    const key = rbKey();
    const seq = ++rbRequestSeq;
    setStatus("Поиск по каталогу…", "is-busy");
    void rbLiveLoad(seq, key);
}, 450);

function rbApplyLocalOrLoad() {
    if (state.source !== "radiobrowser") return;
    if (!state.rb.snapshotLoaded) {
        void loadRb();
        return;
    }
    if (!state.rb.facets) void loadRbFacets().catch(() => false);
    ++rbRequestSeq;
    const list = rbApplySnapshot();
    if (list.length === 0 && rbHasFilters()) rbLiveSearch();
}

async function loadRb() {
    const key = rbKey();
    const seq = ++rbRequestSeq;
    state.loading = true;
    state.error = null;
    setStatus("Загрузка станций…", "is-busy");
    el.errorBox.hidden = true;
    el.grid.innerHTML = skeletons(8);
    updateStats();
    updateButtons();

    const facets = loadRbFacets().catch(() => false);
    const snapshotOk = await ensureRbSnapshot();
    if (seq !== rbRequestSeq || state.source !== "radiobrowser") return;

    if (snapshotOk) {
        const list = rbApplySnapshot();
        if (list.length === 0 && rbHasFilters()) await rbLiveLoad(seq, key);
        else void consumePendingPlay();
        void facets;
        return;
    }

    await rbLiveLoad(seq, key);
    void facets;
}

async function loadRbFacets() {
    if (state.rb.facets) {
        el.rbTag.value = state.rbTag;
        el.rbCountry.value = state.rbCountry;
        return;
    }

    try {
        const cached = JSON.parse(localStorage.getItem(RB_FACET_KEY) ?? "null");
        if (
            cached &&
            Date.now() - cached.t < RB_FACET_TTL_MS &&
            Array.isArray(cached.tags) &&
            Array.isArray(cached.countries)
        ) {
            fillFacets(cached.tags, cached.countries);
            state.rb.facets = true;
            return;
        }
    } catch {
        /* ignore */
    }

    let tagList = [];
    let countryList = [];

    try {
        const snapshot = await fetchRbSnapshot("rb-facets");
        if (Array.isArray(snapshot?.tags) && Array.isArray(snapshot?.countries)) {
            tagList = snapshot.tags
                .map((name) => String(name).trim())
                .filter(Boolean);
            countryList = snapshot.countries
                .map((country) => ({
                    code: String(country?.code || "").toUpperCase(),
                    name: String(country?.name || "").trim(),
                }))
                .filter((country) => country.code && country.name);
        }
    } catch {
        /* snapshot unavailable — use live facets */
    }

    if (tagList.length === 0) {
        const [tags, countries] = await Promise.all([
            rbFetchJson(
                `/json/tags?order=stationcount&reverse=true&limit=${RB_FACET_LIMIT}`,
            ),
            rbFetchJson(
                `/json/countries?order=stationcount&reverse=true&limit=${RB_FACET_LIMIT}`,
            ),
        ]);

        tagList = Array.isArray(tags)
            ? tags.map((tag) => tag.name).filter(Boolean)
            : [];
        countryList = Array.isArray(countries)
            ? countries
                  .map((country) => ({
                      code: String(country.iso_3166_1 || "").toUpperCase(),
                      name: country.name,
                  }))
                  .filter((country) => country.code)
            : [];
    }

    fillFacets(tagList, countryList);
    state.rb.facets = true;
    try {
        localStorage.setItem(
            RB_FACET_KEY,
            JSON.stringify({
                t: Date.now(),
                tags: tagList,
                countries: countryList,
            }),
        );
    } catch {
        /* ignore */
    }
}

function fillFacets(tags, countries) {
    const tagOpts = tags.map((name) => ({ value: name, label: name }));
    if (state.rbTag && !tagOpts.some((o) => o.value === state.rbTag)) {
        tagOpts.unshift({ value: state.rbTag, label: state.rbTag });
    }
    const countryOpts = countries.map((c) => ({
        value: c.code,
        label: c.name,
    }));
    if (
        state.rbCountry &&
        !countryOpts.some((o) => o.value === state.rbCountry)
    ) {
        countryOpts.unshift({ value: state.rbCountry, label: state.rbCountry });
    }
    fillSelect(el.rbTag, tagOpts, state.rbTag);
    fillSelect(el.rbCountry, countryOpts, state.rbCountry);
}

function fillSelect(select, options, selected = "") {
    const placeholder = select.querySelector("option");
    select.replaceChildren(
        placeholder,
        ...options.map((option) => {
            const node = document.createElement("option");
            node.value = option.value;
            node.textContent = option.label;
            return node;
        }),
    );
    select.value = selected;
}

function reloadCurrent() {
    if (state.source === "radiobrowser") void loadRb();
    else if (state.source === "favorites") {
        render();
        resolveAll(state.favorites);
        void consumePendingPlay();
    } else if (state.source === "history") {
        render();
        resolveAll(state.history);
        void consumePendingPlay();
    } else void loadChannels();
}

/* ------------------------------------------- resolving --- */

async function resolvePls(plsUrl) {
    try {
        const response = await fetchWithRetry(plsUrl, {
            retries: 1,
            timeout: 12_000,
        });
        const body = await response.text();
        const match = /^file1\s*=\s*(.+)$/im.exec(body);
        return match ? match[1].trim() : null;
    } catch {
        return null;
    }
}

function resolveAll(list = state.channels) {
    const generation = ++state.resolve.generation;
    const kind = state.kind;
    const targets = list.filter((ch) => ch.pls && ch.pls[kind]);
    const pending = targets.filter(
        (ch) => !state.streams.has(streamKey(kind, ch.pls[kind])),
    );

    state.resolve.done = targets.length - pending.length;
    state.resolve.total = targets.length;
    state.resolve.active = pending.length > 0;

    paintResolveProgress();
    if (!state.resolve.active) {
        syncStatus();
        return;
    }

    setStatus(`Резолв потоков 0/${pending.length}…`, "is-busy");
    let cursor = 0;

    const worker = async () => {
        while (generation === state.resolve.generation) {
            const index = cursor;
            cursor += 1;
            if (index >= pending.length) return;
            const channel = pending[index];
            const url = await resolvePls(channel.pls[kind]);
            if (generation !== state.resolve.generation) return;
            if (url) state.streams.set(streamKey(kind, channel.pls[kind]), url);
            state.resolve.done += 1;
            saveCache();
            paintResolveProgress();
            if (state.resolve.done >= state.resolve.total) {
                state.resolve.active = false;
                syncStatus();
                updateButtons();
            }
        }
    };

    updateButtons();
    void Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

function paintResolveProgress() {
    const { done, total } = state.resolve;
    if (state.resolve.active && viewResolvesStreams()) {
        setStatus(`Резолв потоков ${done}/${total}…`, "is-busy");
    }
    updateStreamStat();
}

/* ------------------------------------------------ render --- */

function skeletons(count) {
    return Array.from(
        { length: count },
        () => `
    <div class="card card--skeleton" aria-hidden="true">
      <span class="skel skel--num"></span>
      <div class="card__name">
        <span class="card__thumb skel skel--thumb"></span>
        <span class="skel skel--title"></span>
      </div>
      <span class="skel skel--genre"></span>
      <span class="skel skel--now"></span>
      <span class="skel skel--listeners"></span>
    </div>`,
    ).join("");
}

const SORTERS = {
    title: (a, b) => a.title.localeCompare(b.title, "ru"),
    genre: (a, b) =>
        a.genre.localeCompare(b.genre, "ru") ||
        a.title.localeCompare(b.title, "ru"),
    now: (a, b) => {
        if (state.source === "history") {
            return (
                (a.playedAt || 0) - (b.playedAt || 0) ||
                a.title.localeCompare(b.title, "ru")
            );
        }
        return (
            String(a.lastPlaying ?? "").localeCompare(
                String(b.lastPlaying ?? ""),
                "ru",
            ) || a.title.localeCompare(b.title, "ru")
        );
    },
    listeners: (a, b) =>
        a.listeners - b.listeners || a.title.localeCompare(b.title, "ru"),
};

const byListeners = (a, b) =>
    b.listeners - a.listeners || a.title.localeCompare(b.title, "ru");

function visibleChannels() {
    let list = currentList();
    const query = state.query.trim().toLowerCase();

    if (state.source === "somafm") {
        list = list.filter((ch) => ch.pls[state.kind]);
        if (query) {
            list = list.filter((ch) =>
                `${ch.title} ${ch.genre} ${ch.description}`
                    .toLowerCase()
                    .includes(query),
            );
        }

        if (state.limit > 0) {
            list = [...list].sort(byListeners).slice(0, state.limit);
        }
    } else if (state.source === "favorites") {
        if (query) {
            list = list.filter((ch) =>
                `${ch.title} ${ch.genre} ${ch.description}`
                    .toLowerCase()
                    .includes(query),
            );
        }
    } else if (state.source === "history") {
        if (query) {
            list = list.filter((ch) =>
                `${ch.title} ${ch.genre} ${ch.description} ${ch.lastTrack || ""}`
                    .toLowerCase()
                    .includes(query),
            );
        }
    }

    const { key, dir } = state.sort;
    const cmp = SORTERS[key] ?? SORTERS.listeners;
    const sign = dir === "desc" ? -1 : 1;
    return [...list].sort((a, b) => sign * cmp(a, b));
}

const qualityStatText = () => {
    if (state.source === "somafm") return KINDS[state.kind].short;
    if (state.source === "favorites" || state.source === "history")
        return "микс";
    return "онлайн";
};

function render() {
    const list = visibleChannels();
    const total = currentList().length;
    el.grid.innerHTML = list
        .map((channel, index) => cardHtml(channel, index))
        .join("");
    armLogos(el.grid);
    const isEmpty = list.length === 0 && !state.loading && !state.error;
    el.emptyBox.hidden = !isEmpty;
    if (isEmpty) {
        const noQuery = !state.query.trim();
        const historyEmpty = state.source === "history" && noQuery;
        const favEmpty = state.source === "favorites" && noQuery;
        el.emptyTitle.textContent = historyEmpty
            ? "История прослушивания пуста."
            : favEmpty
              ? "В любимом пока пусто."
              : "Ничего не найдено.";
        el.emptyHint.textContent = historyEmpty
            ? "Включайте станции — они будут автоматически сохраняться здесь."
            : favEmpty
              ? "Отмечайте станции звёздочкой — они появятся здесь."
              : "Измените запрос или сбросьте фильтры.";
    }
    el.count.textContent = state.loading
        ? "загрузка…"
        : `${list.length} из ${total}`;
    el.stats.channels.textContent = String(total || "—");
    el.stats.quality.textContent = qualityStatText();
    updateStreamStat();
    updateButtons(list.length);
    syncStatus();
    paintSortHeaders();
    syncVibeChips();
}

function paintSortHeaders() {
    const dirWord = state.sort.dir === "asc" ? "по возрастанию" : "по убыванию";
    const labels = SOURCES[state.source].sortLabels;
    for (const btn of el.tablehead.querySelectorAll("button.th[data-sort]")) {
        const active = btn.dataset.sort === state.sort.key;
        btn.setAttribute("aria-pressed", String(active));
        if (active) btn.dataset.dir = state.sort.dir;
        else delete btn.dataset.dir;
        btn.setAttribute(
            "aria-label",
            active
                ? `Сортировка по ${labels[state.sort.key]}: ${dirWord}`
                : `Сортировать по ${labels[btn.dataset.sort]}`,
        );
    }
}

function setSort(key) {
    if (state.sort.key === key) {
        state.sort.dir = state.sort.dir === "asc" ? "desc" : "asc";
    } else {
        state.sort = { key, dir: key === "listeners" ? "desc" : "asc" };
    }
    render();
    updatePlayButtons();
}

function syncStatus() {
    const resolving = viewResolvesStreams() && state.resolve.active;
    if (state.loading || state.error || resolving) return;
    setStatus("", "is-ok");
}

/* ------------------------------------------- vibe chips --- */

function syncVibeChips() {
    if (!el.vibes) return;
    const isRb = state.source === "radiobrowser";
    const activeVal = (isRb ? state.rbTag : state.query).trim().toLowerCase();
    for (const btn of el.vibes.querySelectorAll("button.vibe")) {
        const match = isRb ? btn.dataset.tag : btn.dataset.soma;
        btn.setAttribute("aria-pressed", String(Boolean(activeVal) && activeVal === match));
    }
}

function toggleVibe(btn) {
    if (state.source === "radiobrowser") {
        const next = state.rbTag.toLowerCase() === btn.dataset.tag ? "" : btn.dataset.tag;
        state.rbTag = next;
        el.rbTag.value = next;
        syncVibeChips();
        syncUrlAndTitle();
        rbApplyLocalOrLoad();
        return;
    }
    const word = btn.dataset.soma || btn.dataset.tag;
    const next = state.query.trim().toLowerCase() === word ? "" : word;
    state.query = next;
    el.search.value = next;
    syncUrlAndTitle(true);
    render();
    updatePlayButtons();
}

/* ----------------------------------------------- sources --- */

function applySourceChrome() {
    const meta = SOURCES[state.source];
    el.pageTitle.textContent = computeHeading();
    el.search.placeholder = meta.searchPlaceholder;
    el.somafmControls.hidden = state.source !== "somafm";
    el.rbControls.hidden = state.source !== "radiobrowser";
    el.historyControls.hidden = state.source !== "history";
    el.rbFilters.hidden = state.source !== "radiobrowser";

    const input = el.sources.querySelector(`input[value="${state.source}"]`);
    if (input) input.checked = true;

    for (const btn of el.tablehead.querySelectorAll("button.th[data-sort]")) {
        const label = meta.cols[btn.dataset.sort];
        if (label && btn.firstChild) btn.firstChild.textContent = label;
    }

    updateStats();
    updateButtons();
    updatePlayerFormat();
    syncVibeChips();
}

function selectSource(source) {
    if (!SOURCES[source] || state.source === source) return;
    if (state.source === "history" && source !== "history") {
        state.sort = state.lastNonHistorySort ?? {
            key: "listeners",
            dir: "desc",
        };
        state.lastNonHistorySort = null;
    } else if (state.source !== "history" && source === "history") {
        state.lastNonHistorySort = { ...state.sort };
        state.sort = { key: "now", dir: "desc" };
    }
    state.source = source;
    localStorage.setItem(SOURCE_KEY, source);
    state.error = null;
    applySourceChrome();
    syncUrlAndTitle();

    if (source === "somafm") {
        if (state.channels.length === 0) {
            void loadChannels();
            return;
        }
        state.loading = false;
        render();
        updateButtons();
        resolveAll();
        return;
    }

    if (source === "favorites") {
        state.loading = false;
        render();
        updateButtons();
        resolveAll(state.favorites);
        return;
    }

    if (source === "history") {
        state.loading = false;
        render();
        updateButtons();
        resolveAll(state.history);
        return;
    }

    if (state.rb.snapshotLoaded) {
        rbApplyLocalOrLoad();
        return;
    }

    if (state.rb.stations.length && state.rb.key === rbKey()) {
        state.loading = false;
        render();
        updateButtons();
        return;
    }
    void loadRb();
}

function cardHtml(ch, index) {
    const meta = SOURCES[ch.source] ?? SOURCES.somafm;
    const isCurrent = state.currentId === ch.id;
    const isLive = isCurrent && state.playing;
    const isFav = isFavorite(ch.id);
    const logo = ch.image
        ? `<img class="card__logo" data-logo src="${esc(ch.image)}" alt="" width="56" height="56" loading="lazy" data-letter="${esc(ch.title.slice(0, 1))}">`
        : `<span class="card__initial" aria-hidden="true">${esc(ch.title.slice(0, 1))}</span>`;
    const nowText =
        state.source === "history"
            ? historyNowText(ch)
            : ch.lastPlaying
              ? ch.lastPlaying
              : "—";
    const now = esc(nowText);
    const listeners = Number(ch.listeners || 0);

    const info =
        ch.source === "radiobrowser"
            ? `<button type="button" class="card__info" data-info aria-label="Подробнее о станции ${esc(ch.title)}">
         <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.2v3.5M8 5.1v.05" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
       </button>`
            : "";

    const fav = `<button type="button" class="card__fav" data-fav aria-pressed="${isFav}" aria-label="${isFav ? "Убрать из любимого" : "Добавить в любимое"}: ${esc(ch.title)}" title="${isFav ? "Убрать из любимого" : "В любимое"}">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.6l1.9 3.85 4.25.62-3.07 3 .72 4.23L8 11.3l-3.8 2 .72-4.23-3.07-3 4.25-.62z"/></svg>
    </button>`;

    return `
    <div class="card${isCurrent ? " is-playing" : ""}${isLive ? " is-live" : ""}" data-id="${esc(ch.id)}">
      <div class="card__actions">${fav}${info}</div>
      <div class="card__main" tabindex="0" role="button" aria-pressed="${isLive}" aria-label="${isLive ? "Пауза" : "Слушать"} ${esc(ch.title)}">
        <span class="card__num" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>
        <span class="card__eq" aria-hidden="true"><i></i><i></i><i></i></span>
        <div class="card__name">
          <div class="card__thumb">${logo}<span class="card__play" aria-hidden="true">
            <svg class="i-play" viewBox="0 0 16 16"><path d="M5 3.2v9.6L13 8z"/></svg>
            <svg class="i-pause" viewBox="0 0 16 16"><path d="M4.5 3h2.6v10H4.5zM8.9 3h2.6v10H8.9z"/></svg>
          </span></div>
          <h2 class="card__title">${esc(ch.title)}</h2>
        </div>
        <span class="card__genre" title="${esc(ch.description || ch.genre)}">${esc(ch.genre)}</span>
        <span class="card__now"${state.source === "history" ? ` title="${esc(nowText)}"` : ""}>${now}</span>
        <span class="card__listeners" title="${esc(meta.listenersTitle)}">${listeners}</span>
      </div>
    </div>`;
}

function armLogos(root) {
    root.querySelectorAll("img.card__logo").forEach((img) => {
        img.addEventListener(
            "error",
            () => {
                const span = document.createElement("span");
                span.className = "card__initial";
                span.textContent = img.dataset.letter || "◉";
                img.replaceWith(span);
            },
            { once: true },
        );
    });
}

/* ---------------------------------------- station detail --- */

async function copyText(text, okMessage) {
    try {
        await navigator.clipboard.writeText(text);
        toast(okMessage);
        return true;
    } catch {
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand("copy");
        area.remove();
        toast(ok ? okMessage : "Копирование не поддерживается браузером", !ok);
        return ok;
    }
}

let stationDetailsId = null;

function openStationDetails(id) {
    const channel = byId(id);
    if (!channel || channel.source !== "radiobrowser") return;
    stationDetailsId = id;

    el.station.title.textContent = channel.title;
    el.station.meta.textContent =
        channel.genre && channel.genre !== "—"
            ? channel.genre
            : channel.country || "Радиостанция";

    if (channel.image) {
        el.station.logo.hidden = false;
        el.station.fallback.hidden = true;
        el.station.logo.src = channel.image;
        el.station.logo.alt = channel.title;
        el.station.logo.onerror = () => {
            el.station.logo.hidden = true;
            el.station.fallback.hidden = false;
        };
    } else {
        el.station.logo.hidden = true;
        el.station.fallback.hidden = false;
    }

    const rows = [];
    if (channel.description)
        rows.push(detailRow("Теги", esc(channel.description)));
    const geo = [channel.country, channel.state].filter(Boolean).join(", ");
    if (geo) rows.push(detailRow("Страна", esc(geo)));
    if (channel.language) rows.push(detailRow("Язык", esc(channel.language)));
    const format = [
        channel.codec,
        channel.bitrate ? `${channel.bitrate} kbps` : "",
        channel.hls ? "HLS" : "",
    ]
        .filter(Boolean)
        .join(" · ");
    if (format) rows.push(detailRow("Формат", esc(format)));
    rows.push(detailRow("Голоса", esc(fmtNum(channel.listeners))));
    if (channel.clickcount) {
        const trend = channel.clicktrend
            ? ` · тренд ${fmtNum(Math.abs(channel.clicktrend))}${channel.clicktrend < 0 ? "↓" : "↑"}`
            : "";
        rows.push(
            detailRow(
                "Прослушиваний",
                esc(`${fmtNum(channel.clickcount)}${trend}`),
            ),
        );
    }
    rows.push(
        detailRow(
            "Проверка",
            esc(fmtChecked(channel.checkedAt, channel.checkedOk)),
        ),
    );
    el.station.rows.innerHTML = rows.join("");

    if (channel.homepage) {
        el.station.homepage.href = channel.homepage;
        el.station.homepage.hidden = false;
    } else {
        el.station.homepage.hidden = true;
    }

    paintDetailFav(channel);
    el.station.dialog.showModal();
}

function closeStationDetails() {
    if (el.station.dialog.open) el.station.dialog.close();
}

function updateButtons(listLength = visibleChannels().length) {
    const resolving = viewResolvesStreams() && state.resolve.active;
    const ready =
        !state.loading && !state.error && !resolving && listLength > 0;
    el.download.disabled = !ready;
    el.copy.disabled = !ready;
    el.downloadLabel.textContent = resolving
        ? `Резолв потоков… (${state.resolve.done}/${state.resolve.total})`
        : state.loading
          ? `Скачать ${SOURCES[state.source].file}`
          : `Скачать ${SOURCES[state.source].file} (${listLength})`;
    if (el.deck.random) {
        el.deck.random.disabled = currentList().length === 0 && !state.loading;
    }
    el.clearHistory.disabled = state.history.length === 0;
}

function updateStreamStat() {
    if (state.source === "radiobrowser") {
        el.stats.streams.textContent = String(state.rb.stations.length || "—");
        return;
    }
    if (state.source === "favorites") {
        const total = state.favorites.length;
        const ready = state.favorites.filter(streamReadyFor).length;
        el.stats.streams.textContent = total ? `${ready}/${total}` : "—";
        return;
    }
    if (state.source === "history") {
        const total = state.history.length;
        const ready = state.history.filter(streamReadyFor).length;
        el.stats.streams.textContent = total ? `${ready}/${total}` : "—";
        return;
    }
    const total = state.channels.filter((ch) => ch.pls[state.kind]).length;
    const ready = state.channels.filter(
        (ch) =>
            ch.pls[state.kind] &&
            state.streams.has(streamKey(state.kind, ch.pls[state.kind])),
    ).length;
    el.stats.streams.textContent = `${ready}/${total}`;
}

function setStatus(text, modifier) {
    el.statusLine.textContent = text;
    el.statusLine.classList.toggle("is-busy", modifier === "is-busy");
    el.statusLine.classList.toggle("is-ok", modifier === "is-ok");
}

const updateStats = () => {
    el.stats.root.setAttribute("aria-busy", String(state.loading));
    el.stats.channels.textContent = String(currentList().length || "—");
    el.stats.quality.textContent = qualityStatText();
    updateStreamStat();
};

/* ------------------------------------------- OLED scopes --- */

const scopeState = {
    raf: 0,
    lastTs: 0,
    deckBars: new Float32Array(20),
    deckPeaks: new Float32Array(20),
    zenBars: new Float32Array(32),
    zenPeaks: new Float32Array(32),
    spectrum: new Float32Array(32),
};

function drawScopeCanvas(canvas, bars, peaks, dt, mode, vol, spectrum) {
    if (!canvas) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || Number(canvas.getAttribute("width")) || 160;
    const h = canvas.clientHeight || Number(canvas.getAttribute("height")) || 44;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return false;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const n = bars.length;
    const padX = 6;
    const padY = 5;
    const innerW = w - padX * 2;
    const innerH = h - padY * 2;
    const gap = 2;
    const barW = Math.max(2, (innerW - gap * (n - 1)) / n);
    const t = performance.now() * 0.001;
    let moving = false;

    for (let i = 0; i < n; i++) {
        let target = 0.06;
        if (mode === "live") {
            const gain = el.audio.muted ? 0.16 : 0.35 + vol * 0.65;
            const wave =
                0.48 +
                0.28 * Math.sin(t * 5.2 + i * 0.62) +
                0.18 * Math.cos(t * 8.7 - i * 1.1) +
                0.12 * Math.sin(t * 13.4 + i * 2.3);
            const tilt = 1 - Math.abs(i / (n - 1) - 0.38) * 0.42;
            target = Math.min(0.96, Math.max(0.12, wave * tilt * gain));
            moving = true;
        } else if (mode === "buffering") {
            const scan = ((t * 1.4) % 1) * (n - 1);
            const dist = Math.abs(i - scan);
            target = Math.max(0.08, 0.72 * Math.exp(-dist * dist * 0.25));
            moving = true;
        } else if (mode === "noise") {
            const index = spectrum?.length
                ? Math.min(spectrum.length - 1, Math.floor((i / n) * spectrum.length))
                : 0;
            // Без искусственного пола: при mute/тишине столбики плавно уходят в ноль.
            target = spectrum ? spectrum[index] : 0;
            moving = true;
        }

        const speed = target > bars[i] ? 16 : 6.5;
        bars[i] += (target - bars[i]) * Math.min(1, dt * speed);
        if (Math.abs(target - bars[i]) > 0.01) moving = true;

        if (bars[i] >= peaks[i]) {
            peaks[i] = bars[i];
        } else {
            peaks[i] = Math.max(bars[i], peaks[i] - dt * 0.42);
            if (peaks[i] > bars[i] + 0.015) moving = true;
        }

        const x = padX + i * (barW + gap);
        const bh = Math.max(2, bars[i] * innerH);
        const y = h - padY - bh;

        ctx.fillStyle = mode === "buffering" ? "#f5b942" : "#c9f24b";
        ctx.globalAlpha = mode === "idle" || mode === "paused" ? 0.28 : 0.9;
        ctx.fillRect(x, y, barW, bh);

        if (mode === "live" || peaks[i] > 0.14) {
            const py = h - padY - peaks[i] * innerH - 2;
            ctx.fillStyle = "#ecfb9f";
            ctx.globalAlpha = mode === "live" ? 0.95 : 0.35;
            ctx.fillRect(x, Math.max(2, py), barW, 1.5);
        }
    }

    ctx.restore();
    return moving;
}

function tickScopes(now) {
    const dt = scopeState.lastTs ? Math.min(0.05, (now - scopeState.lastTs) / 1000) : 0.016;
    scopeState.lastTs = now;

    const noiseSolo =
        state.noise.active &&
        !reducedMotion() &&
        state.streamStatus !== "live" &&
        state.streamStatus !== "buffering";
    const mode = reducedMotion()
        ? state.playing
            ? "paused"
            : "idle"
        : noiseSolo
          ? "noise"
          : state.streamStatus;
    const vol = state.userVolume;
    const spectrum =
        noiseSolo && window.NoiseEngine
            ? window.NoiseEngine.getSpectrum(scopeState.spectrum)
            : null;

    const m1 = drawScopeCanvas(
        el.deck.scope,
        scopeState.deckBars,
        scopeState.deckPeaks,
        dt,
        mode,
        vol,
        spectrum,
    );
    const m2 = el.zen.dialog.open
        ? drawScopeCanvas(
              el.zen.scope,
              scopeState.zenBars,
              scopeState.zenPeaks,
              dt,
              mode,
              vol,
              spectrum,
          )
        : false;

    if ((m1 || m2) && !reducedMotion()) {
        scopeState.raf = requestAnimationFrame(tickScopes);
    } else {
        scopeState.raf = 0;
        scopeState.lastTs = 0;
    }
}

function wakeScopes() {
    if (scopeState.raf) return;
    scopeState.lastTs = 0;
    scopeState.raf = requestAnimationFrame(tickScopes);
}

/* --------------------------------------- deck, zen, sleep --- */

function streamStatusLabel() {
    if (state.noise.active && !state.currentId) return "ЭФИРНЫЙ ФОН";
    const next = state.streamStatus;
    return next === "live"
        ? "В ЭФИРЕ"
        : next === "buffering"
          ? "ПОДКЛЮЧЕНИЕ"
          : next === "paused"
            ? "ПАУЗА"
            : "ОЖИДАНИЕ";
}

function setStreamStatus(next) {
    state.streamStatus = next;
    document.body.dataset.stream = next;
    const shown = streamStatusLabel();
    if (el.deck.status) el.deck.status.textContent = shown;
    if (el.zen.status) el.zen.status.textContent = shown;
    wakeScopes();
}

function paintLogoPair(imgEl, fallbackEl, src) {
    fallbackEl.hidden = Boolean(src);
    imgEl.hidden = !src;
    if (src) {
        imgEl.src = src;
        imgEl.alt = "";
        imgEl.onerror = () => {
            imgEl.hidden = true;
            fallbackEl.hidden = false;
        };
    }
}

function syncDeckAndZen() {
    const channel = state.currentId ? byId(state.currentId) : null;
    const track = currentTrackText();
    const fmt = channel ? channelFormat(channel) : "—";

    el.deck.root.classList.toggle("is-active", Boolean(channel));
    el.deck.format.textContent = fmt;
    el.deck.timer.hidden = !channel;
    el.deck.timer.textContent = fmtDuration(state.airSeconds);
    el.deck.share.hidden = !channel;
    el.deck.zen.hidden = !channel;
    el.player.zen.disabled = !channel;
    document.body.classList.toggle("is-noise-solo", state.noise.active && !channel);

    if (!channel) {
        paintLogoPair(el.deck.logo, el.deck.fallback, "");
        el.deck.title.textContent = "Приёмник готов к работе";
        el.deck.desc.textContent =
            "Выберите станцию из каталога ниже или поймайте случайную волну";
        el.deck.status.textContent = streamStatusLabel();
        if (state.noise.active) {
            el.deck.title.textContent = NOISE_LABELS[state.noise.type];
            el.deck.desc.textContent =
                "Автономный режим · можно сочетать с любой станцией";
        }
        el.deck.trackRow.hidden = true;
        el.deck.recent.hidden = true;
        return;
    }

    paintLogoPair(el.deck.logo, el.deck.fallback, channel.image);
    el.deck.title.textContent = channel.title;
    el.deck.desc.textContent =
        channel.description || channel.lastPlaying || channel.genre || "Интернет-радио";

    if (track) {
        el.deck.trackRow.hidden = false;
        el.deck.trackText.textContent = track;
        el.deck.find.hidden = false;
        el.deck.find.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(track)}`;
    } else {
        el.deck.trackRow.hidden = true;
        el.deck.find.hidden = true;
    }

    const recentList = Array.isArray(state.now?.recent) ? state.now.recent : [];
    if (recentList.length > 0) {
        el.deck.recent.hidden = false;
        el.deck.recent.innerHTML =
            `<span class="deck__recent-label">Ранее:</span>` +
            recentList
                .map((song) => {
                    const line = `${song.artist} — ${song.title}`;
                    return `<button type="button" class="deck__recent-item" data-copy-track="${esc(line)}" title="Нажмите, чтобы скопировать: ${esc(line)}">${esc(line)}</button>`;
                })
                .join("");
    } else {
        el.deck.recent.hidden = true;
        el.deck.recent.innerHTML = "";
    }

    // Zen view sync
    paintLogoPair(el.zen.logo, el.zen.fallback, channel.image);
    el.zen.title.textContent = channel.title;
    el.zen.desc.textContent =
        channel.description || channel.genre || SOURCES[channel.source]?.label || "";
    el.zen.format.textContent = fmt;
    el.zen.timer.textContent = fmtDuration(state.airSeconds);
    el.zen.track.textContent = track || "Прямой эфир";
    const isFav = isFavorite(channel.id);
    el.zen.fav.setAttribute("aria-pressed", String(isFav));
}

function updateZenClock() {
    if (!el.zen.clock) return;
    el.zen.clock.textContent = new Date().toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
    });
}

function openZen() {
    if (!state.currentId) return;
    updateZenClock();
    syncDeckAndZen();
    if (!el.zen.dialog.open) el.zen.dialog.showModal();
    wakeScopes();
}

function closeZen() {
    if (el.zen.dialog.open) el.zen.dialog.close();
}

function cycleSleepTimer() {
    const idx = SLEEP_STEPS.indexOf(state.sleepTotalMin);
    const nextMin = SLEEP_STEPS[(idx + 1) % SLEEP_STEPS.length];
    state.sleepTotalMin = nextMin;
    state.sleepRemaining = nextMin * 60;

    if (nextMin === 0) {
        el.audio.volume = state.userVolume;
        syncNoiseGain();
        el.player.sleepBtn.setAttribute("aria-pressed", "false");
        el.player.sleepLabel.hidden = true;
        toast("Таймер сна отключён");
    } else {
        el.player.sleepBtn.setAttribute("aria-pressed", "true");
        el.player.sleepLabel.hidden = false;
        el.player.sleepLabel.textContent = fmtDuration(state.sleepRemaining);
        toast(`Таймер сна: ${nextMin} мин`);
    }
}

setInterval(() => {
    if (state.playing && state.currentId) {
        state.airSeconds += 1;
        const formatted = fmtDuration(state.airSeconds);
        el.deck.timer.textContent = formatted;
        if (el.zen.dialog.open) el.zen.timer.textContent = formatted;
    }

    if (el.zen.dialog.open) updateZenClock();

    if (state.sleepRemaining > 0) {
        state.sleepRemaining -= 1;
        el.player.sleepLabel.textContent = fmtDuration(state.sleepRemaining);

        if (state.sleepRemaining <= 10 && state.sleepRemaining > 0) {
            el.audio.volume = Math.max(0, state.userVolume * (state.sleepRemaining / 10));
            syncNoiseGain();
        }

        if (state.sleepRemaining <= 0) {
            state.sleepTotalMin = 0;
            el.audio.pause();
            stopNoise();
            el.audio.volume = state.userVolume;
            syncNoiseGain();
            el.player.sleepBtn.setAttribute("aria-pressed", "false");
            el.player.sleepLabel.hidden = true;
            toast("Таймер сна завершён");
        }
    }
}, 1000);

/* -------------------------------------------- эфирный фон --- */

const NOISE_LABELS = {
    pink: "Розовый шум",
    brown: "Коричневый шум",
    white: "Белый шум",
    surf: "Прибой",
    womb: "Сердцебиение в утробе",
};

function noiseToneText(tone) {
    const freq = 220 * Math.pow(12000 / 220, Math.min(1, Math.max(0, tone)));
    return freq >= 1000 ? `${(freq / 1000).toFixed(1)} кГц` : `${Math.round(freq)} Гц`;
}

function loadNoisePrefs() {
    try {
        const raw = JSON.parse(localStorage.getItem(NOISE_KEY) || "null");
        if (!raw || typeof raw !== "object") return;
        if (NOISE_LABELS[raw.type]) state.noise.type = raw.type;
        if (Number.isFinite(raw.volume)) {
            state.noise.volume = Math.min(1, Math.max(0, raw.volume));
        }
        if (Number.isFinite(raw.tone)) {
            state.noise.tone = Math.min(1, Math.max(0, raw.tone));
        }
        if (Number.isFinite(raw.bpm)) {
            state.noise.bpm = Math.min(120, Math.max(50, Math.round(raw.bpm)));
        }
    } catch {
        /* ignore */
    }
}

function saveNoisePrefs() {
    try {
        localStorage.setItem(
            NOISE_KEY,
            JSON.stringify({
                type: state.noise.type,
                volume: state.noise.volume,
                tone: state.noise.tone,
                bpm: state.noise.bpm,
            }),
        );
    } catch {
        /* ignore */
    }
}

function noiseMasterFactor() {
    // Фон не зависит от громкости радио; гаснет только в конце таймера сна.
    if (state.sleepRemaining > 0 && state.sleepRemaining <= 10) {
        return state.sleepRemaining / 10;
    }
    return 1;
}

function syncNoiseGain() {
    const engine = window.NoiseEngine;
    if (!engine) return;
    engine.setVolume(state.noise.volume);
    engine.setMaster(noiseMasterFactor());
    engine.setTone(state.noise.tone);
}

function syncNoiseUi() {
    const active = state.noise.active;
    el.player.noiseBtn.setAttribute("aria-pressed", String(active));
    el.player.noiseBadge.textContent = active ? "АКТИВЕН" : "ВЫКЛ";
    el.player.noiseBadge.classList.toggle("is-on", active);
    for (const btn of el.player.noiseModes.querySelectorAll("button[data-noise]")) {
        const mode = btn.dataset.noise;
        const on = mode === "off" ? !active : active && mode === state.noise.type;
        btn.setAttribute("aria-pressed", String(on));
    }
    el.player.noiseVolume.value = String(Math.round(state.noise.volume * 100));
    el.player.noiseVolumeVal.textContent = `${Math.round(state.noise.volume * 100)}%`;
    el.player.noiseTone.value = String(Math.round(state.noise.tone * 100));
    el.player.noiseToneVal.textContent = noiseToneText(state.noise.tone);
    el.player.noiseBpmRow.hidden = !(active && state.noise.type === "womb");
    el.player.noiseBpm.value = String(state.noise.bpm);
    el.player.noiseBpmVal.textContent = `${state.noise.bpm} BPM`;
    document.body.classList.toggle("is-noise", active);
}

function setNoisePopover(open) {
    el.player.noisePopover.hidden = !open;
    el.player.noiseBtn.setAttribute("aria-expanded", String(open));
}

function startNoise(kind = state.noise.type) {
    const nextType = NOISE_LABELS[kind] ? kind : "pink";
    const engine = window.NoiseEngine;
    if (!engine || !engine.start(nextType, state.noise.bpm)) {
        toast("Генератор шума недоступен в этом браузере", true);
        return;
    }
    state.noise.type = nextType;
    state.noise.active = true;
    if (state.noise.volume <= 0) state.noise.volume = 0.35;
    syncNoiseGain();
    syncNoiseUi();
    syncDeckAndZen();
    wakeScopes();
    saveNoisePrefs();
}

function stopNoise() {
    window.NoiseEngine?.stop();
    state.noise.active = false;
    syncNoiseUi();
    syncDeckAndZen();
    wakeScopes();
}

function setNoiseMode(mode) {
    if (mode === "off") {
        if (state.noise.active) stopNoise();
        return;
    }
    startNoise(mode);
}

function toggleNoise() {
    if (state.noise.active) {
        stopNoise();
        toast("Эфирный фон выключен");
        return;
    }
    startNoise(state.noise.type);
    if (state.noise.active) {
        toast(`Эфирный фон: ${NOISE_LABELS[state.noise.type]}`);
    }
}

/* ------------------------------------------------ player --- */

const byId = (id) =>
    state.channels.find((ch) => ch.id === id) ??
    state.rb.stations.find((ch) => ch.id === id) ??
    state.rb.snapshot?.find((ch) => ch.id === id) ??
    state.favorites.find((ch) => ch.id === id) ??
    state.history.find((ch) => ch.id === id) ??
    null;

async function ensureStream(channel) {
    if (channel.source === "radiobrowser") {
        return channel.stream ? { url: channel.stream, kind: "rb" } : null;
    }

    const order = [
        state.kind,
        ...KIND_ORDER.filter((key) => key !== state.kind),
    ];
    for (const kind of order) {
        const pls = channel.pls[kind];
        if (!pls) continue;
        const key = streamKey(kind, pls);
        const cached = state.streams.get(key);
        if (cached) return { url: cached, kind };
        const resolved = await resolvePls(pls);
        if (resolved) {
            state.streams.set(key, resolved);
            saveCache();
            return { url: resolved, kind };
        }
    }
    return null;
}

async function changeQuality(newKind) {
    if (state.source !== "somafm" || !KINDS[newKind] || state.kind === newKind)
        return;
    state.kind = newKind;
    localStorage.setItem(KIND_KEY, state.kind);

    const kindInput = el.kinds.querySelector(`input[value="${state.kind}"]`);
    if (kindInput) kindInput.checked = true;

    updatePlayerFormat();
    syncUrlAndTitle(true);
    syncDeckAndZen();

    updateStats();
    render();
    resolveAll();

    if (state.currentId) {
        const channel = byId(state.currentId);
        if (channel) {
            setPlayerNow("Смена качества потока…");
            setStreamStatus("buffering");
            const stream = await ensureStream(channel);
            if (stream && state.currentId === channel.id) {
                const wasPlaying = state.playing || !el.audio.paused;
                el.audio.src = stream.url;
                if (wasPlaying) {
                    try {
                        await el.audio.play();
                    } catch {
                        /* ignore */
                    }
                }
                refreshNowPlaying();
                toast(`Качество изменено: ${KINDS[state.kind].label}`);
            }
        }
    }
}

function trackRbClick(channel) {
    if (channel.source !== "radiobrowser" || !channel.uuid) return;
    const base = preferredRbBase();
    if (!base) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    fetch(`${base}/json/url/${encodeURIComponent(channel.uuid)}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
    })
        .catch(() => {})
        .finally(() => clearTimeout(timer));
}

async function playChannel(id, { silentAutoplay = false } = {}) {
    const channel = byId(id);
    if (!channel) return;

    if (state.currentId === id && el.audio.src && !silentAutoplay) {
        togglePlayback();
        return;
    }

    if (state.currentId !== id) historyRecordedId = null;

    if (activeSessionId !== id) {
        state.airSeconds = 0;
        activeSessionId = id;
    }

    state.currentId = id;
    state.now = null;
    failedAttempts = 0;
    paintPlayerStation(channel);
    updatePlayButtons();
    setPlayerNow("Подключение к потоку…");
    setStreamStatus("buffering");
    syncDeckAndZen();

    const stream = await ensureStream(channel);
    if (!stream) {
        toast("Не удалось получить ссылку на поток", true);
        state.currentId = null;
        setStreamStatus("idle");
        syncDeckAndZen();
        updatePlayButtons();
        return;
    }
    if (state.currentId !== id) return;

    el.audio.src = stream.url;
    trackRbClick(channel);
    try {
        await el.audio.play();
    } catch (err) {
        if (err?.name !== "AbortError") {
            state.playing = false;
            setStreamStatus("paused");
            updatePlayButtons();
            setPlayerNow("Нажмите ▶ для запуска");
            if (!silentAutoplay) {
                toast(
                    err?.name === "NotAllowedError"
                        ? "Браузер запретил автозапуск — нажмите «Слушать» ещё раз"
                        : "Не удалось начать воспроизведение",
                    true,
                );
            }
        }
    }
    refreshNowPlaying();
}

function tuneRandom() {
    clearTimeout(tuningTimer);
    let pool = visibleChannels();
    if (pool.length === 0) pool = currentList();
    if (pool.length === 0) return;

    const candidates =
        pool.length > 1 ? pool.filter((ch) => ch.id !== state.currentId) : pool;
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    if (!picked) return;

    if (reducedMotion()) {
        void playChannel(picked.id);
        return;
    }

    setStreamStatus("buffering");
    const freqs = ["91.4", "96.8", "102.1", "105.7"];
    let stepIdx = 0;
    const sweep = () => {
        if (stepIdx < freqs.length) {
            el.deck.title.textContent = `НАСТРОЙКА ${freqs[stepIdx]} МГц…`;
            stepIdx += 1;
            tuningTimer = setTimeout(sweep, 55);
        } else {
            void playChannel(picked.id);
        }
    };
    sweep();
}

async function consumePendingPlay() {
    if (!pendingPlayId) return;
    const targetId = pendingPlayId;
    pendingPlayId = "";

    let channel = byId(targetId);
    if (!channel && targetId.startsWith("rb:")) {
        const uuid = targetId.slice(3);
        try {
            const list = await rbFetchJson(
                `/json/stations/byuuid/${encodeURIComponent(uuid)}`,
            );
            if (Array.isArray(list) && list[0]) {
                const norm = normalizeRb(list[0]);
                if (norm.stream) {
                    state.rb.stations.unshift(norm);
                    if (state.source === "radiobrowser") render();
                    channel = norm;
                }
            }
        } catch {
            /* ignore */
        }
    }

    if (!channel) return;
    const card = el.grid.querySelector(`.card[data-id="${CSS.escape(channel.id)}"]`);
    card?.scrollIntoView({ block: "center", behavior: "smooth" });
    void playChannel(channel.id, { silentAutoplay: true });
}

function togglePlayback() {
    if (!state.currentId) {
        const first = visibleChannels()[0];
        if (first) void playChannel(first.id);
        return;
    }
    if (el.audio.paused) void el.audio.play();
    else el.audio.pause();
}

function step(delta) {
    const list = visibleChannels();
    if (list.length === 0) return;
    const index = list.findIndex((ch) => ch.id === state.currentId);
    const next = list[(index + delta + list.length) % list.length] ?? list[0];
    void playChannel(next.id);
}

function channelFormat(channel) {
    if (channel.source === "somafm") return KINDS[state.kind].short;
    const codec = String(channel.codec || "")
        .trim()
        .toUpperCase();
    const kbps = Number(channel.bitrate) || 0;
    if (codec && kbps) return `${codec} ${kbps}`;
    return codec || (kbps ? `${kbps} kbps` : "—");
}

function updatePlayerFormat() {
    if (!el.player.format) return;
    const channel = state.currentId ? byId(state.currentId) : null;
    el.player.format.textContent = channel
        ? channelFormat(channel)
        : state.source === "somafm"
          ? KINDS[state.kind].short
          : "—";
}

function paintPlayerStation(channel) {
    el.player.title.textContent = channel.title;
    paintLogoPair(el.player.logo, el.player.fallback, channel.image);
    updatePlayerFormat();
    updateMediaSession(channel);
    updateDocumentTitle();
}

function setPlayerNow(text) {
    el.player.now.textContent = text;
}

function syncPlayerFav() {
    const channel = state.currentId ? byId(state.currentId) : null;
    const favBtn = el.player.fav;
    favBtn.disabled = !channel;
    const isFav = Boolean(channel) && isFavorite(channel.id);
    favBtn.setAttribute("aria-pressed", String(isFav));
    favBtn.setAttribute(
        "aria-label",
        channel
            ? `${isFav ? "Убрать из любимого" : "Добавить в любимое"}: ${channel.title}`
            : "Добавить в любимое",
    );
    el.zen.fav.setAttribute("aria-pressed", String(isFav));
}

function updatePlayButtons() {
    const hasSource = Boolean(state.currentId);
    el.player.toggle.disabled = !hasSource;
    el.player.prev.disabled = !hasSource;
    el.player.next.disabled = !hasSource;
    el.player.zen.disabled = !hasSource;
    document.body.classList.toggle("is-playing", state.playing);
    const label = state.playing ? "Пауза" : "Воспроизвести";
    el.player.toggle.setAttribute("aria-label", label);
    el.zen.toggle.setAttribute("aria-label", label);
    syncPlayerFav();
    updateDocumentTitle();

    for (const card of el.grid.querySelectorAll(".card")) {
        const current = card.dataset.id === state.currentId;
        const active = current && state.playing;
        card.classList.toggle("is-playing", current);
        card.classList.toggle("is-live", active);
        const main = card.querySelector(".card__main");
        if (main) main.setAttribute("aria-pressed", String(active));
    }
}

function syncMuteUi() {
    const muted = el.audio.muted;
    document.body.classList.toggle("is-muted", muted);
    const label = muted ? "Включить звук радио" : "Выключить звук радио";
    el.player.mute.setAttribute("aria-label", label);
    el.player.mute.setAttribute("title", label);
    syncNoiseGain();
}

function currentTrackText() {
    const now = state.now;
    if (!now) return "";
    if (now.icy) return now.icy;
    if (now.current) return `${now.current.artist} — ${now.current.title}`;
    return "";
}

function updateMediaSession(channel) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined")
        return;
    const meta = SOURCES[channel.source] ?? SOURCES.somafm;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: channel.title,
            artist: currentTrackText() || meta.label,
            album: meta.album,
            artwork: channel.image
                ? [{ src: channel.image, sizes: "256x256", type: "image/png" }]
                : [],
        });
    } catch {
        /* ignore */
    }
}

let nowPlayingTimer = 0;

async function fetchIcyTitle(channel) {
    if (!RB_API_PROXY || !channel.stream) return "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
        const response = await fetch(
            `${RB_API_PROXY}/icy?url=${encodeURIComponent(channel.stream)}`,
            {
                signal: controller.signal,
                headers: { Accept: "application/json" },
            },
        );
        if (!response.ok) return "";
        const data = await response.json().catch(() => null);
        return typeof data?.title === "string" ? data.title.trim() : "";
    } catch {
        return "";
    } finally {
        clearTimeout(timer);
    }
}

function refreshNowPlaying() {
    clearTimeout(nowPlayingTimer);
    const channel = byId(state.currentId);
    if (!channel) return;

    if (channel.source === "radiobrowser") {
        const fallback =
            channel.genre && channel.genre !== "—"
                ? `${channel.genre} · прямой эфир`
                : "Прямой эфир";
        if (!state.now?.icy) setPlayerNow(fallback);
        fetchIcyTitle(channel)
            .then((title) => {
                if (state.currentId !== channel.id) return;
                if (title) {
                    state.now = { icy: title };
                    setPlayerNow(title);
                    updateHistoryTrack(channel.id, title);
                } else if (!state.now?.icy) {
                    setPlayerNow(fallback);
                }
                syncDeckAndZen();
                updateMediaSession(channel);
                updateDocumentTitle();
            })
            .catch(() => {})
            .finally(() => {
                if (state.currentId === channel.id) {
                    nowPlayingTimer = setTimeout(
                        refreshNowPlaying,
                        ICY_INTERVAL,
                    );
                }
            });
        return;
    }

    fetchWithRetry(songsUrl(channel.id), {
        retries: 0,
        timeout: 10_000,
        accept: "application/json",
    })
        .then((response) => response.json())
        .then((data) => {
            const songs = Array.isArray(data?.songs) ? data.songs : [];
            if (!songs.length || state.currentId !== channel.id) return;
            const current = songs[0];
            const recent = songs.slice(1, 4);
            state.now = { current, recent };
            const line = `${current.artist} — ${current.title}`;
            setPlayerNow(line);
            updateHistoryTrack(channel.id, line);
            syncDeckAndZen();
            updateMediaSession(channel);
            updateDocumentTitle();
            const card = el.grid.querySelector(
                `[data-id="${CSS.escape(channel.id)}"] .card__now`,
            );
            if (card) card.textContent = line;
        })
        .catch(() => {})
        .finally(() => {
            if (state.currentId === channel.id) {
                nowPlayingTimer = setTimeout(
                    refreshNowPlaying,
                    NOW_PLAYING_INTERVAL,
                );
            }
        });
}

/* --------------------------------------------- playlist --- */

function buildPlaylist(list) {
    const kindKey = state.kind;
    const kind = KINDS[kindKey];
    const stamp = new Date().toLocaleString("ru-RU", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    });
    const summary =
        state.source === "somafm"
            ? `# Soma FM playlist: ${list.length} channels, ${kind.key} (${kind.label})`
            : state.source === "favorites"
              ? `# Guilliman's Radio favorites: ${list.length} stations`
              : state.source === "history"
                ? `# Guilliman's Radio history: ${list.length} stations`
                : `# Guilliman's Radio playlist: ${list.length} stations`;
    const lines = [
        "#EXTM3U",
        summary,
        `# Generated by Guilliman's Radio on ${stamp}`,
    ];
    for (const channel of list) {
        lines.push(`#EXTINF:-1,${cleanTitle(channel.title)}`);
        if (channel.source === "radiobrowser") {
            lines.push(channel.stream);
        } else {
            const kind = kindForChannel(channel, kindKey);
            const stream = kind
                ? state.streams.get(streamKey(kind, channel.pls[kind]))
                : null;
            lines.push(stream ?? (kind ? channel.pls[kind] : ""));
        }
    }
    return `${lines.join("\n")}\n`;
}

function downloadPlaylist() {
    const list = visibleChannels();
    if (list.length === 0) return;
    const text = "\uFEFF" + buildPlaylist(list);
    const blob = new Blob([text], { type: "audio/x-mpegurl;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = SOURCES[state.source].file;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Плейлист сохранён: ${list.length} ${stationsWord(list.length)}`);
}

async function copyPlaylist() {
    const list = visibleChannels();
    if (list.length === 0) return;
    const text = buildPlaylist(list);
    await copyText(
        text,
        `Скопировано в буфер: ${list.length} ${stationsWord(list.length)}`,
    );
}

/* ------------------------------------------------- toast --- */

let toastTimer = 0;

function toast(message, isError = false) {
    clearTimeout(toastTimer);
    el.toast.hidden = false;
    el.toast.textContent = message;
    el.toast.classList.toggle("is-error", isError);
    requestAnimationFrame(() => el.toast.classList.add("is-visible"));
    toastTimer = setTimeout(() => {
        el.toast.classList.remove("is-visible");
        setTimeout(() => {
            el.toast.hidden = true;
        }, 250);
    }, 3200);
}

/* ------------------------------------------------ events --- */

function setView(view) {
    const bento = view === "bento";
    el.stations?.classList.toggle("is-bento", bento);
    if (!el.viewSwitch) return;
    for (const btn of el.viewSwitch.querySelectorAll("button[data-view]")) {
        btn.setAttribute(
            "aria-pressed",
            String(btn.dataset.view === (bento ? "bento" : "list")),
        );
    }
}

function bindEvents() {
    el.kinds.addEventListener("change", (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.name !== "kind")
            return;
        void changeQuality(input.value);
    });

    el.sources.addEventListener("change", (event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.name !== "source")
            return;
        selectSource(input.value);
    });

    el.search.addEventListener("input", () => {
        state.query = el.search.value;
        syncVibeChips();
        if (state.source === "radiobrowser") {
            syncUrlAndTitle(true);
            if (state.rb.snapshotLoaded) {
                ++rbRequestSeq;
                rbApplySnapshot();
            }
            rbLiveSearch();
            return;
        }
        syncUrlAndTitle(true);
        render();
        updatePlayButtons();
    });

    el.vibes?.addEventListener("click", (event) => {
        const btn = event.target.closest("button.vibe");
        if (btn) toggleVibe(btn);
    });

    el.rbTag.addEventListener("change", () => {
        state.rbTag = el.rbTag.value;
        syncVibeChips();
        syncUrlAndTitle();
        rbApplyLocalOrLoad();
    });

    el.rbCountry.addEventListener("change", () => {
        state.rbCountry = el.rbCountry.value;
        syncUrlAndTitle();
        rbApplyLocalOrLoad();
    });

    el.rbLimit.addEventListener("change", () => {
        state.rbLimit = Number.parseInt(el.rbLimit.value, 10) || 60;
        rbApplyLocalOrLoad();
    });

    el.tablehead.addEventListener("click", (event) => {
        const btn = event.target.closest("button.th[data-sort]");
        if (btn) setSort(btn.dataset.sort);
    });

    el.viewSwitch?.addEventListener("click", (event) => {
        const btn = event.target.closest("button[data-view]");
        if (!btn) return;
        const view = btn.dataset.view === "bento" ? "bento" : "list";
        setView(view);
        localStorage.setItem(VIEW_KEY, view);
    });

    el.limit.addEventListener("change", () => {
        state.limit = Number.parseInt(el.limit.value, 10) || 0;
        render();
        updatePlayButtons();
    });

    el.grid.addEventListener("click", (event) => {
        const fav = event.target.closest(".card__fav");
        if (fav) {
            const card = fav.closest(".card");
            if (card?.dataset.id) toggleFavorite(card.dataset.id);
            return;
        }
        const info = event.target.closest(".card__info");
        if (info) {
            const card = info.closest(".card");
            if (card?.dataset.id) openStationDetails(card.dataset.id);
            return;
        }
        const card = event.target.closest(".card");
        if (!card || !card.dataset.id) return;
        if (state.currentId === card.dataset.id && el.audio.src) {
            togglePlayback();
            return;
        }
        void playChannel(card.dataset.id);
    });

    el.grid.addEventListener("keydown", (event) => {
        if (
            event.target.closest(".card__info") ||
            event.target.closest(".card__fav")
        )
            return;
        if (event.key !== "Enter" && event.key !== " ") return;
        const card = event.target.closest(".card");
        if (!card || !card.dataset.id) return;
        event.preventDefault();
        if (state.currentId === card.dataset.id && el.audio.src) {
            togglePlayback();
            return;
        }
        void playChannel(card.dataset.id);
    });

    el.download.addEventListener("click", downloadPlaylist);
    el.copy.addEventListener("click", copyPlaylist);
    el.retry.addEventListener("click", reloadCurrent);
    el.clearHistory.addEventListener("click", clearHistory);

    // deck events
    el.deck.random.addEventListener("click", tuneRandom);
    el.deck.zen.addEventListener("click", openZen);
    el.deck.share.addEventListener("click", () => {
        const channel = state.currentId ? byId(state.currentId) : null;
        if (channel) void copyText(buildShareUrl(channel), "Ссылка на станцию скопирована");
    });
    el.deck.track.addEventListener("click", () => {
        const t = currentTrackText();
        if (t) void copyText(t, "Название трека скопировано");
    });
    el.deck.recent.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-copy-track]");
        if (btn?.dataset.copyTrack) {
            void copyText(btn.dataset.copyTrack, "Название трека скопировано");
        }
    });

    // player events
    el.player.toggle.addEventListener("click", togglePlayback);
    el.player.prev.addEventListener("click", () => step(-1));
    el.player.next.addEventListener("click", () => step(1));
    el.player.fav.addEventListener("click", () => {
        if (state.currentId) toggleFavorite(state.currentId);
    });
    el.player.sleepBtn.addEventListener("click", cycleSleepTimer);
    el.player.noiseBtn.addEventListener("click", () => {
        setNoisePopover(el.player.noisePopover.hidden);
    });
    el.player.noiseModes.addEventListener("click", (event) => {
        const btn = event.target.closest("button[data-noise]");
        if (btn) setNoiseMode(btn.dataset.noise);
    });
    el.player.noiseVolume.addEventListener("input", () => {
        state.noise.volume = Math.min(
            1,
            Math.max(0, Number(el.player.noiseVolume.value) / 100),
        );
        syncNoiseUi();
        syncNoiseGain();
        saveNoisePrefs();
    });
    el.player.noiseTone.addEventListener("input", () => {
        state.noise.tone = Math.min(
            1,
            Math.max(0, Number(el.player.noiseTone.value) / 100),
        );
        syncNoiseUi();
        syncNoiseGain();
        saveNoisePrefs();
    });
    // Буфер womb пересобирается, поэтому применяем BPM после паузы в перетаскивании.
    let noiseBpmTimer = 0;
    el.player.noiseBpm.addEventListener("input", () => {
        state.noise.bpm = Math.min(
            120,
            Math.max(50, Math.round(Number(el.player.noiseBpm.value) || 64)),
        );
        syncNoiseUi();
        saveNoisePrefs();
        clearTimeout(noiseBpmTimer);
        noiseBpmTimer = setTimeout(() => {
            window.NoiseEngine?.setBpm(state.noise.bpm);
        }, 160);
    });
    el.player.noiseReset.addEventListener("click", () => {
        state.noise.volume = 0.35;
        state.noise.tone = 0.65;
        state.noise.bpm = 64;
        syncNoiseUi();
        syncNoiseGain();
        window.NoiseEngine?.setBpm(state.noise.bpm);
        saveNoisePrefs();
        toast("Настройки шума сброшены");
    });
    el.player.zen.addEventListener("click", openZen);
    el.player.now.addEventListener("click", () => {
        const t = currentTrackText();
        if (t) void copyText(t, "Название трека скопировано");
    });

    // zen receiver events
    el.zen.close.addEventListener("click", closeZen);
    el.zen.dialog.addEventListener("click", (event) => {
        if (event.target === el.zen.dialog) closeZen();
    });
    el.zen.random.addEventListener("click", tuneRandom);
    el.zen.prev.addEventListener("click", () => step(-1));
    el.zen.toggle.addEventListener("click", togglePlayback);
    el.zen.next.addEventListener("click", () => step(1));
    el.zen.fav.addEventListener("click", () => {
        if (state.currentId) toggleFavorite(state.currentId);
    });
    el.zen.track.addEventListener("click", () => {
        const t = currentTrackText();
        if (t) void copyText(t, "Название трека скопировано");
    });

    // station detail dialog
    el.station.close.addEventListener("click", closeStationDetails);
    el.station.dialog.addEventListener("click", (event) => {
        if (event.target === el.station.dialog) closeStationDetails();
    });
    el.station.play.addEventListener("click", () => {
        const id = stationDetailsId;
        closeStationDetails();
        if (id) void playChannel(id);
    });
    el.station.fav.addEventListener("click", () => {
        if (!stationDetailsId) return;
        toggleFavorite(stationDetailsId);
        const channel = byId(stationDetailsId);
        if (channel) paintDetailFav(channel);
    });
    el.station.copy.addEventListener("click", () => {
        if (!stationDetailsId) return;
        const channel = byId(stationDetailsId);
        if (!channel) return;
        const url = channel.stream || channel.url;
        if (url) void copyText(url, "Ссылка на поток скопирована");
        else toast("Ссылка на поток недоступна", true);
    });
    el.station.share.addEventListener("click", () => {
        if (!stationDetailsId) return;
        const channel = byId(stationDetailsId);
        if (channel) void copyText(buildShareUrl(channel), "Ссылка на станцию скопирована");
    });

    // audio telemetry
    el.audio.addEventListener("loadstart", () => {
        if (state.currentId && !el.audio.paused) setStreamStatus("buffering");
    });
    el.audio.addEventListener("waiting", () => {
        if (state.currentId && !el.audio.paused) setStreamStatus("buffering");
    });
    el.audio.addEventListener("play", () => {
        state.playing = true;
        setStreamStatus("buffering");
        updatePlayButtons();
        refreshNowPlaying();
    });
    el.audio.addEventListener("playing", () => {
        failedAttempts = 0;
        state.playing = true;
        setStreamStatus("live");
        updatePlayButtons();
        syncDeckAndZen();
        const channel = state.currentId ? byId(state.currentId) : null;
        if (channel && historyRecordedId !== channel.id) {
            historyRecordedId = channel.id;
            recordHistory(channel);
        }
    });
    el.audio.addEventListener("pause", () => {
        state.playing = false;
        setStreamStatus(state.currentId ? "paused" : "idle");
        updatePlayButtons();
        clearTimeout(nowPlayingTimer);
    });
    el.audio.addEventListener("error", () => {
        if (!el.audio.currentSrc) return;
        state.playing = false;
        setStreamStatus("paused");
        updatePlayButtons();

        const channel = byId(state.currentId);
        if (!channel) return;

        if (channel.source === "radiobrowser") {
            toast("Поток недоступен. Попробуйте другую станцию.", true);
            return;
        }

        if (failedAttempts >= 2) {
            toast(
                "Поток недоступен. Попробуйте другую станцию или качество.",
                true,
            );
            return;
        }
        failedAttempts += 1;
        toast(
            `Поток недоступен — пробую другое качество (${failedAttempts}/3)`,
            true,
        );

        for (const kind of KIND_ORDER) {
            const pls = channel.pls[kind];
            if (pls) state.streams.delete(streamKey(kind, pls));
        }
        saveCache();
        state.currentId = null;
        void playChannel(channel.id);
    });

    el.player.volume.addEventListener("input", () => {
        const value = Number(el.player.volume.value) / 100;
        state.userVolume = value;
        el.audio.volume = value;
        el.audio.muted = value === 0;
        syncMuteUi();
        localStorage.setItem(VOLUME_KEY, String(value));
    });

    el.player.mute.addEventListener("click", () => {
        el.audio.muted = !el.audio.muted;
        syncMuteUi();
    });

    document.addEventListener("click", (event) => {
        if (el.player.noisePopover.hidden) return;
        if (
            event.target instanceof Element &&
            event.target.closest("#noisePopover, #noiseBtn")
        ) {
            return;
        }
        setNoisePopover(false);
    });

    // global hotkeys
    document.addEventListener("keydown", (event) => {
        if (el.station.dialog.open) return;

        if (event.key === "Escape" && !el.player.noisePopover.hidden) {
            event.preventDefault();
            setNoisePopover(false);
            el.player.noiseBtn.focus();
            return;
        }

        if (
            event.key === "Escape" &&
            document.activeElement === el.search &&
            el.search.value
        ) {
            el.search.value = "";
            el.search.dispatchEvent(new Event("input", { bubbles: true }));
            el.search.blur();
            return;
        }

        const target = event.target;
        const typing =
            target instanceof HTMLElement &&
            (target.matches("input, textarea, select") || target.isContentEditable);
        if (typing || event.defaultPrevented) return;

        if (event.key === "/" && !el.zen.dialog.open) {
            event.preventDefault();
            el.search.focus();
            el.search.select();
            return;
        }

        if (event.code === "KeyR" && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            tuneRandom();
            return;
        }

        if (event.code === "KeyN" && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            toggleNoise();
            return;
        }

        if (event.code === "KeyZ" && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            if (el.zen.dialog.open) closeZen();
            else openZen();
            return;
        }

        if (event.code === "Space") {
            if (target instanceof Element && target.closest("button, a, [role='button']"))
                return;
            event.preventDefault();
            togglePlayback();
        } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            step(-1);
        } else if (event.key === "ArrowRight") {
            event.preventDefault();
            step(1);
        }
    });

    window.addEventListener("popstate", () => {
        readUrlState();
        applySourceChrome();
        updateDocumentTitle();
        reloadCurrent();
    });

    if ("mediaSession" in navigator) {
        try {
            navigator.mediaSession.setActionHandler(
                "play",
                () => void el.audio.play(),
            );
            navigator.mediaSession.setActionHandler("pause", () =>
                el.audio.pause(),
            );
            navigator.mediaSession.setActionHandler("previoustrack", () =>
                step(-1),
            );
            navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
        } catch {
            /* ignore */
        }
    }
}

/* -------------------------------------------------- init --- */

function init() {
    const savedSource = localStorage.getItem(SOURCE_KEY);
    if (savedSource && SOURCES[savedSource]) state.source = savedSource;

    const savedKind = localStorage.getItem(KIND_KEY);
    if (savedKind && KINDS[savedKind]) state.kind = savedKind;

    readUrlState();

    const kindInput = el.kinds.querySelector(`input[value="${state.kind}"]`);
    if (kindInput) kindInput.checked = true;

    updatePlayerFormat();

    state.rbLimit = Number.parseInt(el.rbLimit.value, 10) || 60;

    const savedVolume = Number.parseFloat(
        localStorage.getItem(VOLUME_KEY) ?? "",
    );
    const volume = Number.isFinite(savedVolume)
        ? Math.min(Math.max(savedVolume, 0), 1)
        : 0.8;
    state.userVolume = volume;
    el.audio.volume = volume;
    el.player.volume.value = String(Math.round(volume * 100));
    el.audio.muted = volume === 0;
    syncMuteUi();

    loadNoisePrefs();
    syncNoiseGain();
    syncNoiseUi();

    loadCache();
    loadFavorites();
    loadHistory();
    if (state.source === "history") {
        state.sort = { key: "now", dir: "desc" };
    }
    bindEvents();
    setView(localStorage.getItem(VIEW_KEY) === "bento" ? "bento" : "list");
    setStreamStatus("idle");
    syncDeckAndZen();
    applySourceChrome();
    updateDocumentTitle();
    updateStats();

    if (state.source === "radiobrowser") {
        void loadRb();
    } else if (state.source === "favorites") {
        state.loading = false;
        render();
        resolveAll(state.favorites);
        void consumePendingPlay();
    } else if (state.source === "history") {
        state.loading = false;
        render();
        resolveAll(state.history);
        void consumePendingPlay();
    } else {
        void loadChannels();
    }
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
    init();
}
