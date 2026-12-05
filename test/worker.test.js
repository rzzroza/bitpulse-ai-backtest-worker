"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  YEAR_MS,
  MAX_REQUESTS_PER_RUN,
  MAX_TRIALS_PER_RUN,
  validateCandle,
  validateCoverage,
  acquireHistory,
  seededRandom,
  stableHash,
  trialHash,
  INTERVALS,
  loadModules,
  candidateCatalog,
  nextSearch,
  publicSnapshot,
  evaluateCandidate,
  evaluateCandidateDetailed,
  publicCandidateRecord,
  backtestRange,
} = require("../src/worker.js");
const sourceDir = process.env.BITPULSE_SOURCE_DIR || "../../BitPluse/src";
const start = Date.UTC(2018, 0, 1);
function candles(n, offset = 0) {
  return Array.from({ length: n }, (_, i) => {
    const time = start + i * 86400000;
    const close = 100 + Math.sin(i / 13) * 5 + i * 0.01 + offset;
    return {
      time,
      closeTime: time + 86399999,
      open: close * 0.999,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 100 + (i % 7),
    };
  });
}

test("candle schema rejects malformed OHLC and incomplete fields", () => {
  assert.equal(validateCandle(candles(1)[0]), true);
  assert.equal(validateCandle({ ...candles(1)[0], high: 1 }), false);
  assert.equal(validateCandle({ ...candles(1)[0], volume: NaN }), false);
});

test("coverage requires five complete contiguous years and rejects gaps", () => {
  const now = start + 2200 * 86400000;
  const fiveYears = candles(1827);
  assert.ok(validateCoverage(fiveYears, now).years >= 5);
  assert.throws(
    () => validateCoverage(fiveYears.slice(0, 100), now),
    /minimal 5/,
  );
  const gap = fiveYears.slice();
  gap.splice(40, 1);
  assert.throws(() => validateCoverage(gap, now), /Gap/);
  assert.throws(
    () =>
      validateCoverage(
        fiveYears.map((c, i) => (i === 4 ? { ...c, closeTime: now + 1 } : c)),
        now,
      ),
    /invalid atau belum selesai/,
  );
});

test("MEXC acquisition observes per-run request cap and serial cadence", async () => {
  const now = Date.UTC(2026, 0, 2);
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const q = new URL(url).searchParams;
    const a = Number(q.get("startTime")),
      b = Number(q.get("endTime"));
    const rows = [];
    for (let t = a; t <= b; t += 86400000)
      rows.push([t, "100", "101", "99", "100", "10", t + 86399999, "1000"]);
    return { ok: true, status: 200, json: async () => rows };
  };
  const prior = candles(1900).map((c) => ({
    ...c,
    closeTime: c.time + 86399999,
  }));
  // Requested window is recent; old cache intentionally leaves the current tail missing.
  const partial = await acquireHistory({
    prior: [],
    now,
    fetchImpl,
    maxRequests: 1,
    delay: async () => {},
  });
  assert.equal(partial.requests, 1);
  assert.equal(partial.complete, false);
  assert.equal(partial.candles.length, 500);
  assert.equal(calls, 1);
  await assert.rejects(
    acquireHistory({
      prior,
      now,
      fetchImpl,
      maxRequests: MAX_REQUESTS_PER_RUN + 1,
    }),
    /invalid/,
  );
  assert.equal(MAX_TRIALS_PER_RUN, 24);
});

