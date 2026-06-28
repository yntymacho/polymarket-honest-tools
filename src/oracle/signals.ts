import axios from 'axios';
import * as fs from 'fs';
import * as path from 'path';
import { OracleMarket, Signal } from './types';

/**
 * Signals = the "FinceptTerminal" half of the Frankenstein.
 *
 * For market types where free external data gives an independent read on the
 * true probability, we compute one. Everything is deliberately conservative
 * and reports its own `confidence`, so the policy never invents edge:
 *
 *   • crypto up/down (daily)      → CoinGecko 24h momentum
 *   • crypto "reach $X by ..."    → CoinGecko spot + lognormal terminal model
 *   • weather "high temp > X"     → open-meteo forecast vs threshold
 *
 * Anything we can't model returns null and is left to the human / Claude.
 */

const http = axios.create({ timeout: 12_000 });

// ---- math helpers ----

const erf = (x: number): number => {
    // Abramowitz & Stegun 7.1.26
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const y =
        1 -
        ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
            0.254829592) *
            t *
            Math.exp(-x * x);
    return x >= 0 ? y : -y;
};
const normCdf = (z: number): number => 0.5 * (1 + erf(z / Math.SQRT2));
const clampProb = (p: number): number => Math.max(0.02, Math.min(0.98, p));

// ---- outcome helpers ----

const YES_WORDS = ['up', 'yes', 'higher', 'above', 'over', 'reach', 'hit', 'exceed', 'more'];
const findPositiveOutcome = (m: OracleMarket): number => {
    const idx = m.outcomes.findIndex((o) =>
        YES_WORDS.some((w) => o.name.toLowerCase().includes(w))
    );
    return idx >= 0 ? idx : 0; // default: first outcome is the "yes" side
};

// ---- CoinGecko (cached) ----

const CG_IDS: Record<string, string> = {
    bitcoin: 'bitcoin',
    btc: 'bitcoin',
    ethereum: 'ethereum',
    eth: 'ethereum',
    solana: 'solana',
    sol: 'solana',
    dogecoin: 'dogecoin',
    doge: 'dogecoin',
    xrp: 'ripple',
    ripple: 'ripple',
    cardano: 'cardano',
    bnb: 'binancecoin',
};

interface CgQuote {
    price: number;
    change24h: number;
}
const cgCache = new Map<string, { v: CgQuote; ts: number }>();
const CG_TTL = 60_000;

const cgQuote = async (id: string): Promise<CgQuote | null> => {
    const cached = cgCache.get(id);
    if (cached && Date.now() - cached.ts < CG_TTL) return cached.v;
    try {
        const { data } = await http.get('https://api.coingecko.com/api/v3/simple/price', {
            params: { ids: id, vs_currencies: 'usd', include_24hr_change: true },
        });
        const row = data?.[id];
        if (!row) return null;
        const v: CgQuote = {
            price: Number(row.usd),
            change24h: Number(row.usd_24h_change),
        };
        if (!isFinite(v.price)) return null;
        cgCache.set(id, { v, ts: Date.now() });
        return v;
    } catch {
        return null;
    }
};

const detectCoin = (m: OracleMarket): string | null => {
    const hay = `${m.question} ${m.slug}`.toLowerCase();
    for (const key of Object.keys(CG_IDS)) {
        if (new RegExp(`\\b${key}\\b`).test(hay)) return CG_IDS[key];
    }
    return null;
};

// Annualised vol assumptions for the terminal-price model (rough but honest).
const ANNUAL_VOL: Record<string, number> = {
    bitcoin: 0.55,
    ethereum: 0.7,
    solana: 0.9,
    dogecoin: 1.1,
    ripple: 0.9,
    cardano: 0.95,
    binancecoin: 0.6,
};

const parseDollar = (s: string): number | null => {
    const mt = s.match(/\$?\s*([\d][\d,]*(?:\.\d+)?)\s*(k|m)?\b/i);
    if (!mt) return null;
    let n = parseFloat(mt[1].replace(/,/g, ''));
    if (!isFinite(n)) return null;
    const suf = (mt[2] || '').toLowerCase();
    if (suf === 'k') n *= 1_000;
    if (suf === 'm') n *= 1_000_000;
    return n;
};

