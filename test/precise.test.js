// Run with node --test. Fixtures are generated locally, without audio files.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPrecise, crossfadeTail } = require('../core.js');

function phrase(rate, cycles, padding = 0, vary = false) {
  // Deliberately off the 30 ms analysis grid.
  const period = Math.round(3.173 * rate) + 7;
  const notes = [196, 247, 330, 392, 294, 440, 370, 247];
  const body = Math.round(period * cycles);
  const data = new Float32Array(body + 2 * padding);
  for (let i = 0; i < body; i++) {
    const beat = (i % period) * notes.length / period;
    const t = (beat % 1) * period / notes.length / rate;
    const tone = .25 * Math.sin(2 * Math.PI * notes[Math.floor(beat)] * t) * Math.exp(-3 * t);
    const hit = .35 * Math.sin(2 * Math.PI * 70 * t) * Math.exp(-30 * t);
    const ambience = vary ? .035 * Math.sin(i * .017) + .019 * Math.sin(i * .109) : 0;
    const gain = padding ? Math.min(1, i / (.4 * rate), (body - i) / (.7 * rate)) : 1;
    data[padding + i] = (tone + hit + ambience) * gain;
  }
  return { data, period };
}

test('keeps the longest matching phrase inside fades and silence, even in opposite-polarity stereo', async () => {
  const rate = 16000, pad = rate;
  const { data, period } = phrase(rate, 3.75, pad);
  const channels = [data, data.map(x => -x)];
  const source = data.slice(), progress = [];
  const results = await detectPrecise(channels, rate, x => progress.push(x), null, { lengthPreference: 'long' });
  assert.equal(results[0].loopLength, period * 3);
  assert.ok(results[0].loopStart >= pad + .4 * rate);
  assert.ok(results[0].loopStart + results[0].loopLength <= data.length - pad - .7 * rate);
  assert.ok(results.length <= 8);
  for (const c of results) {
    assert.ok(c.loopLength >= data.length / 2);
    assert.ok(c.fadeSeconds >= .001 && c.fadeSeconds <= .8);
    assert.equal(c.fadeFrames, Math.round(c.fadeSeconds * rate));
    const a = c.loopStart, b = a + c.loopLength;
    const tail = crossfadeTail(channels, a, b, c.fadeFrames);
    for (let j = 0; j < channels.length; j++) {
      assert.equal(tail[j][0], channels[j][b - c.fadeFrames]);
      assert.equal(tail[j].at(-1), channels[j][a - 1]);
    }
  }
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.deepEqual(data, source);
});

test('an exact whole number of cycles needs no preroll', async () => {
  const rate = 8000, { data } = phrase(rate, 2);
  const [best] = await detectPrecise([data], rate);
  assert.equal(best.loopStart, 0);
  assert.equal(best.loopLength, data.length);
  assert.equal(best.fadeSeconds, 0);
  assert.equal(best.fadeFrames, 0);
});

test('pinned A stays sample-exact and the chosen fade responds to the audio', async () => {
  const rate = 44100, fixedStart = rate + 17;
  const run = async vary => {
    const { data } = phrase(rate, 3.65, 0, vary);
    const results = await detectPrecise([data], rate, null, null, { fixedStart, smoothSeam: true, mode: 'melody' });
    for (const c of results) {
      assert.equal(c.loopStart, fixedStart);
      assert.ok(c.fadeFrames >= 2 && c.fadeFrames <= Math.min(fixedStart, c.loopLength));
    }
    return results[0].fadeSeconds;
  };
  assert.ok(await run(true) > await run(false));
});

test('insufficient preroll uses instant switching and an impossible minimum length is rejected', async () => {
  const rate = 44100, { data } = phrase(rate, 2.5);
  for (const fixedStart of [0, 44]) {
    const results = await detectPrecise([data], rate, null, null, { fixedStart, mode: 'rhythm' });
    assert.ok(results.every(c => c.loopStart === fixedStart && c.fadeFrames === 0 && c.fadeSeconds === 0));
  }
  await assert.rejects(detectPrecise([data], rate, null, null, { fixedStart: data.length - 1 }), /条件/);
});

test('silence, invalid samples and cancellation never return partial candidates', async () => {
  const rate = 8000, { data } = phrase(rate, 2);
  await assert.rejects(detectPrecise([new Float32Array(rate * 3)], rate), /無音/);
  const padded = phrase(rate, 2, rate);
  await assert.rejects(detectPrecise([padded.data], rate, null, null, { fixedStart: rate / 2 }), /無音/);
  let cancel = false;
  await assert.rejects(detectPrecise([data], rate, p => { cancel = p >= .75; }, () => cancel), /中止/);
  data[123] = NaN;
  await assert.rejects(detectPrecise([data], rate), /不正/);
});
