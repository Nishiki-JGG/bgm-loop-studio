/* ©Nishiki, MIT-0. Ogg framing: RFC 3533; Opus pre-skip/end trimming: RFC 7845. */
(function (root) {
  'use strict';
  const text = s => new TextEncoder().encode(s), tick = () => new Promise(r => setTimeout(r, 0));
  function concat(parts) { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let offset = 0; for (const p of parts) { out.set(p, offset); offset += p.length; } return out; }
  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => { let r = n << 24; for (let i = 0; i < 8; i++) r = (r << 1) ^ (r & 0x80000000 ? 0x04c11db7 : 0); return r >>> 0; });
  function crc(bytes) { let r = 0; for (const b of bytes) r = (r << 8) ^ crcTable[(r >>> 24) ^ b]; return r >>> 0; }
  function checksum(page) { const v = new DataView(page.buffer, page.byteOffset, page.byteLength); v.setUint32(22, 0, true); v.setUint32(22, crc(page), true); return page; }
  function page(packet, serial, sequence, flags, granule) {
    const laces = Math.floor(packet.length / 255) + 1;
    if (laces > 255) throw new Error('Ogg packet が大きすぎます。');
    const out = new Uint8Array(27 + laces + packet.length), v = new DataView(out.buffer);
    out.set(text('OggS')); out[5] = flags; v.setBigUint64(6, BigInt(granule), true); v.setUint32(14, serial, true); v.setUint32(18, sequence, true); out[26] = laces;
    out.fill(255, 27, 27 + laces - 1); out[27 + laces - 1] = packet.length % 255; out.set(packet, 27 + laces); return checksum(out);
  }
  function pages(bytes) {
    const result = []; let offset = 0;
    while (offset < bytes.length) {
      if (offset + 27 > bytes.length || String.fromCharCode(...bytes.subarray(offset, offset + 4)) !== 'OggS') throw new Error('Ogg header が不正です。');
      const n = bytes[offset + 26]; let size = 27 + n;
      for (let i = 0; i < n; i++) size += bytes[offset + 27 + i];
      if (offset + size > bytes.length) throw new Error('Ogg page が途中で切れています。');
      result.push(bytes.slice(offset, offset + size)); offset += size;
    }
    return result;
  }
  function comments(metadata, opus) {
    const fields = ['LOOPSTART=' + metadata.loopStart, 'LOOPLENGTH=' + metadata.loopLength, 'ENCODER=BGM Loop Studio'];
    const vendor = text('BGM Loop Studio'), parts = [text(opus ? 'OpusTags' : '\x03vorbis')];
    const uint = n => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, n, true); return a; };
    parts.push(uint(vendor.length), vendor, uint(fields.length));
    for (const f of fields) { const a = text(f); parts.push(uint(a.length), a); }
    if (!opus) parts.push(Uint8Array.of(1));
    return concat(parts);
  }
  function tagVorbis(bytes, metadata) {
    const original = pages(bytes), headers = [], partial = [];
    let audioPage = 0;
    for (; audioPage < original.length && headers.length < 3; audioPage++) {
      const p = original[audioPage]; let pos = 27 + p[26];
      for (let i = 0; i < p[26]; i++) {
        const n = p[27 + i]; partial.push(p.slice(pos, pos + n)); pos += n;
        if (n < 255) { headers.push(concat(partial)); partial.length = 0; }
      }
    }
    if (headers.length !== 3 || partial.length || headers[0][0] !== 1 || headers[1][0] !== 3 || headers[2][0] !== 5) throw new Error('未対応の Vorbis header 配置です。');
    const view = new DataView(headers[0].buffer);
    if (view.getUint32(12, true) !== metadata.sampleRate || headers[0][11] !== metadata.channels) throw new Error('Vorbis のレートが一致しません。');
    const serial = new DataView(original[0].buffer).getUint32(14, true);
    const output = [page(headers[0], serial, 0, 2, 0), page(comments(metadata, false), serial, 1, 0, 0), page(headers[2], serial, 2, 0, 0)];
    // Vorbis's first audio packet only primes overlap and yields zero PCM frames.
    // Give it a granule=0 page so short streams whose first data page is also EOS
    // have an unambiguous starting timestamp (FFmpeg/Chromium otherwise skip 128).
    const first = original[audioPage]; let segments = 0, bytesInPacket = 0;
    do { if (segments >= first[26]) throw new Error('未対応の Vorbis priming packet です。'); bytesInPacket += first[27 + segments]; } while (first[27 + segments++] === 255);
    if (segments < first[26]) {
      const body = 27 + first[26]; output.push(page(first.slice(body, body + bytesInPacket), serial, output.length, 0, 0));
      const rest = new Uint8Array(first.length - segments - bytesInPacket);
      rest.set(first.subarray(0, 27)); rest[26] -= segments;
      rest.set(first.subarray(27 + segments, body), 27); rest.set(first.subarray(body + bytesInPacket), 27 + rest[26]);
      original[audioPage] = rest;
    }
    for (let i = audioPage; i < original.length; i++) {
      const p = original[i]; new DataView(p.buffer).setUint32(18, output.length, true); output.push(checksum(p));
    }
    const last = output[output.length - 1];
    if (!(last[5] & 4) || Number(new DataView(last.buffer).getBigUint64(6, true)) !== metadata.totalSamples) throw new Error('Vorbis 出力のサンプル数が一致しません。');
    return concat(output);
  }
  let vorbis;
  async function encodeVorbis(channels, metadata, progress, cancelled) {
    vorbis = vorbis || await root.WasmMediaEncoder.createEncoder('audio/ogg', root.BgmVorbisBinary);
    vorbis.configure({ sampleRate: metadata.sampleRate, channels: channels.length, vbrQuality: 6 });
    const parts = [];
    for (let offset = 0; offset < metadata.totalSamples; offset += 16384) {
      if (cancelled()) throw new Error('書き出しを中止しました。');
      const pcm = channels.map(c => c.slice(offset, offset + 16384).map(x => Math.max(-1, Math.min(1, Number.isFinite(x) ? x : 0))));
      parts.push(vorbis.encode(pcm).slice());
      progress(offset / metadata.totalSamples); await tick();
    }
    parts.push(vorbis.finalize().slice());
    return tagVorbis(concat(parts), metadata);
  }
  async function encodeOpus(channels, metadata, progress, cancelled) {
    if (metadata.sampleRate !== 48000) throw new Error('Opus は 48,000 Hz で保存します。展開レートを 48,000 Hz にして曲を読み直してください。');
    if (!root.AudioEncoder || !root.AudioData) throw new Error('このブラウザは Opus 書き出しに未対応です。Edge / Chrome の最新版をお使いください。');
    const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: channels.length, bitrate: channels.length === 2 ? 160000 : 96000, opus: { format: 'opus', frameDuration: 20000, signal: 'music' } };
    if (!(await AudioEncoder.isConfigSupported(config)).supported) throw new Error('このブラウザは Opus 書き出しに未対応です。');
    let header, failure; const packets = [];
    const encoder = new AudioEncoder({ output(chunk, info) {
      if (info.decoderConfig && info.decoderConfig.description) header = new Uint8Array(info.decoderConfig.description).slice();
      const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); packets.push({ data, duration: chunk.duration, timestamp: chunk.timestamp });
    }, error(e) { failure = e; } });
    try {
      encoder.configure(config);
      for (let offset = 0; offset < metadata.totalSamples; offset += 960) {
        if (cancelled()) throw new Error('書き出しを中止しました。');
        if (failure) throw failure;
        const length = Math.min(960, metadata.totalSamples - offset), pcm = new Float32Array(length * channels.length);
        channels.forEach((c, ch) => { for (let j = 0; j < length; j++) pcm[ch * length + j] = Math.max(-1, Math.min(1, Number.isFinite(c[offset + j]) ? c[offset + j] : 0)); });
        const frame = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: length, numberOfChannels: channels.length, timestamp: Math.round(offset * 1e6 / 48000), data: pcm });
        try { encoder.encode(frame); } finally { frame.close(); }
        if (encoder.encodeQueueSize >= 24) { while (encoder.encodeQueueSize > 8 && !failure) { if (cancelled()) throw new Error('書き出しを中止しました。'); await tick(); } }
        if (offset % (960 * 24) === 0) { progress(offset / metadata.totalSamples); await tick(); }
      }
      await encoder.flush(); if (failure) throw failure;
    } finally { if (encoder.state !== 'closed') encoder.close(); }
    if (!header || header.length < 19 || String.fromCharCode(...header.subarray(0, 8)) !== 'OpusHead' || header[9] !== channels.length || header[18] !== 0) throw new Error('ブラウザから Opus の遅延情報を取得できませんでした。');
    const preSkip = new DataView(header.buffer).getUint16(10, true), serial = 0x42474d32;
    const output = [page(header, serial, 0, 2, 0), page(comments(metadata, true), serial, 1, 0, 0)];
    let granule = 0;
    packets.forEach((p, i) => {
      // Packet duration is determined by TOC, not the final chunk's trimmed duration.
      const toc = p.data[0], count = (toc & 3) === 0 ? 1 : (toc & 3) === 3 ? p.data[1] & 63 : 2;
      const duration = toc & 128 ? (48000 << ((toc >> 3) & 3)) / 400 : (toc & 96) === 96 ? (toc & 8 ? 960 : 480) : ((toc >> 3) & 3) === 3 ? 2880 : (48000 << ((toc >> 3) & 3)) / 100;
      const previous = granule; granule += duration * count;
      const final = i === packets.length - 1, end = preSkip + metadata.totalSamples;
      if (final && (end > granule || end <= previous)) throw new Error('Opus 出力の末尾サンプル数が一致しません。');
      output.push(page(p.data, serial, i + 2, final ? 4 : 0, final ? end : granule));
    });
    if (!packets.length) throw new Error('Opus の音声がありません。');
    return concat(output);
  }
  root.LoopCodecs = { encodeVorbis, encodeOpus };
})(globalThis);
