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
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  async function detectSimple(channels, sampleRate, onProgress, cancelled) {
    const total = channels[0].length;
    if (total < sampleRate * 2) throw new Error('簡易検出には 2 秒以上の音声が必要です。短い音は手動で指定してください。');
    if (total > sampleRate * 600 || total * channels.length * 4 > 256 * 1024 * 1024) throw new Error('簡易検出の上限は 10 分 / PCM 256 MiB です。');
    const stride = Math.max(1, Math.floor(total / 50000));
    let energy = 0, peak = 0, first = total, last = 0, count = 0;
    for (let i = 0; i < total; i += stride) for (const channel of channels) {
      const v = Math.abs(channel[i]); peak = Math.max(peak, v); energy += v * v; count++;
      if (v > 0.002) { first = Math.min(first, i); last = i; }
    }
    if (peak < 0.002 || Math.sqrt(energy / count) < 0.0005 || last - first < sampleRate) throw new Error('無音、または短すぎる有音部です。候補を作成しませんでした。');
    const minLength = Math.max(sampleRate, Math.round((last - first) * 0.2));
    const points = 88, window = Math.max(16, Math.round(sampleRate * 0.025)), radius = Math.round(sampleRate * 0.008);
    const results = [];
    for (let a = 0; a < points; a++) {
      if (cancelled && cancelled()) throw new Error('検出を中止しました。');
      const roughStart = first + Math.round((last - first - minLength) * a / (points - 1));
      const start = snapZero(channels, roughStart, radius, 0, last - minLength);
      for (let b = 0; b < points; b++) {
        const roughEnd = start + minLength + Math.round((last - start - minLength) * b / (points - 1));
        if (roughEnd <= start || roughEnd > total) continue;
        const end = snapZero(channels, roughEnd, radius, start + minLength, total);
        let difference = 0, power = 0;
        for (const channel of channels) for (let k = -window; k < window; k += Math.max(1, Math.floor(window / 48))) {
          const si = start + k, ei = end + k;
          if (si < 0 || ei < 0 || si >= total || ei >= total) continue;
          const x = channel[si], y = channel[ei]; difference += (x - y) ** 2; power += x * x + y * y;
        }
        if (power < 0.0001) continue;
        const jump = seamStats(channels, start, end).jump;
        const error = difference / power + jump * 0.7;
        results.push({ loopStart: start, loopLength: end - start, score: 1 / (1 + error) });
      }
      if (a % 4 === 0) { if (onProgress) onProgress(a / points); await tick(); }
    }
    results.sort((a, b) => b.score - a.score);
    const chosen = [];
    for (const candidate of results) {
      if (chosen.every(x => Math.abs(x.loopStart - candidate.loopStart) > sampleRate * 0.3 || Math.abs(x.loopLength - candidate.loopLength) > sampleRate * 0.5)) chosen.push(candidate);
      if (chosen.length === 8) break;
    }
    if (!chosen.length) throw new Error('有効な候補がありません。手動で範囲を選んでください。');
    if (onProgress) onProgress(1);
    return chosen;
  }
  async function detectLonger(channels, sampleRate, start, currentEnd, onProgress, cancelled) {
    const total = channels[0].length;
    integer(start, '開始', 0, total - 1); integer(currentEnd, '終了', start + 1, total);
    const minEnd = currentEnd + Math.max(Math.round(sampleRate * 0.5), Math.round((currentEnd - start) * 0.1));
    if (minEnd > total) throw new Error('これ以上長くできる範囲がありません。B を手前に戻してからお試しください。');
    const window = Math.round(sampleRate * 0.04), radius = Math.round(sampleRate * 0.008), results = [];
    const step = Math.max(Math.round(sampleRate * 0.015), Math.ceil((total - minEnd) / 2000));
    const scoreAt = end => {
      let difference = 0, power = 0, aPower = 0, bPower = 0;
      for (const channel of channels) for (let k = -window; k < window; k += Math.max(1, Math.floor(window / 72))) {
        if (start + k < 0 || end + k >= total) continue;
        const x = channel[start + k], y = channel[end + k]; difference += (x - y) ** 2; power += x*x + y*y; aPower += x*x; bPower += y*y;
      }
      if (Math.min(aPower, bPower) < 0.0001) return null;
      const mismatch = difference / power + seamStats(channels, start, end).jump * 0.7;
      return { loopStart: start, loopLength: end - start, score: 1 / (1 + mismatch), rank: mismatch + (end - minEnd) / Math.max(1, total - minEnd) * 0.03 };
    };
    for (let rough = minEnd, i = 0; rough <= total; rough = Math.min(total, rough + step), i++) {
      if (cancelled && cancelled()) throw new Error('検出を中止しました。');
      const end = snapZero(channels, rough, radius, minEnd, total), result = scoreAt(end);
      if (result) results.push(result);
      if (i % 32 === 0) { if (onProgress) onProgress((rough - minEnd) / Math.max(1, total - minEnd)); await tick(); }
      if (rough === total) break;
    }
    results.sort((a,b) => a.rank - b.rank);
    const chosen = [];
    for (const candidate of results) {
      if (chosen.every(c => Math.abs(c.loopLength - candidate.loopLength) > sampleRate * 0.25)) chosen.push(candidate);
      if (chosen.length === 8) break;
    }
    if (!chosen.length) throw new Error('A とつながる長めの候補が見つかりませんでした。A は変えず、B を手動で調整できます。');
    if (onProgress) onProgress(1);
    return chosen.map(({rank, ...candidate}) => candidate);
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
  return { integer, validateMetadata, validateLoop, parseCandidates, snapZero, seamStats, detectSimple, detectLonger, playbackPosition, encodeWav };
});