const cryptoSignal = async (m: OracleMarket): Promise<Signal | null> => {
    const coinId = detectCoin(m);
    if (!coinId) return null;
    const q = await cgQuote(coinId);
    if (!q) return null;

    const text = `${m.question} ${m.slug}`.toLowerCase();
    const posIdx = findPositiveOutcome(m);

    // --- type 1: "reach / hit / above $X" with a horizon ---
    // Bail on "below/under/dip" framings — we only model the >=target side and
    // would otherwise hand P(reach) to a "stays below" outcome (inverted).
    const target = parseDollar(text);
    const below = /\b(below|under|less than|lower than|dip|drops?|falls?|beneath)\b/.test(text);
    const isThreshold =
        !below && /\b(reach|hit|above|exceed|over|\$\d)/.test(text) && target !== null;
    if (isThreshold && target && m.hoursToEnd && m.hoursToEnd > 0) {
        const sigmaAnnual = ANNUAL_VOL[coinId] ?? 0.7;
        const t = m.hoursToEnd / (24 * 365);
        const sigmaT = sigmaAnnual * Math.sqrt(Math.max(t, 1e-6));
        // terminal lognormal prob that price_end >= target (a conservative floor
        // vs. touch-any-time). z on log scale, zero drift.
        const z = Math.log(target / q.price) / sigmaT;
        const pAbove = clampProb(1 - normCdf(z));
        // forecasts over multi-day crypto horizons are weak → modest confidence
        const confidence = Math.max(0.5, Math.min(0.66, 0.5 + Math.abs(pAbove - 0.5)));
        return {
            outcomeIndex: posIdx,
            prob: pAbove,
            confidence,
            source: 'coingecko+lognormal',
            rationale: `${coinId} $${q.price.toFixed(0)} vs target $${target.toFixed(0)}, ` +
                `${m.hoursToEnd.toFixed(0)}h, σ≈${(sigmaAnnual * 100).toFixed(0)}%/yr → P(reach)≈${(pAbove * 100).toFixed(0)}%`,
        };
    }

    // --- type 2: daily "up or down" ---
    if (/\bup\b/.test(text) && /\bdown\b/.test(text)) {
        // weak intraday momentum tilt from 24h change; honest near-coinflip.
        const tilt = Math.tanh(q.change24h / 6) * 0.12; // ±0.12 max
        const pUp = clampProb(0.5 + tilt);
        const confidence = 0.5 + Math.min(0.1, Math.abs(tilt)); // 0.5..0.6
        return {
            outcomeIndex: posIdx,
            prob: pUp,
            confidence,
            source: 'coingecko-momentum',
            rationale: `${coinId} 24h ${q.change24h >= 0 ? '+' : ''}${q.change24h.toFixed(1)}% → P(up)≈${(pUp * 100).toFixed(0)}%`,
        };
    }

    return null;
};

// ---- open-meteo weather ----

const CITY_GAZETTEER: Record<string, { lat: number; lon: number; tz: string }> = {
    'new york': { lat: 40.71, lon: -74.01, tz: 'America/New_York' },
    nyc: { lat: 40.71, lon: -74.01, tz: 'America/New_York' },
    'los angeles': { lat: 34.05, lon: -118.24, tz: 'America/Los_Angeles' },
    chicago: { lat: 41.88, lon: -87.63, tz: 'America/Chicago' },
    miami: { lat: 25.76, lon: -80.19, tz: 'America/New_York' },
    london: { lat: 51.51, lon: -0.13, tz: 'Europe/London' },
    paris: { lat: 48.85, lon: 2.35, tz: 'Europe/Paris' },
    moscow: { lat: 55.76, lon: 37.62, tz: 'Europe/Moscow' },
    tokyo: { lat: 35.68, lon: 139.69, tz: 'Asia/Tokyo' },
    dubai: { lat: 25.2, lon: 55.27, tz: 'Asia/Dubai' },
    delhi: { lat: 28.61, lon: 77.21, tz: 'Asia/Kolkata' },
};

const cToF = (c: number): number => (c * 9) / 5 + 32;

// ---- learned forecast-error calibration (weather/calibration.json) ----
// Built by weather/build_calibration.py from Open-Meteo ERA5 truth + archived
// forecasts. Replaces the old hand-guessed `sigma = 1.5 * days` with a learned
// per-(city, month, lead) bias + sigma, validated on a 2025+ hold-out (Brier
// −7.6% vs the old formula at lead 1; far larger gains at multi-day leads, where
// the old formula over-estimated error ~2.5x). Falls back to the old formula for
// any city/date the model doesn't cover.

