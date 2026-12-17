'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPrecise } = require('../core.js');

// Two returns from an eight-beat break, with different ornamentation.
// The four-beat exact copy at beats 4 and 88 has unrelated surroundings.
function twoBreaks(rate, bpm) {
  const beat = rate * 60 / bpm;
  const data = new Float32Array(Math.round(beat * 96));
  for (let i = 0; i < 96; i++) {
    const relative = i < 48 ? i - 16 : i - 80;
    const phrase = relative >= -8 && relative < 8;
    const copy = (i >= 4 && i < 8) || (i >= 88 && i < 92);
    const quiet = phrase && relative < 0;
    const key = copy ? i % 4 : phrase ? relative + 8 : (i * 7 + Math.floor(i / 3)) % 19;
    const hz = 220 * 2 ** (key / 12), low = quiet ? 0 : 55 + key;
    for (let j = Math.round(beat * i); j < Math.round(beat * (i + 1)); j++) {
      const t = (j - Math.round(beat * i)) / rate, phase = 2 * Math.PI * t;
      const kick = !quiet && i % 2 === 0 ? .42 * Math.sin(phase * (72 - 30 * t)) * Math.exp(-19 * t) : 0;
      const high = .12 * Math.sin(phase * 2200) * Math.exp(-160 * t);
      const note = .14 * Math.sin(phase * hz) * Math.exp(-5 * t);
      const fill = phrase && i >= 48 ? .03 * Math.sin(phase * hz * 1.5) : 0;
      data[j] = kick + high + note + fill + .11 * Math.sin(phase * low) * Math.exp(-3 * t);
    }
  }
  return { data, beat };
}

test('the surrounding phrase outweighs a longer loop with just four identical beats', async () => {
  const rate = 16000, bpm = 126, { data, beat } = twoBreaks(rate, bpm);
  const results = await detectPrecise([data], rate, null, null, { lengthPreference: 'long' });
  const best = results[0];
  assert.ok(Math.abs(best.estimatedBpm - bpm) < 1);
  assert.ok(Math.abs(best.loopLength / beat - 64) < .05);
  assert.ok(Math.abs(best.loopStart / beat - 16) < 2);
  assert.ok(best.fadeFrames > 0);
  for (const c of results) {
    assert.ok(c.beatScore >= 0 && c.beatScore <= 1);
    assert.equal(Math.round(c.fadeSeconds * rate), c.fadeFrames);
    assert.ok(c.fadeFrames <= Math.min(c.loopStart, c.loopLength));
  }
});

test('a pinned return keeps its exact frame and a cancelled analysis stops during the beat pass', async () => {
  const rate = 12000, { data, beat } = twoBreaks(rate, 110), fixedStart = Math.round(beat * 16) + 3;
  const results = await detectPrecise([data], rate, null, null, { fixedStart });
  assert.ok(results.every(x => x.loopStart === fixedStart));
  assert.ok(Math.abs(results[0].loopLength / beat - 64) < .05);
  let cancel = false;
  await assert.rejects(detectPrecise([data], rate, p => { cancel = p >= .35 && p < .4; }, () => cancel), /中止/);
});

test('sustained sound without a reliable pulse has no tempo label', async () => {
  const rate = 12000;
  const data = Float32Array.from({ length: rate * 14 }, (_, i) => .2 * Math.sin(i * 2 * Math.PI * 174 / rate));
  const results = await detectPrecise([data], rate);
  assert.ok(results.length > 0);
  assert.ok(results.every(x => x.estimatedBpm === undefined && x.beatScore === undefined));
});
