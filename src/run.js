'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {
  MAX_TRIALS_PER_RUN, MAX_REQUESTS_PER_RUN, acquireHistory, loadModules,
  candidateCatalog, evaluateCandidate, nextSearch, publicSnapshot, readJson, writeJsonAtomic,
} = require('./worker.js');

async function main() {
  const root = process.env.WORKER_DATA_DIR || path.resolve('data');
  const stateFile = path.join(root, 'checkpoint.json');
  const publicFile = process.env.PUBLIC_SUMMARY_PATH || path.resolve('public/summary.json');
  const now = Date.now();
  const state = await readJson(stateFile, { schemaVersion: 1, phase: 'single', seed: 'bitpulse-v3', rngState: 1112558643, totalTrials: 0, stageTrials: 0, testedKeys: [], singleCoverage: [], leaderboard: [], candles: [] });
  if (state.schemaVersion !== 1 || !Array.isArray(state.candles) || !Array.isArray(state.testedKeys) || !Array.isArray(state.leaderboard)) throw new Error('Format checkpoint privat tidak valid.');
  if (state.methodologyVersion !== 3) {
    state.phase = 'single';
    state.seed = 'bitpulse-v3';
    state.rngState = 1112558643;
    state.totalTrials = 0;
    state.stageTrials = 0;
    state.testedKeys = [];
    state.singleCoverage = [];
    state.leaderboard = [];
  }

  let history;
  try {
    history = await acquireHistory({ prior: state.candles, now, maxRequests: MAX_REQUESTS_PER_RUN });
  } catch (error) {
    if (/MEXC_HTTP_429|MEXC_HTTP_5/.test(error.message)) {
      const paused = publicSnapshot({ state, updatedAt: new Date(now).toISOString(), status: 'paused', note: 'Sumber data membatasi atau sedang gagal. Batch dihentikan tanpa membuat atau mengubah hasil kandidat; worker mencoba lagi pada jadwal berikutnya.' });
      await writeJsonAtomic(publicFile, paused);
      console.error(error.message);
      process.exitCode = 0;
      return;
    }
    throw error;
  }
  const modules = loadModules(process.env.BITPULSE_SOURCE_DIR);
  const catalog = candidateCatalog(modules.Strategy);
  const batch = nextSearch({ ...state, phase: state.phase }, catalog, MAX_TRIALS_PER_RUN, state.performance || []);
  // Refresh retained candidates so a benchmark-methodology change cannot leave mixed periods in the public leaderboard.
  const records = state.leaderboard.flatMap((item) => {
    if (!item || !item.spec) return [];
    const refreshed = evaluateCandidate(modules, history.candles, item.spec);
    return refreshed ? [refreshed] : [];
  });
  const performance = Array.isArray(state.performance) ? state.performance.map((x) => ({ ...x })) : [];
  let completed = 0;
  for (const spec of batch.candidates) {
    const result = evaluateCandidate(modules, history.candles, spec);
    if (result) records.push(result);
    const ids = spec.components ? spec.components.map((x) => x.id) : [spec.id];
    for (const id of ids) {
      let aggregate = performance.find((x) => x.id === id);
      if (!aggregate) { aggregate = { id, count: 0, meanScore: 0 }; performance.push(aggregate); }
      const score = result ? result._trainReturn - 0.5 * result._trainDrawdown : -50;
      aggregate.meanScore = Math.max(-50, Math.min(50, (aggregate.meanScore * aggregate.count + score) / (aggregate.count + 1)));
      aggregate.count = Math.min(1000000, aggregate.count + 1);
    }
    completed++;
  }
  // Sorting is by in-sample objective only; OOS is diagnostic and never the optimizer objective.
  const bestByKey = new Map();
  for (const item of records) {
    const prior = bestByKey.get(item.key);
    if (!prior || item.score > prior.score) bestByKey.set(item.key, item);
  }
  const leaderboard = [...bestByKey.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, 10);
  const nextState = {
    schemaVersion: 1,
    methodologyVersion: 3,
    phase: batch.phase,
    seed: state.seed || 'bitpulse-v1',
    rngState: batch.rngState,
    totalTrials: (state.totalTrials || 0) + completed,
    stageTrials: batch.stageTrials,
    testedKeys: batch.testedKeys,
    singleCoverage: batch.singleCoverage,
    // Private only: in-sample aggregate score by component; never included in publicSnapshot.
    performance: performance.slice(-catalog.length),
    leaderboard,
    candles: history.candles,
    history: { start: history.start, end: history.end, years: history.years, fetchedAt: history.fetchedAt },
    lastRunAt: new Date(now).toISOString(),
  };
  const snapshot = publicSnapshot({
    state: nextState,
    coverage: history,
    leaderboard,
    status: 'scheduled',
    indicatorCount: catalog.length,
    note: 'Batch selesai. Worker tidak berjalan terus-menerus; maksimal 16 kandidat diuji per batch, dengan jadwal otomatis harian sekitar 03:17 UTC yang dapat tertunda.',
  });
  // Fail closed if a public data object could accidentally contain private records.
  if (JSON.stringify(snapshot).includes('candles') && snapshot.candles) throw new Error('Pagar privasi summary gagal.');
  await fs.mkdir(path.dirname(publicFile), { recursive: true });
  await writeJsonAtomic(stateFile, nextState);
  await writeJsonAtomic(publicFile, snapshot);
  console.log(JSON.stringify({ status: snapshot.status, phase: snapshot.search.stage, requests: history.requests, trials: completed, totalTrials: nextState.totalTrials, coverageYears: history.years.toFixed(3), publicCandidates: snapshot.leaderboard.length }));
}

main().catch((error) => { console.error(`Worker stopped safely: ${error.message}`); process.exitCode = 1; });