test("seeded search is reproducible, unique per batch, and bounded", () => {
  const modules = loadModules(sourceDir);
  const catalog = candidateCatalog(modules.Strategy);
  assert.ok(catalog.length >= 10);
  const a = nextSearch(
    { phase: "double", rngState: 12345, testedKeys: [] },
    catalog,
    8,
  );
  const b = nextSearch(
    { phase: "double", rngState: 12345, testedKeys: [] },
    catalog,
    8,
  );
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.candidates.length, 8);
  assert.equal(new Set(a.candidates.map(stableHash)).size, 8);
  assert.ok(a.testedKeys.length <= 50000);
  assert.equal(
    nextSearch({ phase: "triple", rngState: 9, testedKeys: [] }, catalog, 100)
      .candidates.length,
    MAX_TRIALS_PER_RUN,
  );
  assert.equal(
    nextSearch({ phase: "triple", rngState: 9, testedKeys: [] }, catalog, 0)
      .phase,
    "triple",
  );
  assert.equal(
    nextSearch(
      {
        phase: "single",
        stageTrials: catalog.length - 1,
        rngState: 9,
        testedKeys: [],
      },
      catalog,
      16,
    ).phase,
    "double",
  );
  assert.equal(
    nextSearch(
      { phase: "double", stageTrials: 511, rngState: 9, testedKeys: [] },
      catalog,
      16,
    ).phase,
    "triple",
  );
  assert.equal(
    nextSearch(
      { phase: "triple", stageTrials: 1023, rngState: 9, testedKeys: [] },
      catalog,
      16,
    ).phase,
    "single",
  );
});

test("adaptive sampling is deterministic for the same seed and private performance state", () => {
  const catalog = ["a", "b", "c", "d"].map((id) => ({ id, config: {} }));
  Object.defineProperty(catalog, "strategy", {
    value: {
      indicators: {
        getDefinition: () => ({ fields: [] }),
        getDefaultConfig: () => ({}),
      },
      validateSpec: () => ({ valid: true }),
    },
  });
  const state = { phase: "double", rngState: 77, testedKeys: [] };
  const performance = [
    { id: "a", count: 10, meanScore: 40 },
    { id: "b", count: 10, meanScore: -40 },
  ];
  assert.deepEqual(
    nextSearch(state, catalog, 12, performance),
    nextSearch(state, catalog, 12, performance),
  );
});

test("timeframe-aware trial identity allows cross-timeframe comparison but prevents same-timeframe repeats", () => {
  const spec = { family: "single", id: "ema", config: { fast: 8, slow: 21 } };
  assert.deepEqual(INTERVALS, ["15m", "1h", "4h", "1d"]);
  assert.notEqual(trialHash(spec, "15m"), trialHash(spec, "1h"));
  assert.equal(trialHash(spec, "4h"), trialHash(spec, "4h"));
  assert.throws(() => trialHash(spec, "5m"), /Timeframe/);
  const modules = loadModules(sourceDir),
    catalog = candidateCatalog(modules.Strategy);
  const tested = new Set();
  const options = { interval: "15m", hasTested: (key) => tested.has(key) };
  const first = nextSearch(
    { phase: "double", rngState: 12345, testedKeys: [] },
    catalog,
    8,
    [],
    options,
  );
  for (const candidate of first.candidates)
    tested.add(trialHash(candidate, "15m"));
  const second = nextSearch(
    { phase: "double", rngState: first.rngState, testedKeys: [] },
    catalog,
    8,
    [],
    options,
  );
  assert.ok(
    second.candidates.every(
      (candidate) => !tested.has(trialHash(candidate, "15m")),
    ),
  );
  const otherInterval = nextSearch(
    { phase: "double", rngState: 12345, testedKeys: [] },
    catalog,
    8,
    [],
    { interval: "1h", hasTested: (key) => tested.has(key) },
  );
  assert.equal(otherInterval.candidates.length, 8);
});

