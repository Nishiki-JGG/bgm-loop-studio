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
        output[j] = (1 - weight) * tail + weight * preroll;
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
    const total = channels[0].length;
    if (total < sampleRate * 2) throw new Error('簡易検出には 2 秒以上の音声が必要です。短い音は手動で指定してください。');
    if (total > sampleRate * 600 || total * channels.length * 4 > 256 * 1024 * 1024) throw new Error('簡易検出の上限は 10 分 / PCM 256 MiB です。');
    if (channels.some(c => !(c instanceof Float32Array) || c.length !== total)) throw new Error('チャンネル長・音声データが正しくありません。');
    return total;
  }
  function checkCancelled(cancelled) { if (cancelled && cancelled()) throw new Error('検出を中止しました。'); }
  function fftPower(real, imag, reverse, cosine, sine) {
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
  async function analyseLoopFeatures(channels, rate, onProgress, cancelled, options) {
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
    const reverse = new Uint16Array(size), cosine = new Float64Array(size / 2), sine = new Float64Array(size / 2);
    for (let i = 0; i < size; i++) { let x = i, r = 0; for (let b = 0; b < 10; b++) { r = r * 2 + (x & 1); x >>= 1; } reverse[i] = r; window[i] = .5 - .5 * Math.cos(2 * Math.PI * i / (size - 1)); }
    for (let i = 0; i < size / 2; i++) { cosine[i] = Math.cos(2 * Math.PI * i / size); sine[i] = Math.sin(2 * Math.PI * i / size); }
    const edges = [25, 45, 65, 90, 125, 180, 260, 500, 1000, 2000, 3500, rate / factor / 2 + 1];
    const bands = new Int8Array(size / 2 + 1); bands.fill(-1);
    for (let k = 1; k <= size / 2; k++) { const hz = k * rate / factor / size; for (let b = 0; b < 11; b++) if (hz >= edges[b] && hz < edges[b + 1]) { bands[k] = b; break; } }
    let peakRms = 0;
    for (let frame = 0; frame < count; frame++) {
      if (frame % 32 === 0) { checkCancelled(cancelled); if (onProgress) onProgress(.08 + .27 * frame / count); await tick(); }
      const powers = new Float64Array(11), spectrum = new Float64Array(size / 2 + 1), center = Math.round(frame * hop / factor);
      for (const channel of down) {
        for (let j = 0; j < size; j++) { const pos = center + j - size / 2, value = pos >= 0 && pos < channel.length ? channel[pos] : 0; real[j] = value * window[j]; }
        fftPower(real, imag, reverse, cosine, sine);
        for (let k = 1; k <= size / 2; k++) {
          spectrum[k] += (real[k] ** 2 + imag[k] ** 2) / (size * size * channels.length);
        }
      }
      let peakPower = 0;
      for (let k = 1; k <= size / 2; k++) { if (bands[k] >= 0) powers[bands[k]] += spectrum[k]; peakPower = Math.max(peakPower, spectrum[k]); }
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
    return { features, pitch, rms, threshold, first, last, hop, count, dimensions, total, options };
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
  async function detectSimple(channels, sampleRate, onProgress, cancelled, value) {
    const options = detectionOptions(value), total = checkDetectionInput(channels, sampleRate);
    if (options.fixedStart !== undefined) integer(options.fixedStart, '固定するA', 0, total - 1);
    const model = await analyseLoopFeatures(channels, sampleRate, onProgress, cancelled, options);
    if (options.fixedStart !== undefined) {
      const chosen = await fixedStartCandidates(channels, sampleRate, model, options.fixedStart, options.fixedStart + minimumLoopLength(model, sampleRate), onProgress, cancelled);
      if (!chosen.length) throw new Error('指定した長さで、固定した A とつながる候補がありません。A を手前に戻すか、固定を外すか、長さの条件を変えてください。');
      return chosen;
    }
    const minFrames = Math.ceil(minimumLoopLength(model, sampleRate) / model.hop), starts = new Set();
    const startStep = Math.max(1, Math.ceil((model.last - model.first - minFrames) / 200));
    for (let a = model.first; a <= model.last - minFrames; a += startStep) starts.add(a);
    const onsets = [], strength = i => model.features[i * model.dimensions + 12] + model.features[i * model.dimensions + 13];
    for (let a = Math.max(1, model.first); a < model.last - minFrames; a++) if (strength(a) > .5 && strength(a) > strength(a - 1) && strength(a) >= strength(a + 1)) onsets.push(a);
    onsets.sort((a, b) => strength(b) - strength(a)); const selectedOnsets = [];
    for (const a of onsets) { if (selectedOnsets.every(x => Math.abs(x - a) > 8)) { starts.add(a); selectedOnsets.push(a); } if (selectedOnsets.length === 80) break; }
    const ordered = [...starts].sort((a, b) => a - b), seeds = [], context = coarseContext(model);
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
  return { integer, validateMetadata, validateLoop, parseCandidates, snapZero, seamStats, crossfadeTail, detectSimple, detectLonger, playbackPosition, encodeWav };
});
