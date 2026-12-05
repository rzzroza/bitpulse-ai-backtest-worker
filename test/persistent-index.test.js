"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createExactIndex } = require("../src/run.js");
const { trialHash } = require("../src/worker.js");

test("exact persistent index prevents repeats across runs without mixing timeframes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bitpulse-index-"));
  try {
    const spec = { family: "single", id: "ema", config: { fast: 8, slow: 21 } };
    const daily = createExactIndex(root, "1d");
    const intraday = createExactIndex(root, "15m");
    assert.equal(daily.has(trialHash(spec, "1d"), spec), false);
    await daily.add([spec]);
    assert.equal(
      createExactIndex(root, "1d").has(trialHash(spec, "1d"), spec),
      true,
    );
    assert.equal(intraday.has(trialHash(spec, "15m"), spec), false);
    await intraday.add([spec]);
    assert.equal(
      createExactIndex(root, "15m").has(trialHash(spec, "15m"), spec),
      true,
    );
    assert.equal(
      createExactIndex(root, "1d").has(trialHash(spec, "15m"), spec),
      false,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
