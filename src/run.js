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
  const batch = nextSearch({ ...state, phase: state.phase }, catalog, MAX_TRIALS_PER_RUN);
  const records = [...state.leaderboard];
  let completed = 0;
  for (const spec of batch.candidates) {
    const result = evaluateCandidate(modules, history.candles, spec);
    if (result) records.push(result);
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
    leaderboard,
    candles: history.candles,
    history: { start: history.start, end: history.end, years: history.years, fetchedAt: history.fetchedAt },
    lastRunAt: new Date(now).toISOString(),
  };
  const snapshot = publicSnapshot({ state: nextState, coverage: history, leaderboard, status: 'running', indicatorCount: catalog.length });
  // Fail closed if a public data object could accidentally contain private records.
  if (JSON.stringify(snapshot).includes('candles') && snapshot.candles) throw new Error('Pagar privasi summary gagal.');
  await fs.mkdir(path.dirname(publicFile), { recursive: true });
  await writeJsonAtomic(stateFile, nextState);
  await writeJsonAtomic(publicFile, snapshot);
  console.log(JSON.stringify({ status: snapshot.status, phase: snapshot.search.stage, requests: history.requests, trials: completed, totalTrials: nextState.totalTrials, coverageYears: history.years.toFixed(3), publicCandidates: snapshot.leaderboard.length }));
}

main().catch((error) => { console.error(`Worker stopped safely: ${error.message}`); process.exitCode = 1; });