test("poor/failed components are downweighted, promising components matter, and exploration remains", () => {
  const catalog = ["a", "b", "c", "d"].map((id) => ({ id, config: {} }));
  Object.defineProperty(catalog, "strategy", {
    value: {
      indicators: {
        getDefinition: () => ({ fields: [] }),
        getDefaultConfig: () => ({}),
      },
      validateSpec: () => ({ valid: true }),
    },
  });
  const perf = [
    { id: "a", count: 100, meanScore: 50 },
    { id: "b", count: 100, meanScore: -50 },
  ];
  const outcomes = { a: 0, b: 0, c: 0, d: 0 };
  for (let seed = 1; seed <= 250; seed++)
    for (const item of nextSearch(
      { phase: "double", rngState: seed, testedKeys: [] },
      catalog,
      1,
      perf,
    ).candidates[0].components)
      outcomes[item.id]++;
  assert.ok(outcomes.a > outcomes.b, JSON.stringify(outcomes));
  assert.ok(
    outcomes.b > 0 && outcomes.c > 0 && outcomes.d > 0,
    JSON.stringify(outcomes),
  );
});

test("adaptive sampler bounds quota and safely ignores invalid performance records", () => {
  const catalog = ["a", "b", "c"].map((id) => ({ id, config: {} }));
  Object.defineProperty(catalog, "strategy", {
    value: {
      indicators: {
        getDefinition: () => ({ fields: [] }),
        getDefaultConfig: () => ({}),
      },
      getDefaultConfig: () => ({}),
      validateSpec: () => ({ valid: true }),
    },
  });
  const state = { phase: "double", rngState: 123, testedKeys: [] };
  assert.ok(
    nextSearch(state, catalog, 999, [
      { id: "a", count: Infinity, meanScore: NaN },
    ]).candidates.length <= MAX_TRIALS_PER_RUN,
  );
  assert.doesNotThrow(() => nextSearch(state, catalog, -1, null));
  assert.doesNotThrow(() =>
    nextSearch(state, catalog, 2, [
      { id: "a", count: -1, meanScore: Infinity },
    ]),
  );
});

test("Single stage covers every supported runtime indicator before composing pairs", () => {
  const modules = loadModules(sourceDir);
  const catalog = candidateCatalog(modules.Strategy);
  const supported = modules.Strategy.availableDefinitions().filter(
    (definition) => definition.supported !== false,
  );
  const unsupported = modules.Strategy.availableDefinitions().filter(
    (definition) => definition.supported === false,
  );
  assert.equal(catalog.length, supported.length);
  assert.ok(
    unsupported.some(
      (definition) => definition.id === "s-funding-rate-open-interest",
    ),
  );
  assert.ok(
    unsupported.some((definition) => definition.id === "s-mvrv-z-score"),
  );
  for (const item of catalog)
    assert.equal(modules.Strategy.validateSpec(item).valid, true, item.id);

  let state = {
    phase: "single",
    stageTrials: 0,
    rngState: 9321,
    testedKeys: [],
    singleCoverage: [],
  };
  const seen = [];
  const seenCandidates = [];
  let batches = 0;
  while (state.phase === "single" && batches++ < 20) {
    const batch = nextSearch(state, catalog, 16);
    seenCandidates.push(...batch.candidates);
    seen.push(...batch.candidates.map((candidate) => candidate.id));
    state = batch;
  }
  assert.equal(state.phase, "double");
  assert.equal(seen.length, catalog.length);
  assert.deepEqual(new Set(seen), new Set(catalog.map((item) => item.id)));
  assert.equal(new Set(seen).size, seen.length);
  for (const candidate of seenCandidates) {
    const definition = catalog.find((item) => item.id === candidate.id);
    assert.deepEqual(
      candidate.config,
      definition.config,
      `${candidate.id} baseline must use defaults`,
    );
  }
});

test("strategy signals are causal and BitPulse runtime is used without future bars", () => {
  const modules = loadModules(sourceDir);
  const full = candles(800);
  const spec = { family: "single", id: "ema", config: { fast: 8, slow: 21 } };
  const expected = modules.Strategy.calculateSignals(full.slice(0, 400), spec);
  const actual = modules.Strategy.calculateSignals(full, spec);
  assert.deepEqual(actual.enter.slice(0, 400), expected.enter);
  assert.deepEqual(actual.exit.slice(0, 400), expected.exit);
  const result = evaluateCandidate(modules, full, spec);
  assert.ok(result && Number.isFinite(result.outOfSamplePct));
});