interface CalibMonth {
    bias: number;
    sigma1: number;
    n?: number;
}
interface CalibRecent {
    bias: number;
    sigma1: number;
    asof?: string;
}
interface CalibCity {
    aliases?: string[];
    lat?: number;
    lon?: number;
    months: Record<string, CalibMonth>;
    recent?: CalibRecent;
    /** held-out quality gate: only `pass` cities are tradeable (good data +
     *  skillful + well-calibrated). Set by weather/build_calibration.py. */
    quality?: { pass: boolean; skill?: number; ece?: number };
}
interface CalibData {
    lead_shape: Record<string, number>;
    fallback: { bias: number; sigma1: number };
    cities: Record<string, CalibCity>;
}

let _calib: CalibData | null | undefined;
const loadCalib = (): CalibData | null => {
    if (_calib !== undefined) return _calib;
    try {
        const p = path.join(__dirname, '..', '..', 'weather', 'calibration.json');
        _calib = JSON.parse(fs.readFileSync(p, 'utf-8')) as CalibData;
    } catch {
        _calib = null;
    }
    return _calib;
};

const asciiKey = (s: string): string =>
    s
        .normalize('NFKD')
        .replace(/[^\x00-\x7f]/g, '') // drop non-ASCII (incl. combining accents): é→e
        .toLowerCase()
        .replace(/-/g, ' ');

/**
 * Detect the market's city from its text using the calibration registry (city
 * aliases + station coords), longest alias first. Falls back to the built-in
 * gazetteer so weather signals still degrade gracefully if calibration.json is
 * missing. The returned coords are the resolution station's, so the live forecast
 * is fetched at the same point the calibration was trained on.
 */
const detectCity = (text: string): { key: string; lat: number; lon: number } | null => {
    const hay = asciiKey(text);
    const cands: Array<{ key: string; alias: string; lat: number; lon: number }> = [];
    const cal = loadCalib();
    if (cal) {
        for (const [key, c] of Object.entries(cal.cities)) {
            if (typeof c.lat !== 'number' || typeof c.lon !== 'number') continue;
            for (const a of c.aliases ?? [key]) {
                cands.push({ key, alias: asciiKey(a), lat: c.lat, lon: c.lon });
            }
        }
    }
    cands.sort((a, b) => b.alias.length - a.alias.length);
    for (const c of cands) if (hay.includes(c.alias)) return { key: c.key, lat: c.lat, lon: c.lon };
    for (const g of Object.keys(CITY_GAZETTEER)) {
        if (hay.includes(g)) return { key: g, lat: CITY_GAZETTEER[g].lat, lon: CITY_GAZETTEER[g].lon };
    }
    return null;
};

/** Learned (bias, sigma) in °C for a city/month/lead, or null if uncovered. */
const weatherCalibration = (
    city: string,
    month: number,
    leadDays: number
): { biasC: number; sigmaC: number } | null => {
    const cal = loadCalib();
    if (!cal) return null;
    const c = cal.cities[city];
    if (!c) return null;
    const mEntry = c.months[String(month)] ?? cal.fallback;
    const lead = Math.max(1, Math.min(6, Math.round(Math.max(leadDays, 1))));
    const shape = cal.lead_shape[String(lead)] ?? 1;
    // Bias: prefer the recent trailing-window estimate (adapts to regime drift,
    // beat the frozen per-month bias in walk-forward eval). Spread: keep the
    // per-month, lead-scaled sigma (more seasonally stable).
    const biasC = c.recent?.bias ?? mEntry.bias ?? cal.fallback.bias;
    const sigma1 = mEntry.sigma1 ?? cal.fallback.sigma1;
    return { biasC, sigmaC: Math.max(0.3, sigma1 * shape) };
};

// ---- CNN weather model (weather/cnn_predictions.json) ----
// Bridge from the torch CNN (weather/cnn_predict.py) — no torch in TS. The CNN
// outputs, per (city, resolution-date), the daily-high forecast-error distribution
// in integer-°C bins around the point forecast `pf`. We turn that into P(high in a
// market bucket). On a 2025+ hold-out this CNN beat the Gaussian calibration by
// ~13% Brier; this path forward-tests whether that sharpness is real edge vs market.

interface CnnPred {
    pf: number;
    probs: number[];
}
interface CnnData {
    _meta: { clip: number; asof?: string };
    preds: Record<string, Record<string, CnnPred>>;
}

let _cnn: CnnData | null | undefined;
const loadCnn = (): CnnData | null => {
    if (_cnn !== undefined) return _cnn;
    try {
        const p = path.join(__dirname, '..', '..', 'weather', 'cnn_predictions.json');
        _cnn = JSON.parse(fs.readFileSync(p, 'utf-8')) as CnnData;
    } catch {
        _cnn = null;
    }
    return _cnn;
};

