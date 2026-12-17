/* BGM Loop Studio — no dependencies; frame indices are end-exclusive. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LoopCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function integer(value, name, min, max) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(name + ' は ' + min + '〜' + max + ' の整数が必要です。');
    return value;
  }
  function validateMetadata(data, expected) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('JSON の形式が正しくありません。');
    if (data.schemaVersion !== 1) throw new Error('schemaVersion は 1 が必要です。');
    if (typeof data.trackId !== 'string' || !data.trackId.trim() || data.trackId.length > 128) throw new Error('曲 ID は 1〜128 文字が必要です。');
    if (/[\u0000-\u001f\u007f-\u009f]/.test(data.trackId)) throw new Error('曲 ID に制御文字は使えません。');
    integer(data.sampleRate, 'sampleRate', 8000, 192000);
    integer(data.totalSamples, 'totalSamples', 1, 0x7fffffff);
    if (data.channels !== undefined) integer(data.channels, 'channels', 1, 2);
    if (data.audioFile !== undefined && typeof data.audioFile !== 'string') throw new Error('audioFile は文字列が必要です。');
    if (expected) for (const key of ['trackId', 'sampleRate', 'totalSamples']) {
      if (data[key] !== expected[key]) throw new Error(key + ' が読み込んだ曲と一致しません。展開 PCM WAV を CLI に渡して検出し直してください。');
    }
    if (expected && data.channels !== undefined && expected.channels !== undefined && data.channels !== expected.channels) throw new Error('channels が読み込んだ曲と一致しません。');
    return data;
  }
  function validateLoop(data, expected) {
    validateMetadata(data, expected);
    integer(data.loopStart, 'loopStart', 0, data.totalSamples - 1);
    integer(data.loopLength, 'loopLength', 1, data.totalSamples - data.loopStart);
    return data;
  }
  function parseCandidates(data, expected) {
    validateMetadata(data, expected);
    if (!Array.isArray(data.candidates) || !data.candidates.length || data.candidates.length > 500) throw new Error('候補は 1〜500 件が必要です。');
    return data.candidates.map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error('候補 ' + (index + 1) + ' の形式が不正です。');
      validateLoop({ ...data, loopStart: item.loopStart, loopLength: item.loopLength });
      if (item.score !== undefined && (typeof item.score !== 'number' || !Number.isFinite(item.score))) throw new Error('候補の score が不正です。');
      return { loopStart: item.loopStart, loopLength: item.loopLength, score: item.score };
    });
  }
  function snapZero(channels, position, radius, min, max) {
    integer(position, '位置', min, max);
    let best = position, bestCost = Infinity;
    const first = channels[0];
    for (let i = Math.max(1, min, position - radius); i <= Math.min(max, first.length - 1, position + radius); i++) {
      if (!(first[i - 1] <= 0 && first[i] >= 0 || first[i - 1] >= 0 && first[i] <= 0)) continue;
      let amplitude = 0;
      for (const channel of channels) amplitude += Math.abs(channel[i]);
      const cost = amplitude / channels.length + Math.abs(i - position) / Math.max(radius, 1) * 0.025;
      if (cost < bestCost) { best = i; bestCost = cost; }
    }
    return best;
  }
  function seamStats(channels, start, end) {
    let jump = 0;
    for (const channel of channels) jump = Math.max(jump, Math.abs(channel[start] - channel[end - 1]));
    return { jump, db: jump > 0 ? 20 * Math.log10(jump) : -Infinity };
  }
  function mixSample(tail, preroll, weight) {
    return (1 - weight) * tail + weight * preroll;
  }
  function crossfadeTail(channels, start, end, frames, offset = 0, count = frames - offset) {
    if (!Array.isArray(channels) || !channels.length || channels.length > 2 || !(channels[0] instanceof Float32Array)) throw new Error('フェードにはモノラルかステレオの PCM が必要です。');
    const total = channels[0].length;
    if (channels.some(c => !(c instanceof Float32Array) || c.length !== total)) throw new Error('フェードのチャンネル長が一致しません。');
    integer(start, '開始 A', 0, total - 1); integer(end, '終了 B', start + 1, total);
    integer(frames, 'フェードのサンプル数', 2, Math.min(start, end - start));
    integer(offset, 'フェードの処理位置', 0, frames); integer(count, 'フェードの処理長', 0, frames - offset);
    return channels.map(channel => {
      const output = new Float32Array(count);
      for (let j = 0; j < count; j++) {
        const i = offset + j, weight = i / (frames - 1);
        const tail = channel[end - frames + i], preroll = channel[start - frames + i];
        if (!Number.isFinite(tail) || !Number.isFinite(preroll)) throw new Error('フェード区間に不正なサンプルがあります。');
        output[j] = mixSample(tail, preroll, weight);
      }
      return output;
    });
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  // Analysis is a read-only approximation. Final positions always refer to original PCM.
  const featureWeights = [2, 2, 2, 2, 2, 2, .5, .5, 1.2, 1.2, 1.2, 1, 2.5, 3];
  function detectionOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('検出設定が正しくありません。');
    const mode = value.mode === undefined ? 'balance' : value.mode, lengthPreference = value.lengthPreference === undefined ? 'standard' : value.lengthPreference;
    if (!['balance', 'rhythm', 'melody'].includes(mode) || !['short', 'standard', 'long'].includes(lengthPreference)) throw new Error('検出モード・長さの設定が正しくありません。');
    if (value.smoothSeam !== undefined && typeof value.smoothSeam !== 'boolean') throw new Error('滑らかさの設定が正しくありません。');
    const groups = mode === 'rhythm' ? [.45, .45, 0, .1] : mode === 'melody' ? [.08, .08, .78, .06] : [.25, .25, .4, .1];
    return { mode, lengthPreference, smoothSeam: value.smoothSeam === true, fixedStart: value.fixedStart, groups };
  }
  function minimumLoopLength(model, rate) {
    // Length preferences are constraints on the entire decoded track, not score hints.
    if (model.options.lengthPreference === 'long') return Math.ceil(model.total / 2);
    if (model.options.lengthPreference === 'standard') return Math.ceil(model.total / 4);
    const seconds = (model.last - model.first) * model.hop / rate;
    return Math.ceil(rate * Math.max(1, Math.min(4, seconds * .06)));
  }
  function lengthPenalty(model, length) {
    const proportion = Math.max(0, Math.min(1, length / Math.max(1, (model.last - model.first) * model.hop)));
    return model.options.lengthPreference === 'short' ? .12 * proportion : model.options.lengthPreference === 'long' ? .12 * (1 - proportion) : 0;
  }
  function coarseContext(model) {
    // Harmonic progressions need a longer first-stage context before nearby B values merge.
    return model.options.mode === 'melody' ? [-40, -24, -8, 0, 8, 24, 40] : model.options.mode === 'balance' ? [-24, -8, 0, 8, 24] : [-8, 0, 8];
  }
  function checkDetectionInput(channels, sampleRate) {
    integer(sampleRate, 'sampleRate', 8000, 192000);
    if (!Array.isArray(channels) || !channels.length || channels.length > 2) throw new Error('音声はモノラルかステレオが必要です。');
    if (!(channels[0] instanceof Float32Array)) throw new Error('音声データが正しくありません。');
    const total = channels[0].length;
    if (total < sampleRate * 2) throw new Error('自動検出には 2 秒以上の音声が必要です。短い音は手動で指定してください。');
    if (total > sampleRate * 600 || total * channels.length * 4 > 256 * 1024 * 1024) throw new Error('自動検出の上限は 10 分 / PCM 256 MiB です。');
    if (channels.some(c => !(c instanceof Float32Array) || c.length !== total)) throw new Error('チャンネル長・音声データが正しくありません。');
    return total;
  }
  function checkCancelled(cancelled) { if (cancelled && cancelled()) throw new Error('検出を中止しました。'); }
  function fftPlan(size) {
    const reverse = new Uint32Array(size), cosine = new Float64Array(size / 2), sine = new Float64Array(size / 2);
    for (let i = 1; i < size; i++) reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * (size / 2));
    for (let i = 0; i < size / 2; i++) { cosine[i] = Math.cos(2 * Math.PI * i / size); sine[i] = Math.sin(2 * Math.PI * i / size); }
    return { reverse, cosine, sine };
  }
  function fftPower(real, imag, { reverse, cosine, sine }) {
    const n = real.length;
    for (let i = 0; i < n; i++) if (reverse[i] > i) { const v = real[i]; real[i] = real[reverse[i]]; real[reverse[i]] = v; }
    imag.fill(0);
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2, stride = n / size;
      for (let base = 0; base < n; base += size) for (let j = 0; j < half; j++) {
        const p = base + j, q = p + half, t = j * stride;
        const r = real[q] * cosine[t] + imag[q] * sine[t], m = imag[q] * cosine[t] - real[q] * sine[t];
        real[q] = real[p] - r; imag[q] = imag[p] - m; real[p] += r; imag[p] += m;
      }
    }
  }
  async function analyseLoopFeatures(channels, rate, onProgress, cancelled, options, withBeats = false) {
    const total = checkDetectionInput(channels, rate), factor = Math.max(1, Math.floor(rate / 8000));
    const hop = Math.round(rate * .03), size = 1024, dimensions = featureWeights.length, count = Math.ceil(total / hop);
    const features = new Float32Array(count * dimensions), pitch = new Float32Array(count * 18), rms = new Float32Array(count), sampleCounts = new Uint32Array(count);
    const down = channels.map(() => new Float32Array(Math.ceil(total / factor)));
    // Average before decimation; do not mono-sum L/R, which would erase opposite-phase bass.
    for (let base = 0; base < down[0].length; base += 32768) {
      checkCancelled(cancelled);
      const limit = Math.min(down[0].length, base + 32768);
      for (let c = 0; c < channels.length; c++) for (let j = base; j < limit; j++) {
        let value = 0, power = 0, end = Math.min(total, (j + 1) * factor);
        for (let i = j * factor; i < end; i++) {
          if (!Number.isFinite(channels[c][i])) throw new Error('音声に不正なサンプルが含まれています。');
          value += channels[c][i];
          power += channels[c][i] ** 2;
        }
        down[c][j] = value / (end - j * factor);
        const frame = Math.floor(j * factor / hop); rms[frame] += power; sampleCounts[frame] += end - j * factor;
      }
      if (onProgress) onProgress(.08 * limit / down[0].length); await tick();
    }
    // Full-rate block energy keeps high hats/noise above the spectral analysis Nyquist visible.
    for (let i = 0; i < count; i++) rms[i] = Math.sqrt(rms[i] / Math.max(1, sampleCounts[i]));
    const real = new Float64Array(size), imag = new Float64Array(size), window = new Float64Array(size);
    const plan = fftPlan(size);
    for (let i = 0; i < size; i++) window[i] = .5 - .5 * Math.cos(2 * Math.PI * i / (size - 1));
    // Reuse the stereo power spectrum. Only precise detection needs onset
    // strength, bass energy and the 120–1600 Hz attack spectrum.
    const hzPerBin = rate / factor / size, lowBin = Math.ceil(120 / hzPerBin);
    const bins = Math.ceil(1600 / hzPerBin) - lowBin;
    const previous = new Float64Array(size / 2 + 1);
    const pulse = withBeats ? { flux: new Float32Array(count), bass: new Float32Array(count),
      timbre: new Float32Array(count * bins), bins } : null;
    const edges = [25, 45, 65, 90, 125, 180, 260, 500, 1000, 2000, 3500, rate / factor / 2 + 1];
    const bands = new Int8Array(size / 2 + 1); bands.fill(-1);
    for (let k = 1; k <= size / 2; k++) { const hz = k * rate / factor / size; for (let b = 0; b < 11; b++) if (hz >= edges[b] && hz < edges[b + 1]) { bands[k] = b; break; } }
    let peakRms = 0;
    for (let frame = 0; frame < count; frame++) {
      if (frame % 32 === 0) { checkCancelled(cancelled); if (onProgress) onProgress(.08 + .27 * frame / count); await tick(); }
      const powers = new Float64Array(11), spectrum = new Float64Array(size / 2 + 1), center = Math.round(frame * hop / factor);
      for (const channel of down) {
        for (let j = 0; j < size; j++) { const pos = center + j - size / 2, value = pos >= 0 && pos < channel.length ? channel[pos] : 0; real[j] = value * window[j]; }
        fftPower(real, imag, plan);
        for (let k = 1; k <= size / 2; k++) {
          spectrum[k] += (real[k] ** 2 + imag[k] ** 2) / (size * size * channels.length);
        }
      }
      let peakPower = 0;
      for (let k = 1; k <= size / 2; k++) { if (bands[k] >= 0) powers[bands[k]] += spectrum[k]; peakPower = Math.max(peakPower, spectrum[k]); }
      if (pulse) {
        let flux = 0;
        for (let k = 1; k <= size / 2; k++) {
          const magnitude = Math.sqrt(spectrum[k]), log = Math.log1p(size * magnitude);
          flux += Math.max(0, log - previous[k]);
          previous[k] = log;
          if (k >= lowBin && k < lowBin + bins) pulse.timbre[frame * bins + k - lowBin] = magnitude;
        }
        pulse.flux[frame] = frame ? flux / (size / 2) : 0;
        pulse.bass[frame] = Math.sqrt(powers[0] + powers[1] + powers[2] + powers[3]);
      }
      // Interpolated spectral peaks -> pitch classes plus octave/register distribution.
      // This is a mixed-audio harmonic fingerprint, not a separated melody track.
      const pitchOffset = frame * 18;
      for (let k = 4; k < size / 2 - 4; k++) {
        if (spectrum[k] < peakPower * .01 || spectrum[k] < 1e-9 || spectrum[k] <= spectrum[k - 1] || spectrum[k] < spectrum[k + 1]) continue;
        const localFloor = (spectrum[k - 4] + spectrum[k - 3] + spectrum[k + 3] + spectrum[k + 4]) / 4;
        if (spectrum[k] < localFloor * 8) continue;
        const left = Math.log(Math.max(1e-20, spectrum[k - 1])), middle = Math.log(spectrum[k]), right = Math.log(Math.max(1e-20, spectrum[k + 1]));
        const denominator = left - 2 * middle + right, shift = denominator ? Math.max(-.5, Math.min(.5, .5 * (left - right) / denominator)) : 0;
        const frequency = (k + shift) * rate / factor / size, note = Math.round(69 + 12 * Math.log2(frequency / 440));
        // Very low bass/kick fundamentals are already compared separately by bass features.
        if (note < 48 || note > 107) continue;
        const weight = Math.sqrt(spectrum[k]); pitch[pitchOffset + note % 12] += weight; pitch[pitchOffset + 12 + Math.floor((note - 36) / 12)] += weight;
      }
      for (const [begin, end] of [[0, 12], [12, 18]]) {
        let norm = 0; for (let d = begin; d < end; d++) norm += pitch[pitchOffset + d] ** 2; norm = Math.sqrt(norm);
        if (norm) for (let d = begin; d < end; d++) pitch[pitchOffset + d] /= norm;
      }
      const offset = frame * dimensions;
      for (let d = 0; d < 11; d++) features[offset + d] = Math.log1p(powers[d] / 1e-7);
      const power = rms[frame] ** 2; peakRms = Math.max(peakRms, rms[frame]);
      features[offset + 11] = Math.log1p(power / 1e-6);
      if (frame) {
        for (let d = 0; d < 6; d++) features[offset + 12] += Math.max(0, features[offset + d] - features[offset - dimensions + d]) / 6;
        for (let d = 8; d < 11; d++) features[offset + 13] += Math.max(0, features[offset + d] - features[offset - dimensions + d]) / 3;
        features[offset + 13] += Math.max(0, features[offset + 11] - features[offset - dimensions + 11]) * .5;
      }
    }
    const threshold = Math.max(.0005, peakRms * .025); let first = 0, last = count - 1;
    while (first < count && rms[first] < threshold) first++;
    while (last > first && rms[last] < threshold) last--;
    if (peakRms < .002 || (last - first) * hop < rate) throw new Error('無音、または短すぎる有音部です。候補を作成しませんでした。');
    // Song-wide scales retain loudness and bass changes instead of normalizing every frame away.
    for (let d = 0; d < dimensions; d++) {
      let sum = 0, square = 0;
      for (let i = first; i <= last; i++) { const v = features[i * dimensions + d]; sum += v; square += v * v; }
      const n = last - first + 1, scale = Math.max(.5, Math.sqrt(Math.max(0, square / n - (sum / n) ** 2)));
      for (let i = 0; i < count; i++) features[i * dimensions + d] /= scale;
    }
    return { features, pitch, rms, threshold, first, last, hop, count, dimensions, total, options, down, factor, pulse };
  }
  function featureDistance(model, a, b, offsets, detail = false) {
    const { features, dimensions, count } = model;
    let bass = 0, rhythm = 0, melody = 0, other = 0, bassWeight = 0, rhythmWeight = 0, otherWeight = 0, available = 0;
    for (const k of offsets) {
      if (a + k < 0 || b + k < 0 || a + k >= count || b + k >= count) continue;
      available++;
      const x = (a + k) * dimensions, y = (b + k) * dimensions;
      for (let d = 0; d < dimensions; d++) {
        const v = Math.min(9, (features[x + d] - features[y + d]) ** 2) * featureWeights[d];
        if (d < 6 || d === 12) { bass += v; bassWeight += featureWeights[d]; }
        else if (d >= 8 && d !== 11) { rhythm += v; rhythmWeight += featureWeights[d]; }
        else { other += v; otherWeight += featureWeights[d]; }
      }
      if (detail || model.options.groups[2]) {
        const px = (a + k) * 18, py = (b + k) * 18;
        for (let d = 0; d < 18; d++) melody += (model.pitch[px + d] - model.pitch[py + d]) ** 2 * (d < 12 ? .75 : .25) * 1.5;
      }
    }
    if (!available) return detail ? { error: Infinity, bass: Infinity, rhythm: Infinity, melody: Infinity } : Infinity;
    bass /= bassWeight; rhythm /= rhythmWeight; other /= otherWeight; melody /= available;
    const w = model.options.groups, error = w[0] * bass + w[1] * rhythm + w[2] * melody + w[3] * other + .06 * (1 - available / offsets.length);
    return detail ? { error, bass, rhythm, melody } : error;
  }
  function retainSeed(seeds, candidate, gap, limit) {
    const duplicate = seeds.findIndex(c => Math.abs(c.b - candidate.b) < gap);
    if (duplicate >= 0) { if (seeds[duplicate].error <= candidate.error) return; seeds.splice(duplicate, 1); }
    seeds.push(candidate); seeds.sort((a, b) => a.error - b.error); if (seeds.length > limit) seeds.pop();
  }
  function waveformMatch(channels, rate, a, b) {
    const total = channels[0].length, window = Math.round(rate * .05), step = Math.max(1, Math.floor(rate / 6000));
    let difference = 0, power = 0, aPower = 0, bPower = 0, n = 0;
    for (const channel of channels) for (let k = -window; k <= window; k += step) {
      if (a + k < 0 || b + k < 0 || a + k >= total || b + k >= total) continue;
      const x = channel[a + k], y = channel[b + k]; difference += (x - y) ** 2; power += x * x + y * y; aPower += x * x; bPower += y * y; n++;
    }
    if (!n || Math.min(aPower, bPower) / n < 1e-7) return null;
    const level = Math.sqrt(power / (2 * n)), jump = seamStats(channels, a, b).jump;
    const click = Math.min(3, jump / Math.max(.002, level * 2));
    const mismatch = difference / Math.max(1e-12, power), levelDifference = Math.min(3, Math.abs(Math.log((aPower + 1e-12) / (bPower + 1e-12))));
    return { error: mismatch + click * .2, smoothError: mismatch * .55 + click * .6 + levelDifference * .25, click, levelDifference };
  }
  async function refineLoopSeeds(channels, rate, model, seeds, fixedStart, minimumEnd, onProgress, cancelled) {
    const context = [-60, -40, -24, -12, -6, 0, 6, 12, 24, 40, 60];
    for (const seed of seeds) seed.error = featureDistance(model, seed.a, seed.b, context) + lengthPenalty(model, (seed.b - seed.a) * model.hop);
    seeds.sort((a, b) => a.error - b.error);
    const diverse = [];
    for (const seed of seeds) {
      if (diverse.every(c => Math.abs(c.a - seed.a) > 8 || Math.abs((c.b - c.a) - (seed.b - seed.a)) > 8)) diverse.push(seed);
      if (diverse.length === 48) break;
    }
    const results = [], minLength = minimumLoopLength(model, rate), options = model.options;
    const contextWeight = options.smoothSeam ? .4 : options.mode === 'melody' ? .8 : options.mode === 'balance' ? .7 : .65;
    for (let i = 0; i < diverse.length; i++) {
      checkCancelled(cancelled); if (onProgress) onProgress(.75 + .25 * i / diverse.length); await tick();
      const seed = diverse[i], roughA = seed.a * model.hop;
      const a = fixedStart === undefined ? snapZero(channels, roughA, Math.round(rate * .004), 0, model.total - minLength) : fixedStart;
      const roughB = seed.b * model.hop + (a - roughA), low = Math.max(a + minLength, minimumEnd || 0, roughB - model.hop * 2);
      const high = Math.min(model.total, roughB + model.hop * 2); let best = null;
      const evaluate = end => {
        const waveform = waveformMatch(channels, rate, a, end); if (!waveform) return;
        const detail = featureDistance(model, Math.round(a / model.hop), Math.min(model.count - 1, Math.round(end / model.hop)), context, true);
        const waveError = options.smoothSeam ? waveform.smoothError : waveform.error;
        const error = detail.error * contextWeight + waveError * (1 - contextWeight);
        if (!best || error < best.error) best = { end, error, detail, waveform };
      };
      // Coarse millisecond search, then sub-millisecond and exact single-sample search.
      const step = Math.max(1, Math.round(rate * .001));
      for (let end = Math.ceil(low); end <= high; end += step) evaluate(end);
      if (!best) continue;
      for (const fineStep of [Math.max(1, Math.floor(step / 8)), 1]) {
        const center = best.end, radius = fineStep === 1 ? Math.max(2, Math.floor(step / 8)) : step;
        for (let end = Math.max(Math.ceil(low), center - radius); end <= Math.min(high, center + radius); end += fineStep) evaluate(end);
      }
      results.push({ loopStart: a, loopLength: best.end - a, score: 1 / (1 + best.error), bassScore: 1 / (1 + best.detail.bass), rhythmScore: 1 / (1 + best.detail.rhythm), melodyScore: 1 / (1 + best.detail.melody), seamScore: 1 / (1 + (options.smoothSeam ? best.waveform.smoothError : best.waveform.error)), rank: best.error + lengthPenalty(model, best.end - a), detectionMode: options.mode });
    }
    results.sort((a, b) => a.rank - b.rank);
    const chosen = [];
    for (const c of results) {
      if (chosen.every(x => Math.abs(x.loopStart - c.loopStart) > rate * .3 || Math.abs(x.loopLength - c.loopLength) > rate * .3)) chosen.push(c);
      if (chosen.length === 8) break;
    }
    checkCancelled(cancelled); if (onProgress) onProgress(1);
    return chosen.map(({ rank, ...c }) => c);
  }
  async function fixedStartCandidates(channels, rate, model, start, minEnd, onProgress, cancelled) {
    minEnd = Math.max(minEnd, start + minimumLoopLength(model, rate));
    const a = Math.round(start / model.hop), seeds = [], firstB = Math.ceil(minEnd / model.hop), context = coarseContext(model);
    for (let b = firstB; b <= model.last; b++) {
      if (b % 64 === 0) { checkCancelled(cancelled); if (onProgress) onProgress(.35 + .4 * (b - firstB) / Math.max(1, model.last - firstB)); await tick(); }
      if (model.rms[b] < model.threshold) continue;
      const error = featureDistance(model, a, b, context) + lengthPenalty(model, (b - a) * model.hop);
      if (seeds.length < 64 || error < seeds[seeds.length - 1].error) retainSeed(seeds, { a, b, error }, 8, 64);
    }
    return refineLoopSeeds(channels, rate, model, seeds, start, minEnd, onProgress, cancelled);
  }
  function startFrames(model, minFrames, gridSize, onsetLimit) {
    const starts = new Set();
    const startStep = Math.max(1, Math.ceil((model.last - model.first - minFrames) / gridSize));
    for (let a = model.first; a <= model.last - minFrames; a += startStep) starts.add(a);
    const onsets = [], strength = i => model.features[i * model.dimensions + 12] + model.features[i * model.dimensions + 13];
    for (let a = Math.max(1, model.first); a < model.last - minFrames; a++) if (strength(a) > .5 && strength(a) > strength(a - 1) && strength(a) >= strength(a + 1)) onsets.push(a);
    onsets.sort((a, b) => strength(b) - strength(a)); const selectedOnsets = [];
    for (const a of onsets) { if (selectedOnsets.every(x => Math.abs(x - a) > 8)) { starts.add(a); selectedOnsets.push(a); } if (selectedOnsets.length === onsetLimit) break; }
    return [...starts].sort((a, b) => a - b);
  }
  async function detectSimple(channels, sampleRate, onProgress, cancelled, value) {
    const options = detectionOptions(value), total = checkDetectionInput(channels, sampleRate);
    if (options.fixedStart !== undefined) integer(options.fixedStart, '固定するA', 0, total - 1);
    const model = await analyseLoopFeatures(channels, sampleRate, onProgress, cancelled, options);
    if (options.fixedStart !== undefined) {
      const chosen = await fixedStartCandidates(channels, sampleRate, model, options.fixedStart, options.fixedStart + minimumLoopLength(model, sampleRate), onProgress, cancelled);
      if (!chosen.length) throw new Error('指定した長さで、固定した A とつながる候補がありません。A を手前に戻すか、固定を外すか、長さの条件を変えてください。');
      return chosen;
    }
    const minFrames = Math.ceil(minimumLoopLength(model, sampleRate) / model.hop);
    const ordered = startFrames(model, minFrames, 200, 80), seeds = [], context = coarseContext(model);
    for (let i = 0; i < ordered.length; i++) {
      checkCancelled(cancelled); const a = ordered[i], local = [];
      if (model.rms[a] < model.threshold) continue;
      for (let b = a + minFrames; b <= model.last; b++) {
        if (model.rms[b] < model.threshold) continue;
        const error = featureDistance(model, a, b, context) + lengthPenalty(model, (b - a) * model.hop);
        if (local.length < 6 || error < local[local.length - 1].error) retainSeed(local, { a, b, error }, 8, 6);
      }
      seeds.push(...local); if (onProgress) onProgress(.35 + .4 * (i + 1) / ordered.length); await tick();
    }
    const chosen = await refineLoopSeeds(channels, sampleRate, model, seeds, undefined, 0, onProgress, cancelled);
    if (!chosen.length) throw new Error('指定した長さを満たす候補がありません。長さの条件を変えるか、手動で範囲を選んでください。');
    return chosen;
  }
  async function detectLonger(channels, sampleRate, start, currentEnd, onProgress, cancelled, value) {
    const options = detectionOptions(value), total = checkDetectionInput(channels, sampleRate);
    integer(start, '開始', 0, total - 1); integer(currentEnd, '終了', start + 1, total);
    const minEnd = currentEnd + Math.max(Math.round(sampleRate * 0.5), Math.round((currentEnd - start) * 0.1));
    if (minEnd > total) throw new Error('これ以上長くできる範囲がありません。B を手前に戻してからお試しください。');
    let model;
    try { model = await analyseLoopFeatures(channels, sampleRate, onProgress, cancelled, options); }
    catch (e) { if (/無音/.test(e.message)) throw new Error('A とつながる長めの候補が見つかりませんでした。'); throw e; }
    const chosen = await fixedStartCandidates(channels, sampleRate, model, start, minEnd, onProgress, cancelled);
    if (!chosen.length) throw new Error('指定した長さで A とつながる長めの候補が見つかりませんでした。A を手前に戻すか、長さの条件を変えるか、B を手動で調整してください。');
    return chosen;
  }
  // Cover the song at several lengths before spending time on PCM alignment.
  // A quiet fade-in and a quiet fade-out can be spectrally very similar.
  function quietEdges(model) {
    const { first, last, rms, threshold } = model;
    const levels = rms.slice(first, last + 1).sort();
    const normal = Math.max(threshold, levels[Math.floor(levels.length * .65)] * .5);
    const penalty = new Float32Array(rms.length);
    for (let i = first; i <= last; i++) {
      const left = Math.max(first, i - 7), right = Math.min(last, i + 7);
      let energy = 0;
      for (let k = left; k <= right; k++) energy += rms[k] ** 2;
      penalty[i] = Math.max(0, 1 - Math.sqrt(energy / (right - left + 1)) / normal) ** 2;
    }
    return penalty;
  }
  // Locate a recurring pulse in the *changes* of the spectrum. Padding and
  // sub-bin interpolation matter over a loop hundreds of beats long.
  function estimateBeat(model, rate) {
    const { flux } = model.pulse, fps = rate / model.hop;
    if (flux.length < fps * 8) return null;
    const n = 2 ** Math.ceil(Math.log2(flux.length * 8));
    const re = new Float64Array(n), im = new Float64Array(n);
    const sum = flux.reduce((total, x) => total + x, 0), mean = sum / flux.length;
    if (mean < 1e-6) return null;
    for (let i = 0; i < flux.length; i++) re[i] = flux[i] - mean;
    fftPower(re, im, fftPlan(n));
    const resolution = fps * 60 / n, from = Math.ceil(70 / resolution), to = Math.floor(175 / resolution);
    const band = new Float64Array(to - from + 1);
    let best = 0;
    for (let i = 0; i < band.length; i++) {
      band[i] = Math.hypot(re[from + i], im[from + i]);
      if (band[i] > band[best]) best = i;
    }
    const peak = band[best], left = band[best - 1] ?? peak, right = band[best + 1] ?? peak;
    const shift = .5 * (left - right) / (left + right - 2 * peak || 1);
    let bpm = (from + best + shift) * resolution;
    // A subdivision can be louder than the beat itself. Prefer half time
    // only if it is also a spectral peak and the accents repeat better.
    const correlation = tempo => {
      const lag = Math.round(fps * 60 / tempo);
      let dot = 0, power = 0;
      for (let i = lag; i < flux.length; i++) {
        const x = flux[i] - mean, y = flux[i - lag] - mean;
        dot += x * y; power += x * x + y * y;
      }
      return 2 * dot / Math.max(1e-12, power);
    };
    const half = Math.round(bpm / (2 * resolution)) - from;
    if (half >= 0 && band[half] > peak * .5 && correlation(bpm / 2) > correlation(bpm) + .25) bpm /= 2;
    const contrast = peak / Math.max(1e-9, band.sort()[Math.floor(band.length / 2)]);
    // A single isolated hit, stationary tone or drifting tempo is not a grid.
    if (peak / sum < .055 || contrast < 4 || flux.length * bpm < fps * 60 * 12 || correlation(bpm) < .15) return null;
    return { bpm, period: rate * 60 / bpm };
  }
  // Attack time is earlier than the peak in the 30 ms bass envelope.
  // Find the steepest 4 ms rise of high-frequency energy in the original PCM.
  function attackSample(channels, rate, peak) {
    const ms = Math.round(peak * 1000 / rate), start = Math.max(0, ms - 110);
    const slopes = new Float64Array(ms - start);
    for (let j = 0; j < slopes.length; j++) {
      const from = Math.max(1, Math.round((start + j) * rate / 1000));
      const to = Math.round((start + j + 1) * rate / 1000);
      let power = 0;
      for (const data of channels) for (let i = from; i < to; i++) power += (data[i] - data[i - 1]) ** 2;
      slopes[j] = Math.log(1e-4 + Math.sqrt(power / ((to - from) * channels.length)));
    }
    let rise = 0, position = 0;
    for (let j = 4; j <= slopes.length - 8; j++) {
      let diff = 0;
      for (let k = 0; k < 4; k++) diff += slopes[j + k] - slopes[j - 4 + k];
      if (diff > rise) { rise = diff; position = start + j; }
    }
    return rise > 1 ? Math.round(position * rate / 1000) : null;
  }
  // At each of the eight preceding and following beats, allow a little
  // human timing variation. Ignore unavailable beats at the ends of the file.
  function beatMatch(model, a, b) {
    const { period, flux } = model.pulse, { hop, count } = model;
    let dot = 0, energy = 0, available = 0;
    for (let k = -8; k <= 8; k++) {
      const i = Math.round((a + k * period) / hop), j = Math.round((b + k * period) / hop);
      if (i < 1 || j >= count - 1) continue;
      const x = Math.max(flux[i - 1], flux[i], flux[i + 1]);
      const y = Math.max(flux[j - 1], flux[j], flux[j + 1]);
      dot += x * y; energy += x * x + y * y;
      available++;
    }
    const rhythm = 2 * dot / Math.max(1e-12, energy);
    const beats = (b - a) / period, nearest = Math.round(beats);
    const drift = Math.abs(beats - nearest);
    // Meter is unknown: prefer complete groups, but never impose 4/4.
    const group = nearest % 4 === 0 || nearest % 3 === 0 ? 0 : .08;
    return { rhythm, drift, group, coverage: available / 17 };
  }
  function attackProfile(model, sample, low) {
    const { hop, count, pulse } = model, { bass, period, timbre, bins } = pulse;
    const at = Math.round(sample / hop), span = Math.round(8 * period / hop);
    const from = Math.max(0, at - span), to = Math.min(count, at + 7);
    let quiet = 0;
    for (let i = from; i < at - 2; i++) if (bass[i] < low) quiet++;
    const color = new Float32Array(bins);
    for (let i = at; i < to; i++) for (let j = 0; j < bins; j++) color[j] += timbre[i * bins + j];
    const norm = Math.sqrt(color.reduce((sum, x) => sum + x * x, 0));
    if (norm) for (let j = 0; j < bins; j++) color[j] /= norm;
    return { sample, color, release: quiet / (span - 2), level: (bass[at + 1] + bass[at + 2]) / 2 };
  }
  // A return from a break may be an excellent musical join even when the
  // actual instruments differ. Search these pairs independently so a short
  // waveform comparison cannot eliminate them before ranking.
  async function beatSeeds(channels, rate, model, minimum, onProgress, cancelled) {
    const { options, hop, first, last, pulse } = model;
    const estimate = estimateBeat(model, rate);
    if (!estimate) return [];
    Object.assign(pulse, estimate);
    const { bass, period } = pulse, levels = bass.slice(first, last + 1).sort();
    const low = levels[Math.floor(levels.length * .4)], high = levels[Math.floor(levels.length * .9)];
    if (high < .0005 || high < low * 1.5) return [];
    const profiles = [];
    for (let i = Math.max(first, 4); i <= Math.min(model.count - 5, last); i++) {
      if (i % 256 === 0) {
        checkCancelled(cancelled); if (onProgress) onProgress(.35 + .035 * i / model.count); await tick();
      }
      if (bass[i] < high || bass[i] < Math.max(...bass.subarray(i - 3, i + 4))) continue;
      const sample = attackSample(channels, rate, i * hop);
      if (sample === null || sample < period || sample > model.total - period) continue;
      const profile = attackProfile(model, sample, low);
      if (profile.level >= high * .6) profiles.push(profile);
    }
    const salience = p => p.release + .25 * Math.min(2, p.level / high);
    profiles.sort((x, y) => salience(y) - salience(x));
    const events = profiles.slice(0, 384).sort((x, y) => x.sample - y.sample);
    const fixed = options.fixedStart;
    const starts = fixed === undefined ? events : events.some(x => Math.abs(x.sample - fixed) <= rate * .02)
      ? [attackProfile(model, fixed, low)] : [];
    const pairs = [];
    for (let i = 0; i < starts.length; i++) {
      if (i % 64 === 0) {
        checkCancelled(cancelled); if (onProgress) onProgress(.385 + .015 * i / starts.length); await tick();
      }
      const a = starts[i];
      for (const b of events) {
        const length = b.sample - a.sample;
        if (length < minimum || length < 4 * period) continue;
        const match = beatMatch(model, a.sample, b.sample);
        if (match.drift > .1 || match.coverage < .5) continue;
        let tone = 0;
        for (let k = 0; k < a.color.length; k++) tone += a.color[k] * b.color[k];
        const level = Math.abs(Math.log((a.level + 1e-8) / (b.level + 1e-8)));
        const toneWeight = options.mode === 'melody' ? .4 : options.mode === 'rhythm' ? .1 : .25;
        const error = .25 * (2 - a.release - b.release) + (.55 - toneWeight) * (1 - match.rhythm)
          + toneWeight * (1 - Math.min(1, tone)) + .2 * level + 2 * match.drift + match.group + .12 * (1 - match.coverage);
        pairs.push({ start: a.sample, end: b.sample, error, rank: error - .25 * length / model.total });
      }
    }
    return pairs.sort((x, y) => x.rank - y.rank).slice(0, 32);
  }
  const preciseContext = [-80, -60, -40, -27, -18, -12, -8, -5, -3, -2, -1, 0, 1, 2, 3, 5, 8, 12, 18, 27, 40, 60, 80];
  async function preciseSeeds(model, minLength, quiet, onProgress, cancelled) {
    const { first, last, rms, threshold, hop, options } = model;
    const minFrames = Math.floor(minLength / hop), span = last - first;
    const fixed = options.fixedStart !== undefined;
    if (fixed && options.fixedStart + minLength > model.total) return [];
    const starts = fixed ? [Math.round(options.fixedStart / hop)] : startFrames(model, minFrames, 360, 120);
    if (fixed && !rms.subarray(Math.max(0, starts[0] - 4), starts[0] + 5).some(level => level >= threshold)) {
      throw new Error('固定した A の周辺が無音です。音のある位置に A を移すか、固定を外してください。');
    }
    const context = coarseContext(model), seeds = [];
    let nextYield = 0;
    for (let i = 0; i < starts.length; i++) {
      checkCancelled(cancelled);
      if (Date.now() >= nextYield) {
        if (onProgress) onProgress(.4 + .31 * i / starts.length);
        await tick(); nextYield = Date.now() + 12;
      }
      const a = starts[i];
      if (!fixed && rms[a] < threshold) continue;
      const buckets = [[], [], [], [], []];
      const firstB = fixed ? Math.floor((options.fixedStart + minLength) / hop) : a + minFrames;
      for (let b = Math.min(firstB, model.count - 1); b <= last; b++) {
        if (rms[b] < threshold) continue;
        const fraction = (b - a) / span;
        const local = buckets[fraction >= .9 ? 4 : Math.floor(fraction * 4)];
        const error = featureDistance(model, a, b, context) + quiet[b] - .12 * fraction;
        const limit = fixed ? 36 : 3;
        if (local.length < limit || error < local[local.length - 1].error) retainSeed(local, { a, b, error }, 5, limit);
      }
      for (const bucket of buckets) seeds.push(...bucket);
    }
    for (let i = 0; i < seeds.length; i++) {
      if (i % 512 === 0) {
        checkCancelled(cancelled); if (onProgress) onProgress(.71 + .04 * i / seeds.length); await tick();
      }
      const seed = seeds[i], { a, b } = seed;
      seed.error = featureDistance(model, a, b, preciseContext) + quiet[a] + quiet[b];
      seed.coverage = (b - a) / span;
    }
    // Keep both the best musical matches and longer near-matches. Separate
    // neighbouring points on the same diagonal of the similarity matrix.
    const chosen = [];
    for (const [bias, limit] of [[0, 40], [.32, 96]]) {
      seeds.sort((x, y) => (x.error - y.error) - bias * (x.coverage - y.coverage));
      // On long tracks, many repetitions of one phrase can crowd out
      // every near-full-length option. Reserve a match per percentage band.
      if (bias === 0) {
        const longest = new Map();
        for (const seed of seeds) {
          const band = Math.floor(seed.coverage * 100);
          if (band >= 90 && !longest.has(band)) longest.set(band, seed);
        }
        chosen.push(...longest.values());
      }
      for (const seed of seeds) {
        if (chosen.every(x => Math.abs(x.a - seed.a) > 6 || Math.abs((x.b - x.a) - (seed.b - seed.a)) > 4)) chosen.push(seed);
        if (chosen.length >= limit) break;
      }
    }
    return chosen;
  }
  // Normalized squared difference is sensitive to phase AND gain. Compare
  // the channels separately so opposite-polarity stereo isn't summed away.
  function pcmError(channels, a, b, window, step) {
    const from = -Math.min(a, window), to = Math.min(window, channels[0].length - b);
    let diff = 0, power = 0;
    for (const data of channels) for (let k = from; k < to; k += step) {
      const x = data[a + k], y = data[b + k];
      diff += (x - y) ** 2; power += x * x + y * y;
    }
    return power > 1e-9 ? diff / power : Infinity;
  }
  function alignEnd(channels, rate, model, a, roughB, minLength, radius = model.hop * (model.options.fixedStart === undefined ? 1 : 2)) {
    const { down, factor, total } = model;
    const low = Math.max(a + minLength, roughB - radius), high = Math.min(total, roughB + radius);
    if (low > high) return null;
    const downA = Math.floor(a / factor), window = Math.round(.115 * rate / factor);
    const peaks = [];
    for (let b = Math.floor(low / factor); b <= Math.floor(high / factor); b++) {
      const error = pcmError(down, downA, b, window, 3);
      if (Number.isFinite(error) && (peaks.length < 3 || error < peaks[2].error)) {
        retainSeed(peaks, { b, error }, 5, 3);
      }
    }
    // A high-frequency signal can cancel exactly during decimation.
    if (!peaks.length) peaks.push({ b: Math.floor(Math.max(low, Math.min(high, roughB)) / factor) });
    let end, error = Infinity;
    for (const peak of peaks) {
      const center = a + (peak.b - downA) * factor;
      for (let b = Math.max(low, center - factor); b <= Math.min(high, center + factor); b++) {
        const cost = pcmError(channels, a, b, Math.round(rate * .115), 1);
        if (cost < error) { error = cost; end = b; }
      }
    }
    return end === undefined ? null : end;
  }
  // The final mixed sample is always A-1, so the jump at A alone says
  // nothing about a fade. Measure cancellation and mismatched attacks inside
  // the actual linear blend, in short blocks, including the weaker channel.
  function fadeCost(channels, rate, a, b, frames) {
    const block = Math.max(1, Math.min(Math.round(.012 * rate), Math.ceil(frames / 4)));
    let lost = 0, envelope = 0, power = 0, worst = 0;
    for (const data of channels) {
      for (let pos = 0; pos < frames; pos += block) {
        let x2 = 0, y2 = 0, mixed = 0, expected = 0;
        const end = Math.min(frames, pos + block);
        for (let i = pos; i < end; i++) {
          const x = data[b - frames + i], y = data[a - frames + i], w = i / (frames - 1);
          x2 += x * x; y2 += y * y;
          mixed += mixSample(x, y, w) ** 2;
          expected += (1 - w) * x * x + w * y * y;
        }
        const loss = Math.max(0, expected - mixed);
        worst = Math.max(worst, loss / (expected + .00001 * (end - pos)));
        lost += loss; envelope += (Math.sqrt(x2) - Math.sqrt(y2)) ** 2;
        power += x2 + y2;
      }
    }
    if (power < 1e-10) return Infinity;
    // An abrupt gain ramp makes a short, poorly matched splice conspicuous.
    const seconds = frames / rate;
    return (4 * lost + envelope) / power * (1 + .018 / seconds) + .45 * worst + .18 * seconds;
  }
  function bestFade(channels, rate, a, b, beat = 0) {
    const available = Math.min(a, b - a);
    if (available < rate * .001) {
      const match = waveformMatch(channels, rate, a, b);
      return { fadeFrames: 0, fadeSeconds: 0, cost: match ? match.smoothError : Infinity };
    }
    // For a beat entry, blend a portion of the pickup. If it is already
    // phase-coherent, leave the PCM free to select a much shorter fade.
    const window = Math.min(a, Math.round(beat / 3));
    const mismatch = window ? Math.min(1, pcmError(channels, a - window, b - window, window, 1)) : 0;
    let best = { cost: Infinity };
    for (const ms of [1, 2, 4, 8, 12, 20, 32, 50, 80, 125, 200, 320, 500, 800]) {
      if (rate * ms > available * 1000) break;
      const frames = Math.round(rate * ms / 1000);
      let cost = fadeCost(channels, rate, a, b, frames);
      if (window) cost += .16 * mismatch * Math.log2(frames / window) ** 2;
      if (cost < best.cost) best = { cost, fadeSeconds: ms / 1000, fadeFrames: frames };
    }
    return best;
  }
  // Keep the wider phrase in the score even when a short sample is repeated
  // verbatim. Compare the notes and bass on *both* sides at the refined lag.
  function phraseError(model, a, b) {
    const { pulse, pitch, hop, count, options } = model;
    const step = pulse.period || hop * 12;
    const w = options.mode === 'rhythm' ? .15 : options.mode === 'melody' ? .85 : .6;
    let cost = 0, weight = 0;
    for (let k = -8; k < 8; k += .5) {
      const i = Math.round((a + (k + .25) * step) / hop), j = Math.round((b + (k + .25) * step) / hop);
      if (i < 0 || j >= count) continue;
      let notes = 0;
      for (let d = 0; d < 12; d++) notes += (pitch[i * 18 + d] - pitch[j * 18 + d]) ** 2;
      const bass = Math.abs(pulse.bass[i] - pulse.bass[j]) / (pulse.bass[i] + pulse.bass[j] + .002);
      // Square before averaging so an exact short copy cannot wash out
      // a different progression several beats to either side.
      cost += (w * notes / 2 + (1 - w) * bass) ** 2;
      weight++;
    }
    return weight ? cost / weight : 0;
  }
  function preciseCandidate(channels, rate, model, seed, minLength, quiet) {
    const { hop, total, count, first, last, options, pulse } = model;
    const entry = seed.start !== undefined;
    const start = seed.start ?? options.fixedStart ?? seed.a * hop;
    let end;
    if (entry) {
      // Retain attack timing when the two drum sounds differ. With repeating
      // PCM recover the true period from the millisecond onset estimate.
      const aligned = alignEnd(channels, rate, model, start, seed.end, minLength, Math.round(rate * .002));
      end = aligned !== null && pcmError(channels, start, aligned, Math.round(rate * .12), 1) < .25 ? aligned : seed.end;
    } else end = alignEnd(channels, rate, model, start, start + (seed.b - seed.a) * hop, minLength);
    if (end === null) return null;
    const length = end - start;
    // Move both endpoints together to put the blend between attacks while
    // preserving the sample-accurate period. Never move a pinned A.
    let best = null;
    for (const ms of options.fixedStart === undefined && !entry ? [0, -15, 15, -45, 45, -90, 90] : [0]) {
      const a = start + Math.round(rate * ms / 1000), b = a + length;
      if (a < 0 || b > total || (options.fixedStart === undefined && a < rate * .001)) continue;
      const ia = Math.round(a / hop), ib = Math.min(count - 1, Math.round(b / hop));
      if (options.fixedStart === undefined && (ia < first || model.rms[ia] < model.threshold)) continue;
      if (ib > last || model.rms[ib] < model.threshold) continue;
      const wave = pcmError(channels, a, b, Math.round(rate * .12), 1);
      if (!Number.isFinite(wave)) continue;
      const fade = bestFade(channels, rate, a, b, entry ? pulse.period : 0);
      if (!Number.isFinite(fade.cost)) continue;
      const detail = featureDistance(model, ia, ib, preciseContext, true);
      // A period between two 30 ms analysis frames can look like a misplaced
      // drum hit. Trust sustained PCM agreement at the refined lag in that case.
      const window = Math.round(rate * .65);
      const context = Math.min(detail.error, pcmError(channels, a, b, window, Math.max(1, Math.floor(rate / 6000)))
        + .1 * (1 - Math.min(window, a, total - b) / window));
      const seam = .5 * wave + .5 * fade.cost;
      const contextWeight = options.smoothSeam ? .38 : options.mode === 'melody' ? .72 : .6;
      const match = pulse.period && beatMatch(model, a, b);
      const rhythm = match ? 1 - match.rhythm + match.drift + match.group : 0;
      const phrase = phraseError(model, a, b);
      // At a clearly matched return from a break the drums can change
      // instruments. Prioritize the attack pattern over raw sample equality.
      const local = contextWeight * context + (1 - contextWeight) * seam;
      const error = quiet[ia] + quiet[ib] + (entry
        ? seed.error + .12 * phrase + (options.smoothSeam ? .28 : .15) * local
        : .7 * local + .75 * phrase + .1 * rhythm);
      if (!best || error < best.error) best = { loopStart: a, loopLength: length, error,
        ...(match && { estimatedBpm: pulse.bpm, beatScore: match.rhythm }),
        fadeFrames: fade.fadeFrames, fadeSeconds: fade.fadeSeconds, seamScore: 1 / (1 + seam),
        bassScore: 1 / (1 + detail.bass), rhythmScore: 1 / (1 + detail.rhythm),
        melodyScore: 1 / (1 + detail.melody), detectionMode: options.mode };
    }
    return best;
  }
  // A track already made up of complete, identical cycles can loop in
  // full without any preroll. Verify the entire PCM before offering this.
  async function wholeCycles(channels, model, results, cancelled) {
    if (model.options.fixedStart > 0 || model.first > 0 || model.last < model.count - 1) return null;
    const n = model.total, checked = new Set();
    for (const result of results) {
      const period = Math.min(result.loopLength, n - result.loopLength);
      if (period <= 0 || n % period || checked.has(period)) continue;
      checked.add(period);
      let matches = true;
      for (const channel of channels) {
        for (let i = period; i < n; i++) {
          if (Math.abs(channel[i] - channel[i - period]) > 1e-6) { matches = false; break; }
          if (i % 1048576 === 0) { checkCancelled(cancelled); await tick(); }
        }
        if (!matches) break;
      }
      if (matches) return { ...result, loopStart: 0, loopLength: n, fadeFrames: 0, fadeSeconds: 0,
        ...(result.estimatedBpm && { beatScore: 1 }),
        error: 0, bassScore: 1, rhythmScore: 1, melodyScore: 1, seamScore: 1 };
    }
    return null;
  }
  async function detectPrecise(channels, sampleRate, onProgress, cancelled, value) {
    const options = detectionOptions(value), total = checkDetectionInput(channels, sampleRate);
    if (options.fixedStart !== undefined) integer(options.fixedStart, '固定するA', 0, total - 1);
    const model = await analyseLoopFeatures(channels, sampleRate, onProgress, cancelled, options, true);
    const minimum = minimumLoopLength(model, sampleRate), quiet = quietEdges(model);
    checkCancelled(cancelled);
    const entries = await beatSeeds(channels, sampleRate, model, minimum, onProgress, cancelled);
    model.pulse.timbre = null;
    const seeds = await preciseSeeds(model, minimum, quiet, onProgress, cancelled);
    seeds.push(...entries);
    const results = [];
    let nextYield = 0;
    for (let i = 0; i < seeds.length; i++) {
      checkCancelled(cancelled);
      if (Date.now() >= nextYield) {
        if (onProgress) onProgress(.75 + .24 * i / seeds.length);
        await tick(); nextYield = Date.now() + 12;
      }
      const result = preciseCandidate(channels, sampleRate, model, seeds[i], minimum, quiet);
      if (result) results.push(result);
    }
    if (!results.length) throw new Error('指定した条件で継ぎ目を検出できませんでした。A の固定や長さの条件を見直してください。');
    const full = await wholeCycles(channels, model, results, cancelled);
    if (full) results.push(full);
    // Prefer duration among comparable joins. A large mismatch cannot be
    // offset by length alone. Keep the reported similarity independent of it.
    const bestError = Math.min(...results.map(x => x.error));
    const tolerance = options.smoothSeam ? .035 : .1;
    const bias = options.lengthPreference === 'long' ? .2 : .15;
    const span = (model.last - model.first + 1) * model.hop;
    // When every join is imperfect, a few extra seconds should carry less
    // weight than preserving the phrase, even within the tolerance above.
    const rank = x => Math.max(0, x.error - bestError - tolerance)
      + .1 * x.error * (1 + x.error) - bias * x.loopLength / span;
    results.sort((x, y) => rank(x) - rank(y));
    const chosen = [];
    for (const { error, ...c } of results) {
      if (chosen.every(x => Math.abs(x.loopStart - c.loopStart) > sampleRate * .3 || Math.abs(x.loopLength - c.loopLength) > sampleRate * .3)) {
        chosen.push({ ...c, score: 1 / (1 + error) });
      }
      if (chosen.length === 8) break;
    }
    checkCancelled(cancelled); if (onProgress) onProgress(1);
    return chosen;
  }
  function playbackPosition(elapsedFrames, start, end, seamCount = 0, gap = 0, startOffset = 0, loop = true) {
    const elapsed = Math.max(0, elapsedFrames);
    if (!seamCount) { const position = startOffset + elapsed; return { sample: !loop || position < end ? position : start + (position - end) % (end - start), phase: 'intro', joined: loop && position >= end && (position - end) % (end - start) < 24000 }; }
    const offset = elapsed % (seamCount * 2 + gap);
    return { sample: offset < seamCount ? end - seamCount + offset : offset < seamCount * 2 ? start + offset - seamCount : null,
      phase: offset < seamCount ? 'tail' : offset < seamCount * 2 ? 'head' : 'gap', offset, joined: offset >= seamCount && offset < seamCount + Math.min(24000, seamCount) };
  }
  function encodeWav(channels, sampleRate, metadata) {
    const total = channels[0].length, channelCount = channels.length;
    integer(channelCount, 'channels', 1, 2);
    integer(sampleRate, 'sampleRate', 8000, 192000);
    integer(total, 'totalSamples', 1, 0x7fffffff);
    if (channels.some(channel => channel.length !== total)) throw new Error('チャンネル長が一致しません。');
    if (metadata) validateLoop(metadata, { trackId: metadata.trackId, sampleRate, totalSamples: total, channels: channelCount });
    const comment = metadata ? 'LOOPSTART=' + metadata.loopStart + '\nLOOPLENGTH=' + metadata.loopLength + '\0' : '';
    const commentSize = comment.length + (comment.length % 2);
    const extra = metadata ? 68 + 20 + commentSize : 0;
    const dataBytes = total * channelCount * 2;
    if (dataBytes + extra + 44 > 512 * 1024 * 1024) throw new Error('WAV 出力は 512 MiB までです。');
    const buffer = new ArrayBuffer(44 + dataBytes + extra), view = new DataView(buffer);
    let p = 0;
    const str = s => { for (let i = 0; i < s.length; i++) view.setUint8(p++, s.charCodeAt(i)); };
    const u16 = n => { view.setUint16(p, n, true); p += 2; };
    const u32 = n => { view.setUint32(p, n, true); p += 4; };
    str('RIFF'); u32(buffer.byteLength - 8); str('WAVE');
    str('fmt '); u32(16); u16(1); u16(channelCount); u32(sampleRate); u32(sampleRate * channelCount * 2); u16(channelCount * 2); u16(16);
    if (metadata) {
      str('smpl'); u32(60); u32(0); u32(0); u32(Math.round(1e9 / sampleRate)); u32(60); u32(0); u32(0); u32(0); u32(1); u32(0);
      u32(0); u32(0); u32(metadata.loopStart); u32(metadata.loopStart + metadata.loopLength - 1); u32(0); u32(0);
      str('LIST'); u32(12 + commentSize); str('INFO'); str('ICMT'); u32(comment.length); str(comment); if (comment.length % 2) p++;
    }
    str('data'); u32(dataBytes);
    for (let i = 0; i < total; i++) for (const channel of channels) {
      const value = Math.max(-1, Math.min(1, Number.isFinite(channel[i]) ? channel[i] : 0));
      view.setInt16(p, Math.round(value < 0 ? value * 32768 : value * 32767), true); p += 2;
    }
    return buffer;
  }
  return { integer, validateMetadata, validateLoop, parseCandidates, snapZero, seamStats, crossfadeTail, detectSimple, detectPrecise, detectLonger, playbackPosition, encodeWav };
});