test("candidate detail retains computable below-minimum metrics while legacy evaluator ranks only qualified", () => {
  const modules = loadModules(sourceDir);
  const result = evaluateCandidateDetailed(modules, candles(800), {
    family: "single",
    id: "ema",
    config: { fast: 8, slow: 21 },
  });
  assert.ok(["qualified", "below_minimum_trades"].includes(result.status));
  assert.ok(result.result && Number.isFinite(result.result.trades));
  if (result.status === "below_minimum_trades")
    assert.equal(
      evaluateCandidate(modules, candles(800), result.result.spec),
      null,
    );
});

test("public trial candidate uses whitelist and excludes raw/private data", () => {
  const modules = loadModules(sourceDir);
  const spec = {
    family: "single",
    id: "ema",
    config: { fast: 8, slow: 21 },
    privateCheckpoint: "do-not-publish",
  };
  const record = publicCandidateRecord(modules, spec, {
    status: "not_computable",
    reason: "bad spec",
    result: null,
  });
  assert.deepEqual(
    Object.keys(record).sort(),
    [
      "id",
      "interval",
      "family",
      "name",
      "configuration",
      "status",
      "reason",
      "returnPct",
      "benchmarkPct",
      "maxDrawdownPct",
      "outOfSamplePct",
      "score",
      "trades",
    ].sort(),
  );
  assert.equal(record.interval, "1d");
  assert.match(record.id, /^[a-f0-9]{64}$/);
  assert.equal(record.configuration.privateCheckpoint, undefined);
  assert.equal(record.returnPct, null);
  assert.equal(JSON.stringify(record).includes("candles"), false);
  assert.equal(JSON.stringify(record).includes("checkpoint"), false);
});

test("batch cap is exact and public snapshot excludes non-qualified candidates", () => {
  assert.equal(MAX_TRIALS_PER_RUN, 24);
  const modules = loadModules(sourceDir),
    catalog = candidateCatalog(modules.Strategy);
  assert.equal(
    nextSearch({ phase: "triple", rngState: 9, testedKeys: [] }, catalog, 100)
      .candidates.length,
    24,
  );
  const snapshot = publicSnapshot({
    state: { phase: "single" },
    leaderboard: [
      { spec: { family: "single" }, name: "no", eligible: false, score: 10 },
      {
        spec: { family: "single" },
        name: "yes",
        eligible: true,
        returnPct: 1,
        benchmarkPct: 1,
        maxDrawdownPct: 1,
        outOfSamplePct: 1,
        trades: 8,
        score: 1,
      },
    ],
  });
  assert.deepEqual(
    snapshot.leaderboard.map((x) => x.name),
    ["yes"],
  );
});

test("Buy & Hold benchmark uses the same start date for strategies with different warm-ups", () => {
  const series = candles(30);
  const Strategy = {
    calculateSignals: (input) => ({
      enter: Array(input.length).fill(false),
      exit: Array(input.length).fill(false),
    }),
  };
  const common = {
    Strategy,
    Report: {},
    Engine: {},
    candles: series,
    spec: {},
    endExclusive: series.length,
    benchmarkStartIndex: 0,
  };
  const shortWarmup = backtestRange({ ...common, startIndex: 3 });
  const longWarmup = backtestRange({ ...common, startIndex: 12 });
  assert.equal(shortWarmup.benchmarkPct, longWarmup.benchmarkPct);
  assert.equal(shortWarmup.returnPct, longWarmup.returnPct);
});

