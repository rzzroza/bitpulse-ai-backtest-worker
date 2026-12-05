'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');

const YEAR_MS = 365.2425 * 86400000;
const FIVE_YEARS_MS = 5 * YEAR_MS;
const MAX_REQUESTS_PER_RUN = 8;
const MAX_TRIALS_PER_RUN = 16;
const PAGE_SIZE = 500;
const MIN_INTERVAL_MS = 1100;
const MAX_STATE_BYTES = 12 * 1024 * 1024;
const SYMBOL = 'BTCUSDT';
const INTERVAL = '1d';
const INTERVAL_MS = 86400000;
const USER_AGENT = 'BitPulse-AI-Backtest/1.0 (+https://bitpulse-henna.vercel.app/ai-backtest)';

function stableHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function seededRandom(seed) {
  let state = Number(seed) >>> 0;
  if (!state) state = 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function validateCandle(c) {
  return c && Number.isSafeInteger(c.time) && Number.isSafeInteger(c.closeTime) &&
    [c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
    c.open > 0 && c.close > 0 && c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close, c.high) && c.volume >= 0 &&
    c.time % INTERVAL_MS === 0 && c.closeTime >= c.time;
}
function validateCoverage(candles, now, minYears = 5) {
  if (!Array.isArray(candles) || candles.length < 2) throw new Error('Histori kosong/tidak cukup.');
  const complete = candles.filter((c) => validateCandle(c) && c.closeTime < now && c.time + INTERVAL_MS <= now);
  if (complete.length !== candles.length) throw new Error('Histori memuat candle invalid atau belum selesai.');
  for (let i = 1; i < complete.length; i++) {
    if (complete[i].time !== complete[i - 1].time + INTERVAL_MS) throw new Error('Gap/duplikasi candle: seluruh rentang ditolak.');
  }
  const years = (complete.at(-1).time + INTERVAL_MS - complete[0].time) / YEAR_MS;
  if (years < minYears) throw new Error(`Histori lengkap hanya ${years.toFixed(2)} tahun; minimal ${minYears}.`);
  return { candles: complete, years, start: complete[0].time, end: complete.at(-1).closeTime };
}

async function fetchPage(startTime, endTime, fetchImpl = fetch) {
  const url = new URL('https://api.mexc.com/api/v3/klines');
  // MEXC treats an endTime at the candle open as excluding that candle. Use the last millisecond of the requested final candle.
  url.search = new URLSearchParams({ symbol: SYMBOL, interval: INTERVAL, startTime: String(startTime), endTime: String(endTime + INTERVAL_MS - 1), limit: String(PAGE_SIZE) });
  const response = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
  if (response.status === 429 || response.status >= 500) throw new Error(`MEXC_HTTP_${response.status}`);
  if (!response.ok) throw new Error(`MEXC_HTTP_${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE) throw new Error('Respons MEXC tidak sesuai skema/limit.');
  return rows.map((row) => ({ time: Number(row[0]), open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]), closeTime: Number(row[6]) })).filter(validateCandle);
}

async function acquireHistory({ prior = [], now = Date.now(), fetchImpl = fetch, maxRequests = MAX_REQUESTS_PER_RUN, delay = sleep }) {
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS_PER_RUN) throw new Error('Batas request konfigurasi invalid.');
  const latestCompleteOpen = Math.floor(now / INTERVAL_MS) * INTERVAL_MS - INTERVAL_MS;
  const requiredStart = Math.floor((latestCompleteOpen - FIVE_YEARS_MS) / INTERVAL_MS) * INTERVAL_MS;
  const byTime = new Map();
  for (const c of prior) if (validateCandle(c) && c.closeTime < now && c.time + INTERVAL_MS <= now) byTime.set(c.time, c);
  let requests = 0;
  let cursor = requiredStart;
  while (cursor <= latestCompleteOpen) {
    const nextStored = byTime.get(cursor);
    if (nextStored) { cursor += INTERVAL_MS; continue; }
    if (requests >= maxRequests) throw new Error('Batas request per-run tercapai; lanjutkan pada siklus berikutnya.');
    const end = Math.min(latestCompleteOpen, cursor + (PAGE_SIZE - 1) * INTERVAL_MS);
    if (requests) await delay(MIN_INTERVAL_MS);
    const page = await fetchPage(cursor, end, fetchImpl);
    requests += 1;
    if (!page.length) throw new Error('Halaman histori kosong; hentikan dan coba siklus berikutnya.');
    for (const candle of page) if (candle.time >= cursor && candle.time <= end && candle.closeTime < now) byTime.set(candle.time, candle);
    const last = Math.max(...page.filter((c) => c.time >= cursor && c.time <= end).map((c) => c.time));
    if (!Number.isFinite(last) || last < cursor) throw new Error('Pagination MEXC tidak bergerak maju.');
    cursor = last + INTERVAL_MS;
  }
  const candles = [...byTime.values()].filter((c) => c.time >= requiredStart && c.time <= latestCompleteOpen).sort((a, b) => a.time - b.time);
  const coverage = validateCoverage(candles, now, 5);
  return { ...coverage, requests, source: 'MEXC Spot public API /api/v3/klines', fetchedAt: new Date(now).toISOString() };
}

function loadModules(sourceDir) {
  if (!sourceDir) throw new Error('BITPULSE_SOURCE_DIR wajib diatur.');
  const resolve = (name) => require(path.resolve(sourceDir, name));
  const core = resolve('indicator-core.js');
  const extend = resolve('indicator-extensions.js');
  const Strategy = resolve('strategy-runtime.js');
  const Report = resolve('backtest-report.js');
  const Engine = resolve('backtest-engine.js');
  const Indicators = extend(core);
  return { Indicators, Strategy, Report, Engine };
}

function candidateCatalog(Strategy) {
  const definitions = Strategy.availableDefinitions().filter((x) => x.supported !== false);
  const ids = [...new Set(definitions.map((x) => x.id))].filter((id) => Strategy.validateSpec({ family: 'single', id, config: {} }).valid);
  const catalog = ids.map((id) => ({ family: 'single', id, config: Strategy.indicators.getDefaultConfig(id) || {} }));
  Object.defineProperty(catalog, 'strategy', { value: Strategy, enumerable: false });
  return catalog;
}

function randomConfig(Strategy, id, random) {
  const definition = Strategy.indicators.getDefinition(id);
  const defaults = Strategy.indicators.getDefaultConfig(id) || {};
  const config = { ...defaults };
  for (const field of definition?.fields || []) {
    if (field.type === 'select') continue;
    // Pick a nearby value most often, while retaining occasional broad exploration.
    const span = Math.floor((field.max - field.min) / field.step);
    const base = Math.round((Number(defaults[field.id]) - field.min) / field.step);
    const offset = random() < 0.75 ? Math.round((random() * 2 - 1) * Math.max(1, Math.ceil(span * 0.12))) : Math.floor(random() * (span + 1));
    const index = Math.max(0, Math.min(span, base + offset));
    config[field.id] = Number((field.min + index * field.step).toFixed(8));
  }
  return Strategy.validateSpec({ family: 'single', id, config }).valid ? config : defaults;
}

function createCandidate(family, catalog, random, performance = []) {
  if (family === 'single') {
    const item = weightedItem(catalog, random, performance);
    return item ? { family: 'single', id: item.id, config: randomConfig(catalog.strategy, item.id, random) } : null;
  }
  const count = family === 'double' ? 2 : 3;
  if (catalog.length < count) return null;
  const chosen = new Set();
  while (chosen.size < count) {
    const available = catalog.filter((item) => !chosen.has(item.id));
    chosen.add(weightedItem(available, random, performance).id);
  }
  return { family, operator: random() < 0.5 ? 'and' : 'or', components: [...chosen].sort().map((id) => ({ id, config: randomConfig(catalog.strategy, id, random) })) };
}

// Private aggregates are keyed only by component id. Weight floor preserves exploration.
function componentWeight(id, performance = []) {
  const item = Array.isArray(performance) ? performance.find((x) => x && x.id === id) : null;
  if (!item || !Number.isFinite(item.meanScore) || !Number.isFinite(item.count) || item.count <= 0) return 1;
  const quality = Math.max(-50, Math.min(50, item.meanScore));
  const confidence = item.count / (item.count + 3);
  return Math.max(0.2, Math.min(3, 1 + Math.tanh(quality / 25) * confidence));
}

function weightedItem(items, random, performance) {
  const weights = items.map((item) => componentWeight(item.id, performance));
  let target = random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < items.length; i++) {
    target -= weights[i];
    if (target < 0) return items[i];
  }
  return items.at(-1);
}

function backtestRange({ Strategy, Report, Engine, candles, spec, startIndex, endExclusive, benchmarkStartIndex = startIndex, feePct = 0.1, slippagePct = 0.05 }) {
  const signals = Strategy.calculateSignals(candles, spec);
  let cash = 10000, quantity = 0, position = null, peak = cash, maxDrawdown = 0, trades = 0;
  const fee = feePct / 100, slippage = slippagePct / 100;
  for (let i = startIndex; i < endExclusive - 1; i++) {
    const next = candles[i + 1];
    if (!position && signals.enter[i]) {
      position = Report.openPosition({ time: next.time, price: next.open, capital: cash, feeRate: fee, slippageRate: slippage });
      quantity = position.quantity; cash = 0;
    } else if (position && signals.exit[i]) {
      const closed = Report.closePosition(position, { time: next.time, price: next.open, feeRate: fee, slippageRate: slippage, reason: 'signal' });
      cash = closed.proceeds; position = null; quantity = 0; trades++;
    }
    const equity = position ? quantity * next.close : cash;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
  }
  const last = candles[endExclusive - 1];
  if (position) {
    cash = Report.closePosition(position, { time: last.closeTime, price: last.close, feeRate: fee, slippageRate: slippage, reason: 'period_end' }).proceeds;
    trades++;
  }
  const first = candles[benchmarkStartIndex];
  const bhQty = 10000 / (first.open * (1 + slippage) * (1 + fee));
  const benchmark = (bhQty * last.close * (1 - slippage) * (1 - fee) / 10000 - 1) * 100;
  return { returnPct: (cash / 10000 - 1) * 100, benchmarkPct: benchmark, maxDrawdownPct: maxDrawdown * 100, trades };
}

function evaluateCandidate(modules, candles, spec) {
  const { Strategy, Report, Engine } = modules;
  if (!Strategy.validateSpec(spec).valid) return null;
  const warmup = Strategy.requiredWarmup(spec);
  const split = Math.floor(candles.length * 0.6);
  const minimum = Math.max(warmup + 20, 120);
  if (split < minimum || candles.length - split < minimum) return null;
  const is = backtestRange({ Strategy, Report, Engine, candles, spec, startIndex: warmup, endExclusive: split });
  const oos = backtestRange({ Strategy, Report, Engine, candles, spec, startIndex: split, endExclusive: candles.length });
  const full = backtestRange({ Strategy, Report, Engine, candles, spec, startIndex: warmup, endExclusive: candles.length, benchmarkStartIndex: 0 });
  // Do not publish tiny-sample hypotheses as ranked candidates.
  if (full.trades < 8 || is.trades < 4 || oos.trades < 2) return null;
  const score = is.returnPct - 0.5 * is.maxDrawdownPct;
  if (![score, full.returnPct, oos.returnPct, full.benchmarkPct, full.maxDrawdownPct].every(Number.isFinite)) return null;
  return { key: stableHash(spec), spec, name: Strategy.describeSpec(spec).name.slice(0, 180), returnPct: full.returnPct, benchmarkPct: full.benchmarkPct, maxDrawdownPct: full.maxDrawdownPct, outOfSamplePct: oos.returnPct, trades: full.trades, score: Math.max(-1e6, Math.min(1e6, score)), _trainReturn: is.returnPct, _trainDrawdown: is.maxDrawdownPct };
}

function nextSearch(state, catalog, trials = MAX_TRIALS_PER_RUN, performance = []) {
  const phases = ['single', 'double', 'triple'];
  const phase = phases.includes(state.phase) ? state.phase : 'single';
  const tested = new Set(state.testedKeys || []);
  const random = seededRandom(state.rngState || 0x42505431);
  const output = [];
  const stageStart = Number.isSafeInteger(state.stageTrials) ? state.stageTrials : 0;
  const trialLimit = Math.min(MAX_TRIALS_PER_RUN, Number.isFinite(trials) ? Math.max(0, Math.floor(trials)) : 0);
  const quota = phase === 'single' ? catalog.length : phase === 'double' ? 512 : 1024;
  const catalogIds = new Set(catalog.map((item) => item.id));
  const singleCoverage = new Set((Array.isArray(state.singleCoverage) ? state.singleCoverage : []).filter((id) => catalogIds.has(id)));
  if (phase === 'single' && stageStart === 0 && catalog.length > 0 && singleCoverage.size === catalog.length) singleCoverage.clear();
  let attempts = 0;
  const attemptLimit = Math.max(100, trialLimit * 100);
  while (output.length < Math.min(trialLimit, quota - stageStart) && attempts++ < attemptLimit) {
    let candidate;
    if (phase === 'single') {
      const remaining = catalog.filter((item) => !singleCoverage.has(item.id));
      if (remaining.length) {
        const item = weightedItem(remaining, random, performance);
        candidate = { family: 'single', id: item.id, config: { ...item.config } };
      } else candidate = createCandidate(phase, catalog, random, performance);
    } else candidate = createCandidate(phase, catalog, random, performance);
    if (!candidate) break;
    const key = stableHash(candidate);
    if (tested.has(key)) continue;
    tested.add(key);
    output.push(candidate);
    if (phase === 'single') singleCoverage.add(candidate.id);
  }
  const rngState = random() * 0x100000000 >>> 0;
  let nextPhase = phase;
  let nextStageTrials = stageStart + output.length;
  if (trialLimit > 0 && (output.length === 0 || nextStageTrials >= quota)) {
    nextPhase = phases[(phases.indexOf(phase) + 1) % phases.length];
    nextStageTrials = 0;
    if (phase === 'triple') singleCoverage.clear();
  }
  return { phase: nextPhase, stageTrials: nextStageTrials, candidates: output, testedKeys: [...tested].slice(-50000), singleCoverage: [...singleCoverage].sort(), rngState };
}

function publicSnapshot({ state, updatedAt = new Date().toISOString(), coverage = null, leaderboard = [], status = 'paused', note, indicatorCount = null }) {
  const stage = ['single', 'double', 'triple'].includes(state.phase) ? state.phase : 'single';
  const stageLimit = stage === 'single'
    ? (Number.isSafeInteger(indicatorCount) ? indicatorCount : null)
    : stage === 'double' ? 512 : 1024;
  return {
    schemaVersion: 1,
    status,
    updatedAt,
    coverage: coverage ? { symbol: SYMBOL, interval: INTERVAL, historyYears: Number(coverage.years.toFixed(3)), candles: coverage.candles.length, complete: true, testStart: new Date(coverage.start).toISOString(), testEnd: new Date(coverage.end).toISOString() } : null,
    search: { stage, trialsTested: state.totalTrials || 0, candidatesInStage: state.stageTrials || 0, stageLimit, seed: String(state.seed || 'bitpulse-v1'), ...(Number.isSafeInteger(indicatorCount) && indicatorCount >= 0 ? { availableIndicators: indicatorCount } : {}) },
    leaderboard: leaderboard.slice(0, 10).map((x, i) => ({ rank: i + 1, family: x.spec.family, name: x.name, returnPct: Number(x.returnPct.toFixed(4)), benchmarkPct: Number(x.benchmarkPct.toFixed(4)), maxDrawdownPct: Number(x.maxDrawdownPct.toFixed(4)), outOfSamplePct: Number(x.outOfSamplePct.toFixed(4)), trades: x.trades, score: Number(x.score.toFixed(4)) })),
    note: note || (status === 'scheduled'
      ? 'Batch selesai. Worker berjalan sesuai jadwal dan bukan proses kontinu; maksimal 16 kandidat diuji per batch. Eksplorasi hipotesis historis; ranking IS tidak membuktikan profit. OOS berulang bukan holdout murni.'
      : 'Eksplorasi hipotesis historis; ranking IS tidak membuktikan profit. Kandidat perlu ≥8 trade total, ≥4 IS, ≥2 OOS. OOS berulang bukan holdout murni. Biaya asumsi 0,10% fee + 0,05% slippage per sisi; Spot long-only; candle harian MEXC.'),
  };
}

async function readJson(file, fallback) {
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_STATE_BYTES) throw new Error('Checkpoint melebihi batas ukuran.');
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

module.exports = { YEAR_MS, FIVE_YEARS_MS, MAX_REQUESTS_PER_RUN, MAX_TRIALS_PER_RUN, PAGE_SIZE, SYMBOL, INTERVAL, stableHash, seededRandom, validateCandle, validateCoverage, fetchPage, acquireHistory, loadModules, candidateCatalog, createCandidate, backtestRange, evaluateCandidate, nextSearch, publicSnapshot, readJson, writeJsonAtomic };
