/* ============================================================
   Guilliman's Radio — эфирный фон (генератор шума)
   Web Audio, без внешних файлов и сборки.
   Классический скрипт: работает и по file://.
   Публичный API: window.NoiseEngine
   ============================================================ */
(function () {
    "use strict";

    const TYPES = Object.freeze({
        off: "Выкл",
        pink: "Розовый шум",
        brown: "Коричневый шум",
        white: "Белый шум",
        surf: "Прибой",
        womb: "Сердцебиение в утробе",
    });

    const BUFFER_SECONDS = 12;
    const FADE_SECONDS = 0.5;
    const WOMB_BEATS = 16;
    const WOMB_BPM_DEFAULT = 64;
    const WOMB_BPM_MIN = 50;
    const WOMB_BPM_MAX = 120;
    const WOMB_FADE = 0.4;
    const SMOOTH = 0.04;
    const STOP_DELAY_MS = 150;

    let ctx = null;
    let graph = null;
    let active = false;
    let type = "pink";
    let volume = 0.35;
    let master = 1;
    let tone = 0.65;
    let bpm = WOMB_BPM_DEFAULT;
    let stopTimer = 0;
    let freqData = null;
    let levelRef = -Infinity;
    let levelTime = 0;
    const buffers = Object.create(null);

    const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0));
    const clampBpm = (value) =>
        Math.min(
            WOMB_BPM_MAX,
            Math.max(WOMB_BPM_MIN, Math.round(Number(value) || WOMB_BPM_DEFAULT)),
        );
    const toneFreq = (value) => 220 * Math.pow(12000 / 220, clamp01(value));
    const targetGain = () => clamp01(volume * master);
    const resetLevel = () => {
        levelRef = -Infinity;
        levelTime = 0;
    };

    function ensureContext() {
        if (!ctx) {
            const Ctor = window.AudioContext || window.webkitAudioContext;
            if (!Ctor) return null;
            ctx = new Ctor();
        }
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        return ctx;
    }

    /* ------------------------------------------------ buffers --- */

    const whiteSample = () => Math.random() * 2 - 1;

    // Kellet 7-pole pink noise.
    function genPink(length) {
        const out = new Float32Array(length);
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        let b3 = 0;
        let b4 = 0;
        let b5 = 0;
        let b6 = 0;
        for (let i = 0; i < length; i++) {
            const w = whiteSample();
            b0 = 0.99886 * b0 + w * 0.0555179;
            b1 = 0.99332 * b1 + w * 0.0750759;
            b2 = 0.969 * b2 + w * 0.153852;
            b3 = 0.8665 * b3 + w * 0.3104856;
            b4 = 0.55 * b4 + w * 0.5329522;
            b5 = -0.7616 * b5 - w * 0.016898;
            out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
            b6 = w * 0.115926;
        }
        return out;
    }

    // Leaky integrator brown noise.
    function genBrown(length) {
        const out = new Float32Array(length);
        let last = 0;
        for (let i = 0; i < length; i++) {
            last = (last + 0.02 * whiteSample()) / 1.02;
            out[i] = last * 3.5;
        }
        return out;
    }

    function genWhite(length) {
        const out = new Float32Array(length);
        for (let i = 0; i < length; i++) out[i] = whiteSample() * 0.28;
        return out;
    }

    // Сшиваем хвост с началом: out[0] = raw[length] (непрерывно после raw[length-1]).
    function crossfade(raw, length, fade) {
        const out = new Float32Array(length);
        out.set(raw.subarray(0, length));
        for (let i = 0; i < fade; i++) {
            const t = i / fade;
            out[i] = raw[i] * t + raw[length + i] * (1 - t);
        }
        return out;
    }

    function normalize(data, peak) {
        let max = 0;
        for (let i = 0; i < data.length; i++) {
            const value = Math.abs(data[i]);
            if (value > max) max = value;
        }
        if (max < 1e-6) return;
        const k = peak / max;
        for (let i = 0; i < data.length; i++) data[i] *= k;
    }

    function rawChannel(kind, length) {
        if (kind === "white") return genWhite(length);
        if (kind === "brown") return genBrown(length);
        if (kind === "surf") {
            const pink = genPink(length);
            const brown = genBrown(length);
            const mixed = new Float32Array(length);
            for (let i = 0; i < length; i++) {
                mixed[i] = pink[i] * 0.62 + brown[i] * 0.38;
            }
            return mixed;
        }
        return genPink(length);
    }

    function makeBuffer(kind) {
        const sampleRate = ctx.sampleRate;
        const length = Math.round(sampleRate * BUFFER_SECONDS);
        const fade = Math.max(1, Math.round(sampleRate * FADE_SECONDS));
        const rawLength = length + fade;
        const buffer = ctx.createBuffer(2, length, sampleRate);
        for (let channel = 0; channel < 2; channel++) {
            const data = crossfade(rawChannel(kind, rawLength), length, fade);
            if (kind === "white") {
                // Белый уже ослаблен до ~0.28 в genWhite.
            } else if (kind === "brown") {
                normalize(data, 0.82);
            } else if (kind === "surf") {
                normalize(data, 0.85);
            } else {
                normalize(data, 0.82);
            }
            buffer.copyToChannel(data, channel);
        }
        return buffer;
    }

    function bufferFor(kind) {
        if (buffers[kind]) return buffers[kind];
        buffers[kind] = kind === "womb" ? makeWombBuffer() : makeBuffer(kind);
        return buffers[kind];
    }

    /* ------------------------------------------------- womb --- */

    // Мягкий one-pole lowpass; passes = 2 — примерно 12 дБ/окт.
    function lowpass(data, cutoff, passes) {
        const a = 1 - Math.exp((-2 * Math.PI * cutoff) / ctx.sampleRate);
        for (let pass = 0; pass < passes; pass++) {
            let y = 0;
            for (let i = 0; i < data.length; i++) {
                y += a * (data[i] - y);
                data[i] = y;
            }
        }
        return data;
    }

    function addAt(data, src, start, gain) {
        const count = Math.min(src.length, data.length - start);
        for (let i = 0; i < count; i++) data[start + i] += src[i] * gain;
    }

    // Фон кровотока: коричневый 75% + розовый 25%, приглушённый и «дышащий».
    function wombBed(length, fade) {
        const rawLength = length + fade;
        const brown = genBrown(rawLength);
        const pink = genPink(rawLength);
        normalize(brown, 1);
        normalize(pink, 1);
        const raw = new Float32Array(rawLength);
        for (let i = 0; i < rawLength; i++) raw[i] = brown[i] * 0.75 + pink[i] * 0.25;
        // Фильтр до crossfade: к стыку он уже прогрет, переход остаётся гладким.
        lowpass(raw, 240, 2);
        const data = crossfade(raw, length, fade);
        // Целое число циклов дыхания на петлю → стык совпадает по фазе.
        const cycles = Math.max(1, Math.round(length / ctx.sampleRate / 5));
        for (let i = 0; i < length; i++) {
            data[i] *= 0.82 + 0.18 * Math.sin((2 * Math.PI * cycles * i) / length);
        }
        normalize(data, 0.42);
        return data;
    }

    // Один «тук»: скользящий по частоте низкий синус + приглушённый шумовой всплеск.
    function thump(out, start, f0, f1, duration, decay, attack, amp) {
        const rate = ctx.sampleRate;
        const count = Math.min(Math.round(duration * rate), out.length - start);
        const burst = new Float32Array(count);
        const a = 1 - Math.exp((-2 * Math.PI * 90) / rate);
        let y = 0;
        for (let i = 0; i < count; i++) {
            y += a * (whiteSample() - y);
            burst[i] = y;
        }
        normalize(burst, 0.5);
        for (let i = 0; i < count; i++) {
            const dt = i / rate;
            const phase =
                2 * Math.PI * (f0 * dt + ((f1 - f0) * dt * dt) / (2 * duration));
            let env = Math.exp(-dt / decay);
            if (dt < attack) {
                const p = dt / attack;
                env *= p * p * (3 - 2 * p);
            }
            env *= Math.min(1, (count - i) / (0.01 * rate)); // хвост без щелчка
            out[start + i] += Math.sin(phase) * amp * env + burst[i] * env * 0.6;
        }
    }

    function makeWombBuffer() {
        const rate = ctx.sampleRate;
        const beatSec = 60 / bpm;
        const length = Math.round(WOMB_BEATS * beatSec * rate);
        const fade = Math.round(rate * WOMB_FADE);
        const buffer = ctx.createBuffer(2, length, rate);
        const left = wombBed(length, fade);
        const right = wombBed(length, fade);

        const lag = Math.round(0.0004 * rate); // ~0,4 мс между каналами
        const s2Offset = Math.round(0.24 * rate);
        const beatLength = Math.round(0.42 * rate);

        for (let k = 0; k < WOMB_BEATS; k++) {
            const jitter = (Math.random() * 2 - 1) * 0.008;
            const gain = 1 + (Math.random() * 2 - 1) * 0.05;
            const start = Math.round(((k + 0.18) * beatSec + jitter) * rate);
            const beat = new Float32Array(beatLength);
            thump(beat, 0, 62, 34, 0.14, 0.032, 0.014, 1);
            thump(beat, s2Offset, 74, 42, 0.12, 0.024, 0.01, 0.68);
            addAt(left, beat, start, gain);
            addAt(right, beat, start + lag, gain * 0.96);
        }

        // Общий пик на оба канала — стерео-баланс 1.0 / 0.96 сохраняется.
        let peak = 0;
        for (let i = 0; i < length; i++) {
            peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
        }
        if (peak > 1e-6) {
            const k = 0.86 / peak;
            for (let i = 0; i < length; i++) {
                left[i] *= k;
                right[i] *= k;
            }
        }
        buffer.copyToChannel(left, 0);
        buffer.copyToChannel(right, 1);
        return buffer;
    }

    /* -------------------------------------------------- graph --- */

    function applyTone(node, value) {
        if (!ctx) return;
        const now = ctx.currentTime;
        const freq = toneFreq(value);
        if (node.kind === "surf") {
            const depth = Math.max(0, (freq - 180) / 2);
            node.filter.frequency.setTargetAtTime((freq + 180) / 2, now, SMOOTH);
            node.lfoFilter.gain.setTargetAtTime(depth, now, SMOOTH);
            node.modeGain.gain.setTargetAtTime(0.675, now, SMOOTH);
            node.lfoVol.gain.setTargetAtTime(0.325, now, SMOOTH);
        } else {
            // womb: буфер уже приглушён, а общий фильтр ниже 0.4 делает звук ещё глуше.
            node.filter.frequency.setTargetAtTime(freq, now, SMOOTH);
            node.modeGain.gain.setTargetAtTime(1, now, SMOOTH);
        }
    }

    function build(kind) {
        const c = ensureContext();
        if (!c) return null;

        resetLevel();

        const source = c.createBufferSource();
        source.buffer = bufferFor(kind);
        source.loop = true;

        const filter = c.createBiquadFilter();
        filter.type = "lowpass";
        filter.Q.value = 0.7;

        const modeGain = c.createGain();
        const masterGain = c.createGain();
        masterGain.gain.value = 0;

        const analyser = c.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.82;

        source.connect(filter);
        filter.connect(modeGain);
        modeGain.connect(masterGain);
        masterGain.connect(analyser);
        analyser.connect(c.destination);

        const node = {
            kind,
            bpm,
            source,
            filter,
            modeGain,
            masterGain,
            analyser,
            lfo: null,
            lfoFilter: null,
            lfoVol: null,
        };

        if (kind === "surf") {
            const lfo = c.createOscillator();
            lfo.type = "sine";
            lfo.frequency.value = 0.11;
            const lfoFilter = c.createGain();
            const lfoVol = c.createGain();
            lfo.connect(lfoFilter);
            lfo.connect(lfoVol);
            lfoFilter.connect(filter.frequency);
            lfoVol.connect(modeGain.gain);
            lfo.start();
            node.lfo = lfo;
            node.lfoFilter = lfoFilter;
            node.lfoVol = lfoVol;
        }

        applyTone(node, tone);
        source.start();
        masterGain.gain.setTargetAtTime(targetGain(), c.currentTime, SMOOTH);
        return node;
    }

    function destroy(node) {
        if (!node) return;
        try {
            node.source.stop();
        } catch {
            /* уже остановлен */
        }
        if (node.lfo) {
            try {
                node.lfo.stop();
            } catch {
                /* уже остановлен */
            }
        }
        for (const item of [
            node.source,
            node.filter,
            node.modeGain,
            node.masterGain,
            node.analyser,
            node.lfoFilter,
            node.lfoVol,
        ]) {
            try {
                item?.disconnect();
            } catch {
                /* ignore */
            }
        }
    }

    function teardown() {
        const node = graph;
        graph = null;
        destroy(node);
    }

    // Смена BPM на ходу: новый буфер подхватывает эстафету с коротким кроссфейдом.
    function reloadWomb() {
        if (!graph || graph.kind !== "womb") return;
        const next = build("womb");
        if (!next) return;
        const old = graph;
        graph = next;
        old.masterGain.gain.setTargetAtTime(0, ctx.currentTime, 0.015);
        setTimeout(() => destroy(old), STOP_DELAY_MS);
    }

    /* ---------------------------------------------------- API --- */

    function start(nextType, nextBpm) {
        if (nextBpm != null) {
            const next = clampBpm(nextBpm);
            if (next !== bpm) {
                bpm = next;
                delete buffers.womb;
            }
        }
        const kind = nextType !== "off" && TYPES[nextType] ? nextType : type;
        if (!ensureContext()) return false;
        clearTimeout(stopTimer);
        stopTimer = 0;
        if (graph && graph.kind !== kind) teardown();
        else if (kind === "womb" && graph && graph.bpm !== bpm) reloadWomb();
        if (!graph) {
            graph = build(kind);
            if (!graph) return false;
        }
        type = kind;
        active = true;
        graph.masterGain.gain.setTargetAtTime(targetGain(), ctx.currentTime, SMOOTH);
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        return true;
    }

    function stop() {
        active = false;
        if (!graph) return;
        graph.masterGain.gain.setTargetAtTime(0, ctx.currentTime, SMOOTH);
        clearTimeout(stopTimer);
        stopTimer = setTimeout(() => {
            stopTimer = 0;
            if (!active) teardown();
        }, STOP_DELAY_MS);
    }

    function setVolume(value) {
        volume = clamp01(value);
        resetLevel();
        if (graph) graph.masterGain.gain.setTargetAtTime(targetGain(), ctx.currentTime, SMOOTH);
    }

    function setMaster(value) {
        master = clamp01(value);
        resetLevel();
        if (graph) graph.masterGain.gain.setTargetAtTime(targetGain(), ctx.currentTime, SMOOTH);
    }

    function setTone(value) {
        tone = clamp01(value);
        resetLevel();
        if (graph) applyTone(graph, tone);
    }

    function setBpm(value) {
        const next = clampBpm(value);
        if (next === bpm) return;
        bpm = next;
        delete buffers.womb;
        if (active) reloadWomb();
    }

    function getSpectrum(target) {
        if (!target) return [];
        if (!graph || !active || targetGain() <= 1e-4) {
            target.fill(0);
            return target;
        }
        const analyser = graph.analyser;
        const bins = analyser.frequencyBinCount;
        if (!freqData || freqData.length !== bins) freqData = new Float32Array(bins);
        analyser.getFloatFrequencyData(freqData);

        const n = target.length;
        const peaks = new Float32Array(n);
        let min = Infinity;
        let max = -Infinity;
        for (let i = 0; i < n; i++) {
            const from = Math.floor(Math.pow(i / n, 1.7) * bins);
            const to = Math.max(from + 1, Math.floor(Math.pow((i + 1) / n, 1.7) * bins));
            let peak = -Infinity;
            for (let bin = from; bin < to && bin < bins; bin++) {
                peak = Math.max(peak, freqData[bin]);
            }
            peaks[i] = peak;
            if (peak > max) max = peak;
            if (peak < min) min = peak;
        }
        if (max < -95) {
            // Полная тишина: не раздуваем шум квантования в «живые» столбики.
            target.fill(0);
            return target;
        }
        const floor = Math.max(min, max - 42);
        const span = Math.max(6, max - floor);
        // Пульс womb виден только в абсолютном уровне: держим недавний пик и меряем
        // просадку между ударами (2 дБ/с), чтобы столбики ритмично проседали.
        let level = 1;
        if (type === "womb") {
            const now = ctx.currentTime;
            const dt = levelTime ? Math.min(0.3, Math.max(0, now - levelTime)) : 0;
            levelTime = now;
            levelRef = Math.max(max, levelRef - dt * 2);
            level = clamp01((max - levelRef + 20) / 20);
        }
        for (let i = 0; i < n; i++) {
            target[i] = clamp01((peaks[i] - floor) / span) * level;
        }
        return target;
    }

    window.NoiseEngine = {
        types: TYPES,
        start,
        stop,
        setVolume,
        setMaster,
        setTone,
        setBpm,
        getSpectrum,
        isActive: () => active,
        getType: () => type,
    };
})();
