"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const https = require("node:https");

const YEAR_MS = 365.2425 * 86400000;
const FIVE_YEARS_MS = 5 * YEAR_MS;
const MAX_REQUESTS_PER_RUN = 8;
const MAX_TRIALS_PER_RUN = 24;
const PAGE_SIZE = 500;
const MIN_INTERVAL_MS = 1100;
const MAX_STATE_BYTES = 12 * 1024 * 1024;
const SYMBOL = "BTCUSDT";
const INTERVAL = "1d";
const INTERVALS = ["15m", "1h", "4h", "1d"];
const INTERVAL_MS = Object.freeze({
  "15m": 900000,
  "1h": 3600000,
  "4h": 14400000,
  "1d": 86400000,
});
const USER_AGENT =
  "BitPulse-AI-Backtest/1.0 (+https://bitpulse-henna.vercel.app/ai-backtest)";

function stableHash(value) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}
function trialHash(spec, interval) {
  return stableHash({
    interval: intervalMs(interval) ? interval : INTERVAL,
    spec,
  });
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
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function intervalMs(interval = INTERVAL) {
  const value = INTERVAL_MS[interval];
  if (!value) throw new Error("Timeframe worker tidak didukung.");
  return value;
}
function validateCandle(c, interval = INTERVAL) {
  const step = intervalMs(interval);
  return (
    c &&
    Number.isSafeInteger(c.time) &&
    Number.isSafeInteger(c.closeTime) &&
    [c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
    c.open > 0 &&
    c.close > 0 &&
    c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close, c.high) &&
    c.volume >= 0 &&
    c.time % step === 0 &&
    c.closeTime >= c.time &&
    c.closeTime < c.time + step
  );
}
function validateCoverage(candles, now, minYears = 5, interval = INTERVAL) {
  const step = intervalMs(interval);
  if (!Array.isArray(candles) || candles.length < 2)
    throw new Error("Histori kosong/tidak cukup.");
  const complete = candles.filter(
    (c) =>
      validateCandle(c, interval) && c.closeTime < now && c.time + step <= now,
  );
  if (complete.length !== candles.length)
    throw new Error("Histori memuat candle invalid atau belum selesai.");
  for (let i = 1; i < complete.length; i++)
    if (complete[i].time !== complete[i - 1].time + step)
      throw new Error("Gap/duplikasi candle: seluruh rentang ditolak.");
  const years = (complete.at(-1).time + step - complete[0].time) / YEAR_MS;
  if (years < minYears)
    throw new Error(
      `Histori lengkap hanya ${years.toFixed(2)} tahun; minimal ${minYears}.`,
    );
  return {
    candles: complete,
    years,
    start: complete[0].time,
    end: complete.at(-1).closeTime,
    complete: true,
  };
}
async function fetchPage(
  startTime,
  endTime,
  interval = INTERVAL,
  fetchImpl = fetch,
) {
  if (typeof interval === "function") {
    fetchImpl = interval;
    interval = INTERVAL;
  }
  const step = intervalMs(interval);
  const url = new URL("https://api.mexc.com/api/v3/klines");
  url.search = new URLSearchParams({
    symbol: SYMBOL,
    interval: interval === "1h" ? "60m" : interval,
    startTime: String(startTime),
    endTime: String(endTime + step - 1),
    limit: String(PAGE_SIZE),
  });
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 429 || response.status >= 500)
    throw new Error(`MEXC_HTTP_${response.status}`);
  if (!response.ok) throw new Error(`MEXC_HTTP_${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE)
    throw new Error("Respons MEXC tidak sesuai skema/limit.");
  return rows
    .map((row) => ({
      time: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[6]),
    }))
    .filter((c) => validateCandle(c, interval));
}
async function acquireHistory({
  prior = [],
  now = Date.now(),
  interval = INTERVAL,
  fetchImpl = fetch,
  maxRequests = MAX_REQUESTS_PER_RUN,
  delay = sleep,
}) {
  const step = intervalMs(interval);
  if (
    !Number.isInteger(maxRequests) ||
    maxRequests < 1 ||
    maxRequests > MAX_REQUESTS_PER_RUN
  )
    throw new Error("Batas request konfigurasi invalid.");
  const latestCompleteOpen = Math.floor(now / step) * step - step;
  const requiredStart =
    Math.floor((latestCompleteOpen - FIVE_YEARS_MS) / step) * step;
  const byTime = new Map();
  for (const c of prior)
    if (
      validateCandle(c, interval) &&
      c.closeTime < now &&
      c.time + step <= now
    )
      byTime.set(c.time, c);
  let requests = 0,
    cursor = requiredStart;
  while (cursor <= latestCompleteOpen) {
    if (byTime.has(cursor)) {
      cursor += step;
      continue;
    }
    if (requests >= maxRequests) break;
    const end = Math.min(latestCompleteOpen, cursor + (PAGE_SIZE - 1) * step);
    if (requests) await delay(MIN_INTERVAL_MS);
    const page = await fetchPage(cursor, end, interval, fetchImpl);
    requests++;
    if (!page.length)
      throw new Error(
        "Halaman histori kosong; hentikan dan coba siklus berikutnya.",
      );
    for (const candle of page)
      if (candle.time >= cursor && candle.time <= end && candle.closeTime < now)
        byTime.set(candle.time, candle);
    const last = Math.max(
      ...page
        .filter((c) => c.time >= cursor && c.time <= end)
        .map((c) => c.time),
    );
    if (!Number.isFinite(last) || last < cursor)
      throw new Error("Pagination MEXC tidak bergerak maju.");
    cursor = last + step;
  }
  const candles = [...byTime.values()]
    .filter((c) => c.time >= requiredStart && c.time <= latestCompleteOpen)
    .sort((a, b) => a.time - b.time);
  for (let i = 1; i < candles.length; i++)
    if (candles[i].time !== candles[i - 1].time + step)
      throw new Error(
        "Gap/duplikasi candle pada bagian histori yang sudah diambil.",
      );
  const years =
    candles.length > 1
      ? (candles.at(-1).time + step - candles[0].time) / YEAR_MS
      : 0;
  const complete =
    candles.length > 1 &&
    candles[0].time === requiredStart &&
    candles.at(-1).time === latestCompleteOpen &&
    years >= 5;
  return {
    candles,
    years,
    start: candles[0]?.time ?? null,
    end: candles.at(-1)?.closeTime ?? null,
    complete,
    requests,
    source: "MEXC Spot public API /api/v3/klines",
    fetchedAt: new Date(now).toISOString(),
    requiredStart,
    latestCompleteOpen,
  };
}
function loadModules(sourceDir) {
  if (!sourceDir) throw new Error("BITPULSE_SOURCE_DIR wajib diatur.");
  const resolve = (name) => require(path.resolve(sourceDir, name));
  const core = resolve("indicator-core.js"),
    extend = resolve("indicator-extensions.js"),
    Strategy = resolve("strategy-runtime.js"),
    Report = resolve("backtest-report.js"),
    Engine = resolve("backtest-engine.js");
  return { Indicators: extend(core), Strategy, Report, Engine };
}
function candidateCatalog(Strategy) {
  const definitions = Strategy.availableDefinitions().filter(
    (x) => x.supported !== false,
  );
  const ids = [...new Set(definitions.map((x) => x.id))].filter(
    (id) => Strategy.validateSpec({ family: "single", id, config: {} }).valid,
  );
  const catalog = ids.map((id) => ({
    family: "single",
    id,
    config: Strategy.indicators.getDefaultConfig(id) || {},
  }));
  Object.defineProperty(catalog, "strategy", {
    value: Strategy,
    enumerable: false,
  });
  return catalog;
}
function randomConfig(Strategy, id, random) {
  const definition = Strategy.indicators.getDefinition(id),
    defaults = Strategy.indicators.getDefaultConfig(id) || {},
    config = { ...defaults };
  for (const field of definition?.fields || []) {
    if (field.type === "select") continue;
    const span = Math.floor((field.max - field.min) / field.step),
      base = Math.round((Number(defaults[field.id]) - field.min) / field.step);
    const offset =
      random() < 0.75
        ? Math.round((random() * 2 - 1) * Math.max(1, Math.ceil(span * 0.12)))
        : Math.floor(random() * (span + 1));
    config[field.id] = Number(
      (
        field.min +
        Math.max(0, Math.min(span, base + offset)) * field.step
      ).toFixed(8),
    );
  }
  return Strategy.validateSpec({ family: "single", id, config }).valid
    ? config
    : defaults;
}
function componentWeight(id, performance = []) {
  const item = Array.isArray(performance)
    ? performance.find((x) => x && x.id === id)
    : null;
  if (
    !item ||
    !Number.isFinite(item.meanScore) ||
    !Number.isFinite(item.count) ||
    item.count <= 0
  )
    return 1;
  return Math.max(
    0.2,
    Math.min(
      3,
      1 +
        Math.tanh(Math.max(-50, Math.min(50, item.meanScore)) / 25) *
          (item.count / (item.count + 3)),
    ),
  );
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
function createCandidate(family, catalog, random, performance = []) {
  if (family === "single") {
    const item = weightedItem(catalog, random, performance);
    return item
      ? {
          family: "single",
          id: item.id,
          config: randomConfig(catalog.strategy, item.id, random),
        }
      : null;
  }
  const count = family === "double" ? 2 : 3;
  if (catalog.length < count) return null;
  const chosen = new Set();
  while (chosen.size < count)
    chosen.add(
      weightedItem(
        catalog.filter((item) => !chosen.has(item.id)),
        random,
        performance,
      ).id,
    );
  return {
    family,
    operator: random() < 0.5 ? "and" : "or",
    components: [...chosen].sort().map((id) => ({
      id,
      config: randomConfig(catalog.strategy, id, random),
    })),
  };
}
function backtestRange({
  Strategy,
  Report,
  Engine,
  candles,
  spec,
  startIndex,
  endExclusive,
  benchmarkStartIndex = startIndex,
  feePct = 0.1,
  slippagePct = 0.05,
}) {
  const signals = Strategy.calculateSignals(candles, spec);
  let cash = 10000,
    quantity = 0,
    position = null,
    peak = cash,
    maxDrawdown = 0,
    trades = 0;
  const fee = feePct / 100,
    slippage = slippagePct / 100;
  for (let i = startIndex; i < endExclusive - 1; i++) {
    const next = candles[i + 1];
    if (!position && signals.enter[i]) {
      position = Report.openPosition({
        time: next.time,
        price: next.open,
        capital: cash,
        feeRate: fee,
        slippageRate: slippage,
      });
      quantity = position.quantity;
      cash = 0;
    } else if (position && signals.exit[i]) {
      const closed = Report.closePosition(position, {
        time: next.time,
        price: next.open,
        feeRate: fee,
        slippageRate: slippage,
        reason: "signal",
      });
      cash = closed.proceeds;
      position = null;
      quantity = 0;
      trades++;
    }
    const equity = position ? quantity * next.close : cash;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
  }
  const last = candles[endExclusive - 1];
  if (position) {
    cash = Report.closePosition(position, {
      time: last.closeTime,
      price: last.close,
      feeRate: fee,
      slippageRate: slippage,
      reason: "period_end",
    }).proceeds;
    trades++;
  }
  const first = candles[benchmarkStartIndex],
    bhQty = 10000 / (first.open * (1 + slippage) * (1 + fee));
  const benchmark =
    ((bhQty * last.close * (1 - slippage) * (1 - fee)) / 10000 - 1) * 100;
  return {
    returnPct: (cash / 10000 - 1) * 100,
    benchmarkPct: benchmark,
    maxDrawdownPct: maxDrawdown * 100,
    trades,
  };
}
function evaluateCandidateDetailed(
  modules,
  candles,
  spec,
  interval = INTERVAL,
) {
  const { Strategy, Report, Engine } = modules;
  try {
    if (!Strategy.validateSpec(spec).valid)
      return {
        status: "not_computable",
        reason: "Spec kandidat gagal validasi.",
        result: null,
      };
    const warmup = Strategy.requiredWarmup(spec),
      split = Math.floor(candles.length * 0.6),
      minimum = Math.max(warmup + 20, 120);
    if (split < minimum || candles.length - split < minimum)
      return {
        status: "not_computable",
        reason: "Histori tidak cukup untuk warm-up dan pembagian IS/OOS.",
        result: null,
      };
    const is = backtestRange({
      Strategy,
      Report,
      Engine,
      candles,
      spec,
      startIndex: warmup,
      endExclusive: split,
    });
    const oos = backtestRange({
      Strategy,
      Report,
      Engine,
      candles,
      spec,
      startIndex: split,
      endExclusive: candles.length,
    });
    const full = backtestRange({
      Strategy,
      Report,
      Engine,
      candles,
      spec,
      startIndex: warmup,
      endExclusive: candles.length,
      benchmarkStartIndex: 0,
    });
    const score = is.returnPct - 0.5 * is.maxDrawdownPct;
    if (
      ![
        score,
        full.returnPct,
        oos.returnPct,
        full.benchmarkPct,
        full.maxDrawdownPct,
        full.trades,
        is.trades,
        oos.trades,
      ].every(Number.isFinite)
    )
      return {
        status: "not_computable",
        reason: "Metrik hasil backtest tidak finite.",
        result: null,
      };
    const result = {
      key: trialHash(spec, interval),
      spec,
      interval,
      name: Strategy.describeSpec(spec).name.slice(0, 180),
      returnPct: full.returnPct,
      benchmarkPct: full.benchmarkPct,
      maxDrawdownPct: full.maxDrawdownPct,
      outOfSamplePct: oos.returnPct,
      trades: full.trades,
      score: Math.max(-1e6, Math.min(1e6, score)),
      _trainReturn: is.returnPct,
      _trainDrawdown: is.maxDrawdownPct,
      isTrades: is.trades,
      oosTrades: oos.trades,
    };
    const qualified = full.trades >= 8 && is.trades >= 4 && oos.trades >= 2;
    return {
      status: qualified ? "qualified" : "below_minimum_trades",
      reason: qualified
        ? null
        : `Minimum trade tidak terpenuhi (total ${full.trades}/8, IS ${is.trades}/4, OOS ${oos.trades}/2).`,
      result,
    };
  } catch {
    return {
      status: "not_computable",
      reason: "Evaluasi kandidat gagal saat validasi atau komputasi.",
      result: null,
    };
  }
}
function evaluateCandidate(modules, candles, spec, interval = INTERVAL) {
  const detail = evaluateCandidateDetailed(modules, candles, spec, interval);
  return detail.status === "qualified" ? detail.result : null;
}
function publicCandidateRecord(modules, spec, detail, interval = INTERVAL) {
  const id = trialHash(spec, interval);
  let name =
    spec.family === "single"
      ? spec.id
      : `${spec.family} ${spec.operator || ""}`.trim();
  try {
    if (detail.result?.name) name = detail.result.name;
    else if (modules.Strategy.validateSpec(spec).valid)
      name = modules.Strategy.describeSpec(spec).name.slice(0, 180);
  } catch {}
  const r = detail.result || {};
  const finite = (x) => (Number.isFinite(x) ? x : null);
  const cleanComponent = (component) => {
    const definition = modules.Strategy.indicators.getDefinition(component.id);
    const allowed = new Set(
      (definition?.fields || []).map((field) => field.id),
    );
    const config = Object.fromEntries(
      Object.entries(component.config || {}).filter(
        ([key, value]) =>
          allowed.has(key) &&
          (typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean" ||
            value === null),
      ),
    );
    return { id: component.id, config };
  };
  let configuration;
  if (spec.family === "single")
    configuration = {
      family: "single",
      id: spec.id,
      config: cleanComponent(spec).config,
    };
  else if (
    ["double", "triple"].includes(spec.family) &&
    Array.isArray(spec.components)
  )
    configuration = {
      family: spec.family,
      operator: spec.operator,
      components: spec.components.map(cleanComponent),
    };
  else
    configuration = {
      family: typeof spec.family === "string" ? spec.family : "unknown",
    };
  return {
    id,
    interval,
    family: spec.family,
    name,
    configuration,
    status: detail.status,
    reason: detail.reason ?? null,
    returnPct: finite(r.returnPct),
    benchmarkPct: finite(r.benchmarkPct),
    maxDrawdownPct: finite(r.maxDrawdownPct),
    outOfSamplePct: finite(r.outOfSamplePct),
    score: finite(r.score),
    trades: Number.isSafeInteger(r.trades) ? r.trades : null,
  };
}
function nextSearch(
  state,
  catalog,
  trials = MAX_TRIALS_PER_RUN,
  performance = [],
  options = {},
) {
  const interval = options.interval || INTERVAL;
  intervalMs(interval);
  const phases = ["single", "double", "triple"],
    phase = phases.includes(state.phase) ? state.phase : "single",
    tested = new Set(state.testedKeys || []),
    random = seededRandom(state.rngState || 0x42505431),
    output = [];
  const stageStart = Number.isSafeInteger(state.stageTrials)
      ? state.stageTrials
      : 0,
    trialLimit = Math.min(
      MAX_TRIALS_PER_RUN,
      Number.isFinite(trials) ? Math.max(0, Math.floor(trials)) : 0,
    ),
    quota =
      phase === "single" ? catalog.length : phase === "double" ? 512 : 1024;
  const catalogIds = new Set(catalog.map((item) => item.id)),
    singleCoverage = new Set(
      (Array.isArray(state.singleCoverage) ? state.singleCoverage : []).filter(
        (id) => catalogIds.has(id),
      ),
    );
  if (
    phase === "single" &&
    stageStart === 0 &&
    catalog.length > 0 &&
    singleCoverage.size === catalog.length
  )
    singleCoverage.clear();
  let attempts = 0;
  const attemptLimit = Math.max(100, trialLimit * 100);
  while (
    output.length < Math.min(trialLimit, quota - stageStart) &&
    attempts++ < attemptLimit
  ) {
    let candidate;
    if (phase === "single") {
      const remaining = catalog.filter((item) => !singleCoverage.has(item.id));
      if (remaining.length) {
        const item = weightedItem(remaining, random, performance);
        candidate = {
          family: "single",
          id: item.id,
          config: { ...item.config },
        };
      } else candidate = createCandidate(phase, catalog, random, performance);
    } else candidate = createCandidate(phase, catalog, random, performance);
    if (!candidate) break;
    const key = trialHash(candidate, interval);
    if (
      tested.has(key) ||
      (interval === "1d" && tested.has(stableHash(candidate))) ||
      options.hasTested?.(key, candidate)
    )
      continue;
    tested.add(key);
    output.push(candidate);
    if (phase === "single") singleCoverage.add(candidate.id);
  }
  const rngState = (random() * 0x100000000) >>> 0;
  let nextPhase = phase,
    nextStageTrials = stageStart + output.length;
  if (trialLimit > 0 && (output.length === 0 || nextStageTrials >= quota)) {
    nextPhase = phases[(phases.indexOf(phase) + 1) % phases.length];
    nextStageTrials = 0;
    if (phase === "triple") singleCoverage.clear();
  }
  return {
    phase: nextPhase,
    stageTrials: nextStageTrials,
    candidates: output,
    testedKeys: [...tested].slice(-50000),
    singleCoverage: [...singleCoverage].sort(),
    rngState,
  };
}
function publicSnapshot({
  state,
  updatedAt = new Date().toISOString(),
  coverage = null,
  leaderboard = [],
  status = "paused",
  note,
  indicatorCount = null,
  series = null,
}) {
  if (Array.isArray(series)) {
    const sorted = [...leaderboard]
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
      .slice(0, 10);
    const shaped = series.map((item) => ({
      exchange: "MEXC",
      market: "spot",
      symbol: SYMBOL,
      pair: "BTC/USDT",
      interval: item.interval,
      status: item.status,
      historyYears: item.coverage?.years ?? null,
      candles: item.coverage?.candles ?? null,
      historyStart: item.coverage?.start
        ? new Date(item.coverage.start).toISOString()
        : null,
      historyEnd: item.coverage?.end
        ? new Date(item.coverage.end).toISOString()
        : null,
      complete: item.coverage?.complete === true,
      source: "MEXC Spot public API /api/v3/klines",
      trialsTested: item.state.totalTrials || 0,
      stage: item.state.phase || "single",
      bestCandidate: item.bestCandidate
        ? {
            family: item.bestCandidate.spec.family,
            name: item.bestCandidate.name,
            returnPct: Number(item.bestCandidate.returnPct.toFixed(4)),
            benchmarkPct: Number(item.bestCandidate.benchmarkPct.toFixed(4)),
            maxDrawdownPct: Number(
              item.bestCandidate.maxDrawdownPct.toFixed(4),
            ),
            outOfSamplePct: Number(
              item.bestCandidate.outOfSamplePct.toFixed(4),
            ),
            trades: item.bestCandidate.trades,
            score: Number(item.bestCandidate.score.toFixed(4)),
          }
        : null,
    }));
    return {
      schemaVersion: 3,
      status,
      updatedAt,
      universe: {
        totalSeries: shaped.length,
        spotSeries: shaped.length,
        futuresSeries: 0,
        completeSeries: shaped.filter((x) => x.complete).length,
        insufficientHistorySeries: 0,
        pendingSeries: shaped.filter((x) => !x.complete).length,
      },
      search: {
        stage: state.phase || "single",
        trialsTested: state.totalTrials || 0,
        candidatesInStage: state.stageTrials || 0,
        stageLimit:
          state.phase === "double"
            ? 512
            : state.phase === "triple"
              ? 1024
              : indicatorCount,
        availableIndicators: indicatorCount,
      },
      series: shaped,
      leaderboard: sorted.map((x, i) => ({
        rank: i + 1,
        exchange: "MEXC",
        market: "spot",
        symbol: SYMBOL,
        pair: "BTC/USDT",
        interval: x.interval,
        historyStart: x.historyStart,
        historyEnd: x.historyEnd,
        source: "MEXC Spot public API /api/v3/klines",
        family: x.spec.family,
        name: x.name,
        returnPct: Number(x.returnPct.toFixed(4)),
        benchmarkPct: Number(x.benchmarkPct.toFixed(4)),
        maxDrawdownPct: Number(x.maxDrawdownPct.toFixed(4)),
        outOfSamplePct: Number(x.outOfSamplePct.toFixed(4)),
        trades: x.trades,
        score: Number(x.score.toFixed(4)),
      })),
      note:
        note ||
        "Pencarian diputar per timeframe; seluruh hasil yang benar-benar diuji dicatat. Histori dan cakupan diverifikasi sebelum hasil diperingkat. Simulasi Spot long-only dengan biaya asumsi; bukan rekomendasi atau jaminan profit.",
    };
  }
  const stage = ["single", "double", "triple"].includes(state.phase)
      ? state.phase
      : "single",
    stageLimit =
      stage === "single"
        ? Number.isSafeInteger(indicatorCount)
          ? indicatorCount
          : null
        : stage === "double"
          ? 512
          : 1024;
  return {
    schemaVersion: 1,
    status,
    updatedAt,
    coverage: coverage
      ? {
          symbol: SYMBOL,
          interval: INTERVAL,
          historyYears: Number(coverage.years.toFixed(3)),
          candles: coverage.candles.length,
          complete: true,
          testStart: new Date(coverage.start).toISOString(),
          testEnd: new Date(coverage.end).toISOString(),
        }
      : null,
    search: {
      stage,
      trialsTested: state.totalTrials || 0,
      candidatesInStage: state.stageTrials || 0,
      stageLimit,
      seed: String(state.seed || "bitpulse-v1"),
      ...(Number.isSafeInteger(indicatorCount) && indicatorCount >= 0
        ? { availableIndicators: indicatorCount }
        : {}),
    },
    leaderboard: leaderboard
      .filter((x) => x.eligible !== false)
      .slice(0, 10)
      .map((x, i) => ({
        rank: i + 1,
        family: x.spec.family,
        name: x.name,
        returnPct: Number(x.returnPct.toFixed(4)),
        benchmarkPct: Number(x.benchmarkPct.toFixed(4)),
        maxDrawdownPct: Number(x.maxDrawdownPct.toFixed(4)),
        outOfSamplePct: Number(x.outOfSamplePct.toFixed(4)),
        trades: x.trades,
        score: Number(x.score.toFixed(4)),
      })),
    note:
      note ||
      (status === "scheduled"
        ? "Batch selesai. Worker berjalan sesuai jadwal dan bukan proses kontinu; maksimal 24 kandidat diuji per batch. Eksplorasi hipotesis historis; ranking IS tidak membuktikan profit. OOS berulang bukan holdout murni."
        : "Eksplorasi hipotesis historis; ranking IS tidak membuktikan profit. Kandidat perlu ≥8 trade total, ≥4 IS, ≥2 OOS. OOS berulang bukan holdout murni. Biaya asumsi 0,10% fee + 0,05% slippage per sisi; Spot long-only; candle harian MEXC."),
  };
}
async function readJson(file, fallback) {
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_STATE_BYTES)
      throw new Error("Checkpoint melebihi batas ukuran.");
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}
async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

module.exports = {
  YEAR_MS,
  FIVE_YEARS_MS,
  MAX_REQUESTS_PER_RUN,
  MAX_TRIALS_PER_RUN,
  PAGE_SIZE,
  SYMBOL,
  INTERVAL,
  INTERVALS,
  INTERVAL_MS,
  intervalMs,
  stableHash,
  trialHash,
  seededRandom,
  validateCandle,
  validateCoverage,
  fetchPage,
  acquireHistory,
  loadModules,
  candidateCatalog,
  createCandidate,
  backtestRange,
  evaluateCandidate,
  evaluateCandidateDetailed,
  publicCandidateRecord,
  nextSearch,
  publicSnapshot,
  readJson,
  writeJsonAtomic,
};
