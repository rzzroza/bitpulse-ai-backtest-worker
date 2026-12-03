'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  YEAR_MS, MAX_REQUESTS_PER_RUN, MAX_TRIALS_PER_RUN, validateCandle, validateCoverage,
  acquireHistory, seededRandom, stableHash, loadModules, candidateCatalog, nextSearch,
  publicSnapshot, evaluateCandidate,
} = require('../src/worker.js');
const sourceDir = process.env.BITPULSE_SOURCE_DIR || '../../BitPluse/src';
const start = Date.UTC(2018, 0, 1);
function candles(n, offset = 0) {
  return Array.from({ length: n }, (_, i) => {
    const time = start + i * 86400000;
    const close = 100 + Math.sin(i / 13) * 5 + i * 0.01 + offset;
    return { time, closeTime: time + 86399999, open: close * 0.999, high: close * 1.01, low: close * 0.99, close, volume: 100 + i % 7 };
  });
}

test('candle schema rejects malformed OHLC and incomplete fields', () => {
  assert.equal(validateCandle(candles(1)[0]), true);
  assert.equal(validateCandle({ ...candles(1)[0], high: 1 }), false);
  assert.equal(validateCandle({ ...candles(1)[0], volume: NaN }), false);
});

test('coverage requires five complete contiguous years and rejects gaps', () => {
  const now = start + 2200 * 86400000;
  const fiveYears = candles(1827);
  assert.ok(validateCoverage(fiveYears, now).years >= 5);
  assert.throws(() => validateCoverage(fiveYears.slice(0, 100), now), /minimal 5/);
  const gap = fiveYears.slice(); gap.splice(40, 1);
  assert.throws(() => validateCoverage(gap, now), /Gap/);
  assert.throws(() => validateCoverage(fiveYears.map((c, i) => i === 4 ? { ...c, closeTime: now + 1 } : c), now), /invalid atau belum selesai/);
});

test('MEXC acquisition observes per-run request cap and serial cadence', async () => {
  const now = Date.UTC(2026, 0, 2);
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const q = new URL(url).searchParams;
    const a = Number(q.get('startTime')), b = Number(q.get('endTime'));
    const rows = [];
    for (let t = a; t <= b; t += 86400000) rows.push([t, '100', '101', '99', '100', '10', t + 86399999, '1000']);
    return { ok: true, status: 200, json: async () => rows };
  };
  const prior = candles(1900).map((c) => ({ ...c, closeTime: c.time + 86399999 }));
  // Requested window is recent; old cache intentionally leaves the current tail missing.
  await assert.rejects(acquireHistory({ prior: [], now, fetchImpl, maxRequests: 1, delay: async () => {} }), /Batas request/);
  assert.equal(calls, 1);
  await assert.rejects(acquireHistory({ prior, now, fetchImpl, maxRequests: MAX_REQUESTS_PER_RUN + 1 }), /invalid/);
  assert.ok(MAX_TRIALS_PER_RUN <= 20);
});

test('seeded search is reproducible, unique per batch, and bounded', () => {
  const modules = loadModules(sourceDir);
  const catalog = candidateCatalog(modules.Strategy);
  assert.ok(catalog.length >= 10);
  const a = nextSearch({ phase: 'double', rngState: 12345, testedKeys: [] }, catalog, 8);
  const b = nextSearch({ phase: 'double', rngState: 12345, testedKeys: [] }, catalog, 8);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.candidates.length, 8);
  assert.equal(new Set(a.candidates.map(stableHash)).size, 8);
  assert.ok(a.testedKeys.length <= 50000);
  assert.equal(nextSearch({ phase: 'triple', rngState: 9, testedKeys: [] }, catalog, 100).candidates.length, 100);
  assert.equal(nextSearch({ phase: 'single', stageTrials: 127, rngState: 9, testedKeys: [] }, catalog, 16).phase, 'double');
  assert.equal(nextSearch({ phase: 'double', stageTrials: 511, rngState: 9, testedKeys: [] }, catalog, 16).phase, 'triple');
  assert.equal(nextSearch({ phase: 'triple', stageTrials: 1023, rngState: 9, testedKeys: [] }, catalog, 16).phase, 'single');
});

test('strategy signals are causal and BitPulse runtime is used without future bars', () => {
  const modules = loadModules(sourceDir);
  const full = candles(800);
  const spec = { family: 'single', id: 'ema', config: { fast: 8, slow: 21 } };
  const expected = modules.Strategy.calculateSignals(full.slice(0, 400), spec);
  const actual = modules.Strategy.calculateSignals(full, spec);
  assert.deepEqual(actual.enter.slice(0, 400), expected.enter);
  assert.deepEqual(actual.exit.slice(0, 400), expected.exit);
  const result = evaluateCandidate(modules, full, spec);
  assert.ok(result && Number.isFinite(result.outOfSamplePct));
});

test('public snapshot strips spec, candle history, trade logs, and private state', () => {
  const snapshot = publicSnapshot({ state: { phase: 'double', totalTrials: 2, stageTrials: 2, seed: 'x' }, coverage: { years: 5.2, candles: candles(1827), start, end: start + 1826 * 86400000 }, leaderboard: [{ spec: { secret: 'private' }, family: 'single', name: 'EMA', returnPct: 2, benchmarkPct: 5, maxDrawdownPct: 3, outOfSamplePct: -1, trades: 4, score: 0.1 }] });
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes('secret'), false);
  assert.equal(snapshot.coverage.candles, 1827);
  assert.equal(Array.isArray(snapshot.coverage.candles), false);
  assert.equal(text.includes('tradeLog'), false);
  assert.equal(snapshot.leaderboard[0].rank, 1);
  assert.equal(snapshot.coverage.complete, true);
});
