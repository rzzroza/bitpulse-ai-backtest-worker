"use strict";
const path = require("node:path");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const {
  INTERVALS,
  MAX_TRIALS_PER_RUN,
  MAX_REQUESTS_PER_RUN,
  acquireHistory,
  loadModules,
  candidateCatalog,
  evaluateCandidateDetailed,
  publicCandidateRecord,
  nextSearch,
  publicSnapshot,
  readJson,
  writeJsonAtomic,
  stableHash,
  trialHash,
} = require("./worker.js");

const defaultSeriesState = (seed) => ({
  phase: "single",
  rngState: seed,
  totalTrials: 0,
  stageTrials: 0,
  singleCoverage: [],
  performance: [],
  leaderboard: [],
  bestCandidate: null,
  coverage: null,
});
const seedFor = (interval) =>
  Number.parseInt(
    crypto
      .createHash("sha256")
      .update(`bitpulse-v4:${interval}`)
      .digest("hex")
      .slice(0, 8),
    16,
  ) >>> 0;

function readHistory(file) {
  try {
    const compressed = fsSync.readFileSync(file);
    if (compressed.byteLength > 16 * 1024 * 1024)
      throw new Error("Cache candle terkompresi melampaui batas 16 MiB.");
    const value = JSON.parse(
      zlib
        .gunzipSync(compressed, { maxOutputLength: 96 * 1024 * 1024 })
        .toString("utf8"),
    );
    if (!Array.isArray(value))
      throw new Error("Format cache candle tidak valid.");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
async function writeHistory(file, candles) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const packed = zlib.gzipSync(Buffer.from(JSON.stringify(candles)), {
    level: 6,
  });
  if (packed.byteLength > 16 * 1024 * 1024)
    throw new Error(
      "Cache histori timeframe melampaui batas 16 MiB terkompresi; menolak menyimpan hasil parsial.",
    );
  const temp = `${file}.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`;
  await fs.writeFile(temp, packed, { mode: 0o600 });
  await fs.rename(temp, file);
}
function createExactIndex(root, interval, legacyHashes = []) {
  const directory = path.join(root, "tested", interval);
  const loaded = new Map();
  const legacy = interval === "1d" ? new Set(legacyHashes) : new Set();
  const bucketFor = (key) => key.slice(0, 2);
  const load = (bucket) => {
    if (!loaded.has(bucket)) {
      let values = new Set();
      try {
        const content = fsSync.readFileSync(
          path.join(directory, `${bucket}.txt`),
          "utf8",
        );
        values = new Set(
          content.split("\n").filter((line) => /^[a-f0-9]{64}$/.test(line)),
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      loaded.set(bucket, values);
    }
    return loaded.get(bucket);
  };
  return {
    has(key, spec) {
      return (
        load(bucketFor(key)).has(key) ||
        (interval === "1d" && legacy.has(stableHash(spec)))
      );
    },
    async add(specs) {
      const grouped = new Map();
      for (const spec of specs) {
        const key = trialHash(spec, interval),
          bucket = bucketFor(key),
          set = load(bucket);
        if (set.has(key)) continue;
        set.add(key);
        if (!grouped.has(bucket)) grouped.set(bucket, []);
        grouped.get(bucket).push(key);
      }
      await fs.mkdir(directory, { recursive: true });
      for (const [bucket, keys] of grouped)
        await fs.appendFile(
          path.join(directory, `${bucket}.txt`),
          `${keys.join("\n")}\n`,
          { mode: 0o600 },
        );
    },
  };
}

async function main() {
  const root = process.env.WORKER_DATA_DIR || path.resolve("data");
  const stateFile = path.join(root, "checkpoint.json");
  const publicFile =
    process.env.PUBLIC_SUMMARY_PATH || path.resolve("public/summary.json");
  const trialsDir = path.resolve(
    process.env.PUBLIC_TRIALS_DIR ||
      path.join(path.dirname(publicFile), "trials"),
  );
  const now = Date.now(),
    createdAt = new Date(now).toISOString();
  const loadedState = await readJson(stateFile, {
    schemaVersion: 1,
    phase: "single",
    seed: "bitpulse-v3",
    rngState: 1112558643,
    totalTrials: 0,
    stageTrials: 0,
    testedKeys: [],
    singleCoverage: [],
    leaderboard: [],
    candles: [],
  });
  if (
    ![1, 2].includes(loadedState.schemaVersion) ||
    !Array.isArray(loadedState.testedKeys || []) ||
    !Array.isArray(loadedState.leaderboard || [])
  )
    throw new Error("Format checkpoint privat tidak valid.");
  const state =
    loadedState.schemaVersion === 2
      ? loadedState
      : {
          schemaVersion: 2,
          methodologyVersion: 4,
          nextIntervalIndex: 0,
          legacyDailyKeys: loadedState.testedKeys || [],
          intervalStates: Object.fromEntries(
            INTERVALS.map((interval) => [
              interval,
              defaultSeriesState(seedFor(interval)),
            ]),
          ),
          legacyDailyCandles: [],
          globalLeaderboard: (loadedState.leaderboard || [])
            .filter((item) => item?.spec)
            .map((item) => ({
              ...item,
              interval: "1d",
              key: trialHash(item.spec, "1d"),
              eligible: true,
            })),
        };
  if (
    !state.intervalStates ||
    !INTERVALS.every((interval) => state.intervalStates[interval])
  )
    throw new Error("Checkpoint rotasi timeframe tidak lengkap.");
  if (
    loadedState.schemaVersion === 1 &&
    Array.isArray(loadedState.candles) &&
    loadedState.candles.length
  ) {
    await writeHistory(
      path.join(root, "history", "1d.json.gz"),
      loadedState.candles,
    );
    state.intervalStates["1d"] = {
      ...state.intervalStates["1d"],
      phase: loadedState.phase || "single",
      rngState: loadedState.rngState || seedFor("1d"),
      totalTrials: loadedState.totalTrials || 0,
      stageTrials: loadedState.stageTrials || 0,
      singleCoverage: loadedState.singleCoverage || [],
      leaderboard: state.globalLeaderboard,
    };
    delete state.legacyDailyCandles;
  }
  const intervalIndex = Number.isSafeInteger(state.nextIntervalIndex)
    ? state.nextIntervalIndex % INTERVALS.length
    : 0;
  const interval = INTERVALS[intervalIndex];
  const seriesState = {
    ...defaultSeriesState(seedFor(interval)),
    ...state.intervalStates[interval],
  };
  const historyFile = path.join(root, "history", `${interval}.json.gz`);
  let prior = readHistory(historyFile);
  if (
    !prior &&
    interval === "1d" &&
    Array.isArray(state.legacyDailyCandles) &&
    state.legacyDailyCandles.length
  )
    prior = state.legacyDailyCandles;
  const exactIndex = createExactIndex(
    root,
    interval,
    state.legacyDailyKeys || [],
  );
  let history;
  try {
    history = await acquireHistory({
      prior: prior || [],
      now,
      interval,
      maxRequests: MAX_REQUESTS_PER_RUN,
    });
  } catch (error) {
    if (/MEXC_HTTP_429|MEXC_HTTP_5/.test(error.message)) {
      const allSeries = INTERVALS.map((name) => ({
        interval: name,
        state: state.intervalStates[name],
        coverage: state.intervalStates[name].coverage,
        status:
          name === interval
            ? "paused"
            : state.intervalStates[name].coverage?.complete
              ? "complete"
              : "queued",
        bestCandidate: state.intervalStates[name].bestCandidate,
      }));
      const paused = publicSnapshot({
        state: {
          ...seriesState,
          totalTrials: INTERVALS.reduce(
            (sum, name) => sum + (state.intervalStates[name].totalTrials || 0),
            0,
          ),
        },
        series: allSeries,
        leaderboard: state.globalLeaderboard || [],
        updatedAt: createdAt,
        status: "paused",
        indicatorCount: null,
        note: `MEXC membatasi atau sedang gagal saat mengumpulkan ${interval}; tidak ada kandidat yang diuji. Worker akan mencoba kembali pada rotasi berikutnya.`,
      });
      await writeJsonAtomic(publicFile, paused);
      console.error(error.message);
      process.exitCode = 0;
      return;
    }
    throw error;
  }
  await writeHistory(historyFile, history.candles);
  const modules = loadModules(process.env.BITPULSE_SOURCE_DIR),
    catalog = candidateCatalog(modules.Strategy);
  const batch = history.complete
    ? nextSearch(
        seriesState,
        catalog,
        MAX_TRIALS_PER_RUN,
        seriesState.performance || [],
        { interval, hasTested: (key, spec) => exactIndex.has(key, spec) },
      )
    : {
        ...seriesState,
        candidates: [],
        testedKeys: seriesState.testedKeys || [],
        phase: seriesState.phase || "single",
        stageTrials: seriesState.stageTrials || 0,
        rngState: seriesState.rngState || seedFor(interval),
        singleCoverage: seriesState.singleCoverage || [],
      };
  const testedStage = seriesState.phase || "single";
  const performance = Array.isArray(seriesState.performance)
    ? seriesState.performance.map((x) => ({ ...x }))
    : [];
  const candidateRecords = [];
  const records = Array.isArray(state.globalLeaderboard)
    ? state.globalLeaderboard.slice()
    : [];
  for (const spec of batch.candidates) {
    const detail = evaluateCandidateDetailed(
      modules,
      history.candles,
      spec,
      interval,
    );
    candidateRecords.push(
      publicCandidateRecord(modules, spec, detail, interval),
    );
    if (detail.status === "qualified") {
      const qualified = { ...detail.result, interval, eligible: true };
      records.push(qualified);
      if (
        !seriesState.bestCandidate ||
        qualified.score > seriesState.bestCandidate.score
      )
        seriesState.bestCandidate = qualified;
    }
    const ids = spec.components ? spec.components.map((x) => x.id) : [spec.id];
    for (const id of ids) {
      let aggregate = performance.find((x) => x.id === id);
      if (!aggregate) {
        aggregate = { id, count: 0, meanScore: 0 };
        performance.push(aggregate);
      }
      const score = detail.result
        ? detail.result._trainReturn - 0.5 * detail.result._trainDrawdown
        : -50;
      aggregate.meanScore = Math.max(
        -50,
        Math.min(
          50,
          (aggregate.meanScore * aggregate.count + score) /
            (aggregate.count + 1),
        ),
      );
      aggregate.count = Math.min(1000000, aggregate.count + 1);
    }
  }
  await exactIndex.add(batch.candidates);
  const bestByKey = new Map();
  for (const item of records) {
    const key = `${item.interval}:${item.key}`;
    const priorItem = bestByKey.get(key);
    if (!priorItem || item.score > priorItem.score) bestByKey.set(key, item);
  }
  const globalLeaderboard = [...bestByKey.values()]
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, 100);
  const nextSeriesState = {
    ...seriesState,
    phase: batch.phase,
    rngState: batch.rngState,
    totalTrials: (seriesState.totalTrials || 0) + batch.candidates.length,
    stageTrials: batch.stageTrials,
    testedKeys: [],
    singleCoverage: batch.singleCoverage,
    performance: performance.slice(-catalog.length),
    leaderboard: globalLeaderboard.filter((x) => x.interval === interval),
    coverage: {
      years: history.years,
      candles: history.candles.length,
      start: history.start,
      end: history.end,
      complete: history.complete,
    },
  };
  const intervalStates = {
    ...state.intervalStates,
    [interval]: nextSeriesState,
  };
  const nextState = {
    schemaVersion: 2,
    methodologyVersion: 4,
    nextIntervalIndex: (intervalIndex + 1) % INTERVALS.length,
    legacyDailyKeys: state.legacyDailyKeys || [],
    intervalStates,
    globalLeaderboard,
    lastRunAt: createdAt,
  };
  const allSeries = INTERVALS.map((name) => ({
    interval: name,
    state: intervalStates[name],
    coverage:
      name === interval
        ? nextSeriesState.coverage
        : intervalStates[name].coverage,
    status:
      name === interval
        ? history.complete
          ? "complete"
          : "backfilling"
        : intervalStates[name].coverage?.complete
          ? "complete"
          : "queued",
    bestCandidate: intervalStates[name].bestCandidate,
  }));
  const summaryState = {
    phase: nextSeriesState.phase,
    totalTrials: INTERVALS.reduce(
      (sum, name) => sum + (intervalStates[name].totalTrials || 0),
      0,
    ),
    stageTrials: nextSeriesState.stageTrials,
  };
  const snapshot = publicSnapshot({
    state: summaryState,
    series: allSeries,
    leaderboard: globalLeaderboard,
    status: "scheduled",
    indicatorCount: catalog.length,
    note: `Siklus rotasi memilih ${interval}. Histori 5 tahun dikumpulkan bertahap dengan batas ${MAX_REQUESTS_PER_RUN} request dan ${MAX_TRIALS_PER_RUN} kandidat per batch. ${history.complete ? `${batch.candidates.length} kandidat diuji pada ${interval}.` : `Backfill ${interval} belum lengkap; belum ada kandidat pada timeframe ini yang diuji.`} Simulasi historis Spot long-only; bukan jaminan profit.`,
  });
  await fs.mkdir(trialsDir, { recursive: true });
  const indexFile = path.join(trialsDir, "index.json");
  const priorIndex = await readJson(indexFile, {
    schemaVersion: 1,
    updatedAt: createdAt,
    totalCandidates: 0,
    batches: [],
  });
  if (priorIndex.schemaVersion !== 1 || !Array.isArray(priorIndex.batches))
    throw new Error("Format public/trials/index.json tidak valid.");
  const priorBatches = priorIndex.batches.map((item) => ({
    ...item,
    file:
      typeof item.file === "string" && item.file.startsWith("trials/")
        ? item.file
        : `trials/${item.file}`,
  }));
  if (candidateRecords.length) {
    const archiveTimestamp = createdAt.replace(/[:.]/g, "-");
    const batchId = `${archiveTimestamp}-${crypto
      .createHash("sha256")
      .update(
        `${createdAt}:${process.pid}:${crypto.randomBytes(8).toString("hex")}`,
      )
      .digest("hex")
      .slice(0, 10)}`;
    const timestampFile = `${archiveTimestamp}.json`;
    const file = priorBatches.some((x) => x.file === `trials/${timestampFile}`)
      ? `${archiveTimestamp}-${batchId.slice(-10)}.json`
      : timestampFile;
    const archiveFile = `trials/${file}`;
    const qualifiedCount = candidateRecords.filter(
      (x) => x.status === "qualified",
    ).length;
    const publicBatch = {
      schemaVersion: 1,
      batchId,
      createdAt,
      stage: testedStage,
      interval,
      candidateCount: candidateRecords.length,
      qualifiedCount,
      candidates: candidateRecords,
    };
    const entry = {
      batchId,
      file: archiveFile,
      createdAt,
      stage: testedStage,
      interval,
      candidateCount: candidateRecords.length,
      qualifiedCount,
    };
    if (
      priorBatches.some((x) => x.batchId === batchId) ||
      priorBatches.some((x) => x.file === archiveFile)
    )
      throw new Error(
        "Batch ID/file collision; refusing to overwrite public trial archive.",
      );
    priorBatches.push(entry);
    await writeJsonAtomic(path.join(trialsDir, file), publicBatch);
  }
  const nextIndex = {
    schemaVersion: 1,
    updatedAt: createdAt,
    totalCandidates: priorIndex.totalCandidates + candidateRecords.length,
    batches: priorBatches,
  };
  await writeJsonAtomic(indexFile, nextIndex);
  await writeJsonAtomic(stateFile, nextState);
  await writeJsonAtomic(publicFile, snapshot);
  console.log(
    JSON.stringify({
      status: snapshot.status,
      interval,
      requests: history.requests,
      historyComplete: history.complete,
      candles: history.candles.length,
      trials: candidateRecords.length,
      qualified: candidateRecords.filter((x) => x.status === "qualified")
        .length,
      totalTrials: summaryState.totalTrials,
      coverageYears: history.years.toFixed(3),
      publicCandidates: snapshot.leaderboard.length,
    }),
  );
}
if (require.main === module)
  main().catch((error) => {
    console.error(`Worker stopped safely: ${error.message}`);
    process.exitCode = 1;
  });
module.exports = { main, createExactIndex, readHistory, writeHistory };
