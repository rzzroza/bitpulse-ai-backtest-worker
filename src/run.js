'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const {
  MAX_TRIALS_PER_RUN, MAX_REQUESTS_PER_RUN, acquireHistory, loadModules,
  candidateCatalog, evaluateCandidateDetailed, publicCandidateRecord, nextSearch, publicSnapshot, readJson, writeJsonAtomic,
} = require('./worker.js');

async function main() {
  const root = process.env.WORKER_DATA_DIR || path.resolve('data');
  const stateFile = path.join(root, 'checkpoint.json');
  const publicFile = process.env.PUBLIC_SUMMARY_PATH || path.resolve('public/summary.json');
  const trialsDir = path.resolve(process.env.PUBLIC_TRIALS_DIR || path.join(path.dirname(publicFile), 'trials'));
  const now = Date.now(), createdAt = new Date(now).toISOString();
  const state = await readJson(stateFile, { schemaVersion: 1, phase: 'single', seed: 'bitpulse-v3', rngState: 1112558643, totalTrials: 0, stageTrials: 0, testedKeys: [], singleCoverage: [], leaderboard: [], candles: [] });
  if (state.schemaVersion !== 1 || !Array.isArray(state.candles) || !Array.isArray(state.testedKeys) || !Array.isArray(state.leaderboard)) throw new Error('Format checkpoint privat tidak valid.');
  if (state.methodologyVersion !== 3) { state.phase = 'single'; state.seed = 'bitpulse-v3'; state.rngState = 1112558643; state.totalTrials = 0; state.stageTrials = 0; state.testedKeys = []; state.singleCoverage = []; state.leaderboard = []; }
  let history;
  try { history = await acquireHistory({ prior: state.candles, now, maxRequests: MAX_REQUESTS_PER_RUN }); }
  catch (error) {
    if (/MEXC_HTTP_429|MEXC_HTTP_5/.test(error.message)) {
      const paused = publicSnapshot({ state, updatedAt: createdAt, status: 'paused', note: 'Sumber data membatasi atau sedang gagal. Batch dihentikan tanpa membuat atau mengubah hasil kandidat; worker mencoba lagi pada jadwal berikutnya.' });
      await writeJsonAtomic(publicFile, paused); console.error(error.message); process.exitCode = 0; return;
    }
    throw error;
  }
  const modules = loadModules(process.env.BITPULSE_SOURCE_DIR), catalog = candidateCatalog(modules.Strategy);
  const initialPhase = ['single', 'double', 'triple'].includes(state.phase) ? state.phase : 'single';
  const batch = nextSearch({ ...state, phase: initialPhase }, catalog, MAX_TRIALS_PER_RUN, state.performance || []);
  const records = state.leaderboard.flatMap((item) => {
    if (!item?.spec) return [];
    const detail = evaluateCandidateDetailed(modules, history.candles, item.spec);
    return detail.status === 'qualified' ? [{ ...detail.result, eligible: true }] : [];
  });
  const performance = Array.isArray(state.performance) ? state.performance.map((x) => ({ ...x })) : [];
  const candidateRecords = [];
  for (const spec of batch.candidates) {
    const detail = evaluateCandidateDetailed(modules, history.candles, spec);
    candidateRecords.push(publicCandidateRecord(modules, spec, detail));
    if (detail.status === 'qualified') records.push({ ...detail.result, eligible: true });
    const ids = spec.components ? spec.components.map((x) => x.id) : [spec.id];
    for (const id of ids) {
      let aggregate = performance.find((x) => x.id === id);
      if (!aggregate) { aggregate = { id, count: 0, meanScore: 0 }; performance.push(aggregate); }
      const score = detail.result ? detail.result._trainReturn - 0.5 * detail.result._trainDrawdown : -50;
      aggregate.meanScore = Math.max(-50, Math.min(50, (aggregate.meanScore * aggregate.count + score) / (aggregate.count + 1)));
      aggregate.count = Math.min(1000000, aggregate.count + 1);
    }
  }
  const bestByKey = new Map();
  for (const item of records) { const prior = bestByKey.get(item.key); if (!prior || item.score > prior.score) bestByKey.set(item.key, item); }
  const leaderboard = [...bestByKey.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, 10);
  const nextState = { schemaVersion: 1, methodologyVersion: 3, phase: batch.phase, seed: state.seed || 'bitpulse-v1', rngState: batch.rngState, totalTrials: (state.totalTrials || 0) + batch.candidates.length, stageTrials: batch.stageTrials, testedKeys: batch.testedKeys, singleCoverage: batch.singleCoverage, performance: performance.slice(-catalog.length), leaderboard, candles: history.candles, history: { start: history.start, end: history.end, years: history.years, fetchedAt: history.fetchedAt }, lastRunAt: createdAt };
  const snapshot = publicSnapshot({ state: nextState, coverage: history, leaderboard, status: 'scheduled', indicatorCount: catalog.length, note: `Batch selesai. Worker tidak berjalan terus-menerus; maksimal ${MAX_TRIALS_PER_RUN} kandidat diuji per batch, dengan jadwal otomatis dua kali sehari sekitar 03:17 dan 15:17 UTC yang dapat tertunda.` });
  if (JSON.stringify(snapshot).includes('candles') && snapshot.candles) throw new Error('Pagar privasi summary gagal.');
  await fs.mkdir(trialsDir, { recursive: true });
  const indexFile = path.join(trialsDir, 'index.json');
  const priorIndex = await readJson(indexFile, { schemaVersion: 1, updatedAt: createdAt, totalCandidates: 0, batches: [] });
  if (priorIndex.schemaVersion !== 1 || !Array.isArray(priorIndex.batches)) throw new Error('Format public/trials/index.json tidak valid.');
  const priorBatches = priorIndex.batches.map((item) => ({
    ...item,
    file: typeof item.file === 'string' && item.file.startsWith('trials/') ? item.file : `trials/${item.file}`,
  }));
  const archiveTimestamp = createdAt.replace(/[:.]/g, '-');
  const batchId = `${archiveTimestamp}-${crypto.createHash('sha256').update(`${createdAt}:${process.pid}:${crypto.randomBytes(8).toString('hex')}`).digest('hex').slice(0, 10)}`;
  const timestampFile = `${archiveTimestamp}.json`;
  const file = priorBatches.some((x) => x.file === `trials/${timestampFile}`) ? `${archiveTimestamp}-${batchId.slice(-10)}.json` : timestampFile;
  const archiveFile = `trials/${file}`;
  const qualifiedCount = candidateRecords.filter((x) => x.status === 'qualified').length;
  const publicBatch = { schemaVersion: 1, batchId, createdAt, stage: initialPhase, candidateCount: candidateRecords.length, qualifiedCount, candidates: candidateRecords };
  const entry = { batchId, file: archiveFile, createdAt, stage: initialPhase, candidateCount: candidateRecords.length, qualifiedCount };
  if (priorBatches.some((x) => x.batchId === batchId) || priorBatches.some((x) => x.file === archiveFile)) throw new Error('Batch ID/file collision; refusing to overwrite public trial archive.');
  const nextIndex = { schemaVersion: 1, updatedAt: createdAt, totalCandidates: priorIndex.totalCandidates + candidateRecords.length, batches: [...priorBatches, entry] };
  await writeJsonAtomic(path.join(trialsDir, file), publicBatch);
  await writeJsonAtomic(indexFile, nextIndex);
  await writeJsonAtomic(stateFile, nextState);
  await writeJsonAtomic(publicFile, snapshot);
  console.log(JSON.stringify({ status: snapshot.status, phase: initialPhase, requests: history.requests, trials: candidateRecords.length, qualified: qualifiedCount, totalTrials: nextState.totalTrials, coverageYears: history.years.toFixed(3), publicCandidates: snapshot.leaderboard.length }));
}
main().catch((error) => { console.error(`Worker stopped safely: ${error.message}`); process.exitCode = 1; });