test("every supported indicator returns aligned, causal signals and a valid warm-up", () => {
  const modules = loadModules(sourceDir);
  const allCandles = candles(1900);
  const prefixLength = 1700;
  const prefix = allCandles.slice(0, prefixLength);
  const definitions = modules.Strategy.availableDefinitions().filter(
    (definition) => definition.supported !== false,
  );
  for (const definition of definitions) {
    const spec = {
      family: "single",
      id: definition.id,
      config: modules.Strategy.indicators.getDefaultConfig(definition.id) || {},
    };
    assert.equal(
      modules.Strategy.validateSpec(spec).valid,
      true,
      definition.id,
    );
    const warmup = modules.Strategy.requiredWarmup(spec);
    assert.ok(
      Number.isSafeInteger(warmup) && warmup >= 0 && warmup < prefixLength,
      `${definition.id}: warm-up ${warmup}`,
    );
    const fullSignals = modules.Strategy.calculateSignals(allCandles, spec);
    const prefixSignals = modules.Strategy.calculateSignals(prefix, spec);
    for (const key of ["enter", "exit"]) {
      assert.equal(
        fullSignals[key].length,
        allCandles.length,
        `${definition.id}: ${key} full length`,
      );
      assert.equal(
        prefixSignals[key].length,
        prefixLength,
        `${definition.id}: ${key} prefix length`,
      );
      assert.ok(
        fullSignals[key].every((value) => typeof value === "boolean"),
        `${definition.id}: ${key} values`,
      );
      assert.deepEqual(
        fullSignals[key].slice(0, prefixLength),
        prefixSignals[key],
        `${definition.id}: future bars changed ${key}`,
      );
    }
  }
});

test("public snapshot strips spec, candle history, trade logs, and private state", () => {
  const snapshot = publicSnapshot({
    state: {
      phase: "double",
      totalTrials: 72,
      stageTrials: 0,
      seed: "x",
      singleCoverage: ["private-id"],
    },
    coverage: {
      years: 5.2,
      candles: candles(1827),
      start,
      end: start + 1826 * 86400000,
    },
    leaderboard: [
      {
        spec: { secret: "private" },
        family: "single",
        name: "EMA",
        returnPct: 2,
        benchmarkPct: 5,
        maxDrawdownPct: 3,
        outOfSamplePct: -1,
        trades: 4,
        score: 0.1,
      },
    ],
    indicatorCount: 72,
    status: "scheduled",
  });
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes("secret"), false);
  assert.equal(snapshot.coverage.candles, 1827);
  assert.equal(Array.isArray(snapshot.coverage.candles), false);
  assert.equal(text.includes("tradeLog"), false);
  assert.equal(snapshot.leaderboard[0].rank, 1);
  assert.equal(snapshot.coverage.complete, true);
  assert.equal(snapshot.search.availableIndicators, 72);
  assert.equal(snapshot.search.stageLimit, 512);
  assert.equal(snapshot.search.candidatesInStage, 0);
  assert.equal(snapshot.status, "scheduled");
  assert.match(snapshot.note, /bukan proses kontinu/);
  assert.equal(text.includes("singleCoverage"), false);
});

test("multi-timeframe snapshot reports all four independent coverage series", () => {
  const series = INTERVALS.map((interval) => ({
    interval,
    status: "backfilling",
    state: { totalTrials: 0, phase: "single" },
    coverage: {
      years: 0.1,
      candles: 500,
      start: start,
      end: start + 1000,
      complete: false,
    },
    bestCandidate: null,
  }));
  const snapshot = publicSnapshot({
    state: { phase: "single", totalTrials: 0, stageTrials: 0 },
    series,
    leaderboard: [],
    status: "scheduled",
    indicatorCount: 72,
  });
  assert.equal(snapshot.schemaVersion, 3);
  assert.deepEqual(
    snapshot.series.map((item) => item.interval),
    INTERVALS,
  );
  assert.equal(snapshot.universe.totalSeries, 4);
  assert.equal(snapshot.universe.pendingSeries, 4);
  assert.equal(snapshot.leaderboard.length, 0);
});