/** P(daily high lands in [loC, hiC] °C) from the CNN error distribution, or null. */
const cnnBandProb = (city: string, date: string, loC: number, hiC: number): number | null => {
    const cnn = loadCnn();
    const pred = cnn?.preds?.[city]?.[date];
    if (!pred || !Array.isArray(pred.probs)) return null;
    const clip = cnn!._meta.clip;
    const pf = pred.pf;
    const cdf = (x: number): number => {
        if (x === Infinity) return 1;
        if (x === -Infinity) return 0;
        let s = 0;
        for (let e = -clip; e <= clip; e++) {
            const loE = pf + e - 0.5;
            const hiE = pf + e + 0.5;
            const pe = pred.probs[e + clip] ?? 0;
            if (x >= hiE) s += pe;
            else if (x > loE) s += pe * (x - loE);
        }
        return s;
    };
    return clampProb(cdf(hiC) - cdf(loC));
};

/**
 * Parse a temperature market's band into actual-temperature bounds [lo, hi] in
 * the market's display unit. These markets are RANGE buckets, not open
 * thresholds — "be 17°C" means the high lands in the 17° bucket, not ">=17°".
 * The resolution source reports integer degrees, so we widen each reported
 * integer by ±0.5°. Handles buckets ("between 80-81°F", bare "17°C") and open
 * tails ("79°F or below", "26°C or higher").
 */
const parseTempBand = (
    text: string
): { lo: number; hi: number; isF: boolean; label: string } | null => {
    const N = '(\\d{1,3}(?:\\.\\d+)?)';
    // Require the literal word "between" so a slug's year ("...-2026-17c") can't be
    // misread as a range ("26-17"). Real range markets read "between 80-81°F".
    const between = text.match(new RegExp(`between\\s+${N}\\s*(?:-|–|—|to|and)\\s*${N}`));
    const orBelow = text.match(new RegExp(`${N}\\s*(?:°\\s*[fc]|degrees?|°)?\\s*(?:or\\s+)?(?:below|lower|colder)`));
    const orAbove = text.match(new RegExp(`${N}\\s*(?:°\\s*[fc]|degrees?|°)?\\s*(?:or\\s+)?(?:higher|above|warmer)`));
    const cmpBelow = text.match(new RegExp(`(?:below|under|less than|at most|cooler than)\\s+${N}`));
    const cmpAbove = text.match(new RegExp(`(?:above|over|at least|more than|exceeds?|warmer than)\\s+${N}`));
    const single = text.match(new RegExp(`${N}\\s*(?:°\\s*[fc]|°|degrees?|fahrenheit|celsius)`));

    let lo = -Infinity;
    let hi = Infinity;
    let label: string;
    let firstNum: number;
    if (between) {
        const a = parseFloat(between[1]);
        const b = parseFloat(between[2]);
        lo = Math.min(a, b) - 0.5;
        hi = Math.max(a, b) + 0.5;
        firstNum = a;
        label = `${a}–${b}`;
    } else if (orBelow || cmpBelow) {
        firstNum = parseFloat((orBelow || cmpBelow)![1]);
        hi = firstNum + 0.5;
        label = `≤${firstNum}`;
    } else if (orAbove || cmpAbove) {
        firstNum = parseFloat((orAbove || cmpAbove)![1]);
        lo = firstNum - 0.5;
        label = `≥${firstNum}`;
    } else if (single) {
        firstNum = parseFloat(single[1]);
        lo = firstNum - 0.5;
        hi = firstNum + 0.5;
        label = `=${firstNum}`;
    } else {
        return null;
    }
    if (!isFinite(firstNum)) return null;
    const isF = /fahrenheit|°\s*f|\bf\b/.test(text)
        ? true
        : /celsius|°\s*c|\bc\b/.test(text)
          ? false
          : firstNum > 50; // bare number > 50° ≈ Fahrenheit
    return { lo, hi, isF, label };
};

const weatherSignal = async (m: OracleMarket): Promise<Signal | null> => {
    const text = `${m.question} ${m.slug}`.toLowerCase();
    const city = detectCity(`${m.question} ${m.slug}`);
    if (!city) return null;

    // Quality gate: only trade cities whose calibration passed the held-out gate
    // (good station data + skillful + well-calibrated). This is what stops false
    // edges on poorly-modelled cities (e.g. the tropical tail-bucket trades).
    const cityCal = loadCalib()?.cities[city.key];
    if (!cityCal?.quality?.pass) return null;

    // We only model the daily HIGH (calibration is trained on daily max). Skip
    // "lowest temperature" markets rather than emit a wrong signal off the high.
    if (/\b(lowest|coldest)\b|minimum temperature|low temperature/.test(text)) return null;

    const band = parseTempBand(text);
    if (!band) return null;
    const isF = band.isF;

    // resolution date must be within the forecast window
    if (!m.endDate) return null;
    const date = m.endDate.slice(0, 10);
    const days = m.hoursToEnd !== null ? m.hoursToEnd / 24 : 99;
    if (days < -1 || days > 6) return null;

    // --- CNN path (preferred): if weather/cnn_predictions.json has a prediction
    // for this (city, resolution-date), use the CNN bucket probability directly.
    // Sharper than the Gaussian on hold-out; this is the live forward test. ---
    const fToC = (f: number): number =>
        f === Infinity || f === -Infinity ? f : ((f - 32) * 5) / 9;
    const loC = isF ? fToC(band.lo) : band.lo;
    const hiC = isF ? fToC(band.hi) : band.hi;
    const cnnP = cnnBandProb(city.key, date, loC, hiC);
    if (cnnP !== null) {
        return {
            outcomeIndex: findPositiveOutcome(m),
            prob: cnnP,
            confidence: Math.max(0.6, Math.min(0.85, 0.85 - days * 0.02)),
            source: 'open-meteo+cnn',
            rationale: `${city.key} CNN P(high in ${band.label}°${isF ? 'F' : 'C'})≈${(cnnP * 100).toFixed(0)}% on ${date}`,
        };
    }

    try {
        const { data } = await http.get('https://api.open-meteo.com/v1/forecast', {
            params: {
                latitude: city.lat,
                longitude: city.lon,
                daily: 'temperature_2m_max',
                timezone: 'auto',
                start_date: date,
                end_date: date,
            },
        });
        const arr: number[] = data?.daily?.temperature_2m_max || [];
        if (!arr.length || !isFinite(arr[0])) return null;
        const forecastC = arr[0];
        const month = parseInt(date.slice(5, 7), 10);
        const calib = weatherCalibration(city.key, month, days);

        // Calibrated path: bias-correct the forecast and use the learned, lead-
        // scaled sigma. Fallback path: the old hand-guessed sigma = 1.5°C/day.
        let forecastVal: number;
        let sigma: number;
        if (calib) {
            const fcC = forecastC + calib.biasC;
            forecastVal = isF ? cToF(fcC) : fcC;
            sigma = calib.sigmaC * (isF ? 1.8 : 1);
        } else {
            forecastVal = isF ? cToF(forecastC) : forecastC;
            sigma = Math.max(1.5, 1.5 * Math.max(days, 0.5)) * (isF ? 1.8 : 1);
        }

        const posIdx = findPositiveOutcome(m); // the "Yes"/positive outcome
        // P(high lands in the market's band) under N(forecastVal, sigma).
        const cdf = (x: number): number =>
            x === Infinity ? 1 : x === -Infinity ? 0 : normCdf((x - forecastVal) / sigma);
        const prob = clampProb(cdf(band.hi) - cdf(band.lo));
        // A calibrated model is genuinely informative further out, so decay trust
        // more gently than the old formula did.
        const confidence = calib
            ? Math.max(0.6, Math.min(0.82, 0.82 - days * 0.025))
            : Math.max(0.55, Math.min(0.8, 0.8 - days * 0.04));
        return {
            outcomeIndex: posIdx,
            prob,
            confidence,
            source: calib ? 'open-meteo+calib' : 'open-meteo',
            rationale:
                `${city.key} high ${forecastVal.toFixed(1)}°${isF ? 'F' : 'C'}` +
                `${calib ? ` (bias-adj, σ=${sigma.toFixed(1)})` : ''} band ${band.label}° on ${date}` +
                ` → P(Yes)≈${(prob * 100).toFixed(0)}%`,
        };
    } catch {
        return null;
    }
};

/** Compute an independent signal for a market, or null if we can't model it. */
export const computeSignal = async (m: OracleMarket): Promise<Signal | null> => {
    if (m.outcomes.length !== 2) return null; // only binary for now
    if (m.category === 'crypto') return cryptoSignal(m);
    if (m.category === 'weather') return weatherSignal(m);
    return null;
};
