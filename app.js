(function () {
  'use strict';
  const C = window.LoopCore, $ = id => document.getElementById(id);
  const state = { buffer: null, channels: [], start: 0, end: 0, cue: 0, playOffset: 0, viewStart: 0, viewEnd: 0, selected: 'start', peaks: [], candidates: [], candidateSettings: '', source: null, audioContext: null, gain: null, playing: '', playToken: 0, busy: false, cancel: false, undo: [], redo: [], dragOrigin: null, seamCount: 0, seamGap: 0 };
  const canvas = $('waveform'), ctx = canvas.getContext('2d');
  state.transitionMode = 'instant'; state.fadeSeconds = .1; state.renderCache = null; state.playbackChannels = [];
  const formatTime = (sample, precision = 3) => { const seconds = state.buffer ? sample / state.buffer.sampleRate : 0; return Math.floor(seconds / 60) + ':' + (seconds % 60).toFixed(precision).padStart(precision + 3, '0'); };
  const safeName = value => value.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || 'bgm';
  function status(message, type = '') { $('status').textContent = message; $('status').className = 'status ' + type; }
  function error(err) { status(err.message || String(err), 'error'); }
  function readyControls() {
    document.querySelectorAll('[data-audio]').forEach(element => { element.disabled = !state.buffer || state.busy; });
    $('audioFile').disabled = state.busy; $('decodeRate').disabled = state.busy; $('loadSynthetic').disabled = state.busy;
    $('stop').disabled = !state.source;
    $('cueLane').setAttribute('aria-disabled', String(!state.buffer || state.busy));
    $('undo').disabled = state.busy || !state.undo.length; $('redo').disabled = state.busy || !state.redo.length;
    $('historyState').textContent = '戻せる操作 ' + state.undo.length + ' / やり直せる操作 ' + state.redo.length;
    document.querySelectorAll('.candidate-item button').forEach(b => { b.disabled = state.busy; });
    updateViewControls();
    const preference = $('lengthPreference').value;
    $('lengthRequirement').textContent = preference === 'short' ? '短い繰り返しも候補に含めます。' : (preference === 'long' ? '曲全体の半分以上' : '曲全体の4分の1以上') + (state.buffer ? '（この曲は ' + formatTime(Math.ceil(state.buffer.length / (preference === 'long' ? 2 : 4))) + ' 以上）' : '') + 'の区間を探します。';
    const transition = transitionInfo();
    $('transitionMode').value = state.transitionMode; $('fadeSeconds').value = state.fadeSeconds;
    $('fadeSeconds').disabled = !state.buffer || state.busy || state.transitionMode !== 'crossfade';
    $('fadeSeconds').max = state.buffer ? Math.min(state.start, state.end - state.start) / state.buffer.sampleRate : 0;
    $('transitionSummary').textContent = transition.error || (state.transitionMode === 'crossfade' ? 'B 直前の ' + (transition.frames / state.buffer.sampleRate).toFixed(3) + ' 秒に、A 直前の同じ長さの音を重ねます。試聴・保存音声に反映します。' : 'B に来たら、元の音のまま A へ戻ります。');
    $('transitionSummary').classList.toggle('error', !!transition.error);
    if (transition.error) for (const id of ['playCue', 'playIntro', 'playSeam', 'exportAudio', 'exportWav', 'exportJson']) $(id).disabled = true;
  }
  function meta() {
    const data = { schemaVersion: 1, trackId: $('trackId').value.trim(), sampleRate: state.buffer.sampleRate, totalSamples: state.buffer.length, channels: state.buffer.numberOfChannels, loopStart: state.start, loopLength: state.end - state.start, audioFile: safeName($('trackId').value) + '.' + $('exportFormat').value };
    return C.validateLoop(data);
  }
  function transitionInfo(strict = false) {
    const result = { frames: 0, error: '' };
    if (state.buffer && state.transitionMode === 'crossfade') {
      const rate = state.buffer.sampleRate, max = Math.min(state.start, state.end - state.start);
      result.frames = Math.round(state.fadeSeconds * rate);
      if (!Number.isFinite(state.fadeSeconds) || state.fadeSeconds < .001 || !Number.isSafeInteger(result.frames)) result.error = 'フェードは 0.001 秒以上の有限な秒数を指定してください。';
      else if (result.frames < 2 || result.frames > max) {
        const minimum = Math.max(2, Math.round(rate * .001));
        result.error = state.start < minimum ? 'フェードには A より前に 0.001 秒以上の音が必要です。A を先頭から離してください。' : state.end - state.start < minimum ? 'フェードにはループ本体が 0.001 秒以上必要です。A / B を調整してください。' : 'フェードが長すぎます。この A / B での上限は ' + (max / rate).toFixed(6) + ' 秒です。秒数を短くするか A / B を調整してください。';
      }
    }
    if (strict && result.error) throw new Error(result.error);
    return result;
  }
  function changeTransition(mode, seconds) {
    if (!state.buffer || state.busy || state.dragOrigin) return;
    if (!['instant', 'crossfade'].includes(mode) || !Number.isFinite(seconds) || seconds < .001) { error(new Error('フェード秒数は 0.001 秒以上の数値を指定してください。')); readyControls(); return; }
    if (mode === state.transitionMode && seconds === state.fadeSeconds) return;
    recordHistory(snapshot()); stop(); state.transitionMode = mode; state.fadeSeconds = seconds; state.renderCache = null; sync();
    const info = transitionInfo(); status(info.error || (mode === 'crossfade' ? 'フェードでつなぎます。継ぎ目を試聴して秒数を調整してください。' : '瞬時切替に戻しました。元の音で試聴・保存します。'), info.error ? 'error' : 'success');
  }
  async function renderedAudio() {
    const { frames } = transitionInfo(true);
    if (!frames) return { buffer: state.buffer, channels: state.channels };
    const key = state.start + ':' + state.end + ':' + frames;
    if (state.renderCache && state.renderCache.key === key) return state.renderCache;
    const wasBusy = state.busy, token = state.playToken; state.busy = true; state.cancel = false; readyControls();
    try {
      const check = () => { if (state.cancel || token !== state.playToken) throw new Error('フェードの準備を中止しました。'); };
      check(); const buffer = new AudioBuffer({ length: state.buffer.length, numberOfChannels: state.channels.length, sampleRate: state.buffer.sampleRate });
      const step = 65536, total = state.buffer.length, yieldStep = async done => { status('フェード用の音声を準備中… ' + Math.round(done / (total + frames) * 100) + '%（Esc で中止）'); await new Promise(resolve => setTimeout(resolve, 0)); check(); };
      for (let offset = 0; offset < total; offset += step) {
        check(); state.channels.forEach((channel, i) => buffer.copyToChannel(channel.subarray(offset, Math.min(total, offset + step)), i, offset));
        if (offset % (step * 16) === 0) await yieldStep(Math.min(total, offset + step));
      }
      for (let offset = 0; offset < frames; offset += step) {
        check(); const part = C.crossfadeTail(state.channels, state.start, state.end, frames, offset, Math.min(step, frames - offset));
        part.forEach((channel, i) => buffer.copyToChannel(channel, i, state.end - frames + offset));
        await yieldStep(total + Math.min(frames, offset + step));
      }
      check(); state.renderCache = { key, buffer, channels: Array.from({ length: state.channels.length }, (_, i) => buffer.getChannelData(i)) }; return state.renderCache;
    } finally { state.busy = wasBusy; readyControls(); }
  }
  function refreshPrompts() {
    let metadata, example = !state.buffer;
    $('copyStatus').textContent = '';
    try {
      metadata = example
        ? { schemaVersion: 1, trackId: 'EXAMPLE_REPLACE_ME', sampleRate: 48000, totalSamples: 960000, loopStart: 96000, loopLength: 768000, channels: 2, audioFile: 'EXAMPLE_REPLACE_ME.wav' }
        : meta();
      if (!example) transitionInfo(true);
    } catch (err) {
      $('integrationPromptContext').textContent = '曲の情報・つなぎ方を確認してください：' + err.message;
      $('integrationPrompt').value = '有効な曲 ID・ループ位置・つなぎ方を設定すると、現在の JSON を含む指示文を表示します。';
      $('copyIntegrationPrompt').disabled = true;
      return;
    }
    $('copyIntegrationPrompt').disabled = false;
    $('integrationPromptContext').textContent = example
      ? '未読込：以下は説明用のサンプルデータです（曲の付属なし）。実際の曲を読み込んで差し替えてください。'
      : '現在の設定：' + metadata.trackId + ' · ' + metadata.sampleRate.toLocaleString() + ' Hz · A ' + metadata.loopStart.toLocaleString() + ' / B ' + (metadata.loopStart + metadata.loopLength).toLocaleString() + ' · ' + (state.transitionMode === 'crossfade' ? 'フェード ' + state.fadeSeconds + ' 秒' : '瞬時切替');
    const sourceNote = example
      ? '【未読込・説明用サンプルデータ／曲の付属なし】下の JSON は仮の値です。このまま実装用データにしないでください。実際の曲を BGM Loop Studio に読み込み、位置を決めて書き出した WAV と JSON に差し替えてから進めてください。'
      : '【現在のループ情報】下の JSON は BGM Loop Studio の現在の設定です。同じ設定・保存形式で書き出した音声とループ JSON を添付します。添付がなければ必要なファイルを確認してください。';
    $('integrationPrompt').value = [
      'BGM を次の仕様でゲームに組み込んでください。対象エンジン・再生 API はプロジェクトの既存構成を確認して選び、不明な点は確認してください。',
      '', sourceNote, '', JSON.stringify(metadata, null, 2), '',
      ...(!example && state.transitionMode === 'crossfade' ? ['【フェードは保存音声に加工済み】', 'B直前にA直前の ' + state.fadeSeconds + ' 秒を重ねるフェードを、添付するOGG/Opus/WAVの音声へ書き込みます。ゲーム側でさらにフェードをかけず、JSONの[A,B)を通常の方法で繰り返してください。ループJSONにはフェード設定は保存しません。検出用の未加工PCM WAVではなく、ループ用に保存した音声を使ってください。', ''] : []),
      '【ループの契約】',
      '・単位は展開済み PCM のチャンネル共通フレーム（sample）。ステレオでも 2 倍しません。',
      '・A = loopStart、B = loopStart + loopLength。区間は [A, B) で、A を含み B を含みません。LOOPSTART=A、LOOPLENGTH=B-A です。',
      '・最初に先頭から再生し、イントロ [0, A) は一度だけ。その後は [A, B) を継ぎ目なく繰り返してください。B 以降の末尾はこのループ再生では使いません。',
      '・必ず JSON の audioFile に対応する添付音声と JSON を同じ組として使ってください。元の MP3 を再デコードして座標を流用しないでください。',
      '・schemaVersion=1、trackId、sampleRate、totalSamples、任意の channels を実音声と厳格に照合してください。範囲外・小数・レートやフレーム数の不一致・整数オーバーフローは拒否し、黙って補正しないでください。',
      '・0 <= A < B <= totalSamples、loopLength > 0 を整数で検査してください。秒への換算は検証後に sampleRate で割ります。',
      '・再生は音声エンジンのループ機能、PCM コールバック、または DSP 時刻で行ってください。Update や setInterval の監視で再生位置を巻き戻す実装は使わないでください。',
      '・無断でフェード、クロスフェード、無音追加、ループ位置変更、音量正規化を加えないでください。',
      '', '【環境別の注意】',
      '・Unity: 無圧縮 WAV での取り込みを推奨します。JSON を読み、AudioClip.frequency / samples / channels と照合。PCM フレームでイントロとループを切り出し、エンジンの loop 再生や AudioSource.PlayScheduled の DSP 予約など、フレーム監視に依存しない方式で実装してください。',
      '・Opus: 48,000 Hz の PCM 座標です。Ogg Opus の pre-skip と末尾トリムを正しく処理するデコーダを使い、LOOPSTART / LOOPLENGTH は遅延除去後の PCM に適用してください。',
      '・RPG ツクール MV/MZ: WAV の INFO/smpl だけでは対応と見なさず、LOOPSTART / LOOPLENGTH の Ogg Vorbis コメントを付けた OGG を使ってください。',
      '', '【確認】',
      '境界計算、1 フレームのループ、終端 B=totalSamples、不正データの拒否を試験してください。イントロが一度だけ鳴り、複数周で余分な無音や位置ずれが出ないことを確認し、未確認の環境は区別して報告してください。'
    ].join('\n');
  }
  function setupCompositionPrompt() {
    $('compositionPrompt').value = [
      'ゲーム用のループ BGM を制作してください。次の角括弧の欄は、依頼に合わせて書き換えます。',
      '', '用途・場面：[探索 / 戦闘 / タイトルなど]', '曲調・雰囲気：[希望する雰囲気]', '主な楽器：[希望する編成]', 'テンポ・調性：[希望値、または提案を依頼]', 'イントロの目安：[例：2 秒 / 1 小節]', 'ループ本体の目安：[例：16 秒 / 8 小節]',
      '', '【構成】',
      '・一度だけ鳴るイントロ → 何度でも繰り返せるループ本体にしてください。イントロなしの場合は最初から本体を始めてください。',
      '・ループ本体の始めと終わりを、同じテンポ・拍節・調性で自然につながるように設計してください。リズム、低音、和音の流れが反復の境界で不自然に途切れないようにします。',
      '・境界前後の波形の位相、音量、音色、残響が連続するように配慮してください。長いリバーブや持続音は、次の周へ自然に引き継がれるようにします。',
      '・曲の終わりを強調する終止、フェードアウト、不要な末尾の無音や詰め物をループ境界に入れないでください。',
      '', '【納品と仕上げ】',
      '・可能なら無圧縮 WAV で、サンプルレートを明示してください。ループ候補の小節・時刻は参考情報として添えてください。',
      '・生成 AI が正確なサンプル位置や LOOPSTART / LOOPLENGTH タグを保証できるとは扱わないでください。',
      '・最終的な開始・終了は BGM Loop Studio で展開した PCM を見て聴いて決め、開始を含み終了を含まない [A, B) のサンプル位置で確定します。ステレオでも位置の数値を 2 倍しません。',
      '・継ぎ目を数回繰り返し試聴して確認し、確定した音声と、その形式に対応するループ JSON を同じ組で書き出します。'
    ].join('\n');
  }
  async function copyPrompt(kind) {
    if (kind === 'integration') refreshPrompts();
    if (kind === 'integration' && $('copyIntegrationPrompt').disabled) {
      $('copyStatus').textContent = '現在の曲 ID とループ位置を直してからコピーしてください。'; return;
    }
    const field = $(kind === 'integration' ? 'integrationPrompt' : 'compositionPrompt');
    const content = field.value;
    const label = kind === 'integration' ? 'ゲームへの組み込み指示文' : 'ループ曲の制作指示文';
    let copied = false;
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(content); copied = true; } } catch (_) { /* Local file / permission fallback below. */ }
    if (!copied) {
      field.focus(); field.select(); field.setSelectionRange(0, field.value.length);
      try { copied = !!document.execCommand('copy'); } catch (_) { /* Keep selection for manual copy. */ }
    }
    $('copyStatus').textContent = copied ? label + 'をコピーしました。AI の入力欄に貼り付けてください。' : '指示文を選択しました。Ctrl+C（Mac は ⌘C）でコピーしてください。';
  }
  function stop() {
    state.playToken++;
    if (state.source) { try { state.source.stop(); } catch (_) { /* already stopped */ } state.source.disconnect(); }
    state.source = null; state.playbackChannels = []; state.playing = ''; $('playbackState').textContent = '停止中'; $('playheadReadout').textContent = ''; $('seamView').hidden = true; readyControls(); draw();
  }
  function sync() {
    $('loopStart').value = state.start; $('loopEnd').value = state.end;
    $('loopStart').max = Math.max(0, state.end - 1); $('loopEnd').max = state.buffer ? state.buffer.length : 0;
    $('startTime').textContent = formatTime(state.start, 6); $('endTime').textContent = formatTime(state.end, 6);
    $('loopDuration').textContent = '長さ ' + (state.end - state.start).toLocaleString() + ' sample / ' + formatTime(state.end - state.start);
    if (state.buffer) {
      const transition = transitionInfo(), metric = C.seamStats(state.channels, state.start, !transition.error && transition.frames ? state.start : state.end);
      $('seamQuality').textContent = transition.error ? 'フェード設定を確認してください' : '継ぎ目の段差 ' + (Number.isFinite(metric.db) ? metric.db.toFixed(1) + ' dBFS' : '−∞ dBFS') + (transition.frames ? '（フェード後）' : '');
    }
    refreshPrompts(); readyControls(); updateCandidateSelection(); syncCue(); draw();
  }
  function setBounds(start, end, message, suggestedFade) {
    C.validateLoop({ ...meta(), loopStart: start, loopLength: end - start });
    // No suggestion keeps the manual transition. Zero selects instant without losing the last editable duration.
    const mode = suggestedFade === undefined ? state.transitionMode : suggestedFade === 0 ? 'instant' : 'crossfade';
    const seconds = suggestedFade || state.fadeSeconds;
    if (!state.dragOrigin && (start !== state.start || end !== state.end || mode !== state.transitionMode || seconds !== state.fadeSeconds)) recordHistory(snapshot());
    stop(); state.start = start; state.end = end; state.transitionMode = mode; state.fadeSeconds = seconds;
    state.renderCache = null; sync();
    if (message) status(message, 'success');
  }
  function recordHistory(previous) { state.undo.push(previous); if (state.undo.length > 100) state.undo.shift(); state.redo = []; }
  function snapshot() { return [state.start, state.end, state.cue, state.transitionMode, state.fadeSeconds]; }
  function syncCue() {
    $('cuePosition').value = state.cue; $('cuePosition').max = state.buffer ? state.buffer.length - 1 : 0;
    $('cueTime').textContent = formatTime(state.cue, 6);
    $('cueLane').setAttribute('aria-valuemax', String(state.buffer ? state.buffer.length - 1 : 0));
    $('cueLane').setAttribute('aria-valuenow', String(state.cue));
    $('cueLane').setAttribute('aria-valuetext', formatTime(state.cue, 6) + '、' + state.cue + ' sample');
  }
  function setCue(position) {
    if (!state.buffer || state.busy) return;
    C.integer(position, '再生開始 P', 0, state.buffer.length - 1);
    if (position === state.cue) return;
    if (!state.dragOrigin) recordHistory(snapshot());
    stop(); state.cue = position; syncCue(); readyControls(); draw();
  }
  function showCue() {
    const width = state.viewEnd - state.viewStart; setView(state.cue - width / 2, state.cue + width / 2);
  }
  function historyMove(redo) {
    if (state.busy || state.dragOrigin) return;
    const from = redo ? state.redo : state.undo, to = redo ? state.undo : state.redo;
    if (!from.length) return;
    stop(); to.push(snapshot()); [state.start, state.end, state.cue, state.transitionMode, state.fadeSeconds] = from.pop(); state.renderCache = null; sync();
    status(redo ? '位置・つなぎ方の変更をやり直しました。' : '位置・つなぎ方の変更を元に戻しました。', 'success');
  }
  function updatePoint(point, position, snap = false) {
    const min = point === 'start' ? 0 : state.start + 1;
    const max = point === 'start' ? state.end - 1 : state.buffer.length;
    position = C.integer(position, '位置', min, max);
    if (snap) position = C.snapZero(state.channels, position, Math.round(state.buffer.sampleRate * 0.005), min, max);
    setBounds(point === 'start' ? position : state.start, point === 'end' ? position : state.end);
  }
  function select(point) { state.selected = point; $('selectStart').classList.toggle('selected', point === 'start'); $('selectEnd').classList.toggle('selected', point === 'end'); }
  function updateViewControls() {
    const room = state.buffer ? state.buffer.length - (state.viewEnd - state.viewStart) : 0;
    $('pan').disabled = !state.buffer || state.busy || room <= 0;
    $('panLeft').disabled = !state.buffer || state.busy || state.viewStart <= 0;
    $('panRight').disabled = !state.buffer || state.busy || state.viewStart >= room;
  }
  function setView(start, end) {
    if (!state.buffer) return;
    const width = Math.min(state.buffer.length, Math.max(8, Math.round(end - start)));
    state.viewStart = Math.round(Math.max(0, Math.min(start, state.buffer.length - width))); state.viewEnd = state.viewStart + width;
    const room = state.buffer.length - width;
    $('pan').value = room ? Math.round(state.viewStart / room * 1000) : 0;
    $('viewRange').textContent = formatTime(state.viewStart) + ' — ' + formatTime(state.viewEnd);
    $('zoomLabel').textContent = (state.buffer.length / width).toFixed(1) + '×'; updateViewControls(); draw();
  }
  let manualViewUntil = 0;
  function panView(delta) {
    if (!state.buffer || state.busy) return;
    manualViewUntil = performance.now() + 5000;
    setView(state.viewStart + delta, state.viewEnd + delta);
  }
  function zoom(factor) { const center = state.selected === 'start' ? state.start : state.end; const width = (state.viewEnd - state.viewStart) * factor; setView(center - width / 2, center + width / 2); }
  function currentPosition() {
    return C.playbackPosition((state.audioContext.currentTime - state.startedAt) * state.buffer.sampleRate, state.start, state.end, state.playing === 'seam' ? state.seamCount : 0, state.seamGap, state.playOffset, state.source.loop);
  }
  function paintPlayhead(context, x, height, width) {
    if (x < 0 || x > width) return;
    context.save(); context.strokeStyle = '#ff3c91'; context.lineWidth = 3; context.shadowColor = '#ff3c91'; context.shadowBlur = 6;
    context.beginPath(); context.moveTo(x, 0); context.lineTo(x, height - 18); context.stroke();
    context.fillStyle = '#ff3c91'; context.beginPath(); context.moveTo(x - 6, 0); context.lineTo(x + 6, 0); context.lineTo(x, 8); context.fill(); context.restore();
  }
  function drawSeam(position) {
    const c = $('seamWave'), context = c.getContext('2d'), rect = c.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
    const w = rect.width, h = rect.height; if (!w) return;
    if (c.width !== Math.round(w * ratio) || c.height !== Math.round(h * ratio)) { c.width = Math.round(w * ratio); c.height = Math.round(h * ratio); }
    context.setTransform(ratio, 0, 0, ratio, 0, 0); context.fillStyle = '#132c28'; context.fillRect(0, 0, w, h);
    const channels = state.playbackChannels.length ? state.playbackChannels : state.channels;
    for (let ch = 0; ch < channels.length; ch++) {
      const data = channels[ch], mid = (h - 20) / channels.length * (ch + 0.5), amp = (h - 20) / channels.length * 0.4;
      context.strokeStyle = '#81bea1'; context.lineWidth = 1; context.beginPath();
      for (let x = 0; x < w; x++) {
        const offset = Math.floor(x / w * state.seamCount * 2);
        const sample = offset < state.seamCount ? state.end - state.seamCount + offset : state.start + offset - state.seamCount;
        const end = Math.min(data.length, sample + Math.max(1, Math.ceil(state.seamCount * 2 / w)));
        let lo = 1, hi = -1; for (let i = sample; i < end; i++) { lo = Math.min(lo, data[i]); hi = Math.max(hi, data[i]); }
        context.moveTo(x, mid - hi * amp); context.lineTo(x, mid - lo * amp + 0.6);
      }
      context.stroke();
    }
    context.strokeStyle = position.joined ? '#ff8fbb' : '#e5b56c'; context.lineWidth = position.joined ? 3 : 1;
    context.beginPath(); context.moveTo(w/2, 0); context.lineTo(w/2, h); context.stroke();
    context.fillStyle = '#e5b56c'; context.font = 'bold 12px sans-serif'; context.fillText('B → A', w / 2 + 8, h - 5);
    if (position.sample !== null) paintPlayhead(context, position.offset / (state.seamCount * 2) * w, h, w);
    $('seamPhase').textContent = position.phase === 'gap' ? '次の試聴へ…' : position.joined ? '↻ B → A · ここでループ！' : position.phase === 'tail' ? 'B の手前を再生中' : 'A の直後を再生中';
    $('seamPhase').classList.toggle('joined', position.joined);
    c.dataset.phase = position.phase;
  }
  function draw() {
    const rect = canvas.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
    if (!rect.width) return;
    const width = rect.width, height = rect.height;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) { canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio); }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0); ctx.clearRect(0, 0, width, height); ctx.fillStyle = '#132c28'; ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#234039'; ctx.lineWidth = 1;
    for (let x = 0; x <= width; x += width / 8) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke(); }
    if (!state.buffer) return;
    const range = state.viewEnd - state.viewStart, xpos = sample => (sample - state.viewStart) / range * width;
    const ax = xpos(state.start), bx = xpos(state.end);
    const cueX = xpos(state.cue), cueVisible = cueX >= 0 && cueX <= width;
    $('cueMarker').hidden = !cueVisible;
    $('cueMarker').style.left = Math.max(14, Math.min(width - 14, cueX)) + 'px';
    ctx.fillStyle = '#26554570'; ctx.fillRect(Math.max(0, ax), 0, Math.min(width, bx) - Math.max(0, ax), height);
    const transition = transitionInfo();
    if (transition.frames && !transition.error) {
      const fx = Math.max(0, xpos(state.end - transition.frames)), right = Math.min(width, bx);
      if (right > fx) { ctx.fillStyle = '#b993d440'; ctx.fillRect(fx, 0, right - fx, height); ctx.fillStyle = '#e0bbf3'; ctx.font = '10px sans-serif'; ctx.fillText('FADE', Math.min(width - 35, fx + 4), height - 22); }
    }
    const laneHeight = (height - 35) / state.channels.length;
    for (let ch = 0; ch < state.channels.length; ch++) {
      const middle = 15 + laneHeight * (ch + 0.5), amplitude = laneHeight * 0.42;
      ctx.strokeStyle = '#315248'; ctx.beginPath(); ctx.moveTo(0, middle); ctx.lineTo(width, middle); ctx.stroke();
      ctx.strokeStyle = '#81bea1'; ctx.beginPath();
      const data = state.channels[ch], peak = state.peaks[ch];
      for (let x = 0; x < width; x++) {
        const s = Math.max(0, Math.floor(state.viewStart + x * range / width));
        const e = Math.min(data.length, Math.max(s + 1, Math.floor(state.viewStart + (x + 1) * range / width)));
        let low = 1, high = -1;
        if (e - s > 512 && peak) {
          for (let bin = Math.floor(s / peak.size); bin <= Math.min(peak.low.length - 1, Math.floor((e - 1) / peak.size)); bin++) { low = Math.min(low, peak.low[bin]); high = Math.max(high, peak.high[bin]); }
        } else for (let i = s; i < e; i++) { low = Math.min(low, data[i]); high = Math.max(high, data[i]); }
        ctx.moveTo(x + 0.5, middle - high * amplitude); ctx.lineTo(x + 0.5, middle - low * amplitude + 0.6);
      }
      ctx.stroke(); ctx.fillStyle = '#799f8e'; ctx.font = '9px sans-serif'; ctx.fillText(state.channels.length === 1 ? 'MONO' : ch ? 'R' : 'L', 9, 15 + ch * laneHeight);
    }
    for (const [x, label, color] of [[ax, 'A', '#a4e3bb'], [bx, 'B', '#e5b56c']]) {
      if (x < 0 || x > width) continue;
      const px = Math.max(1, Math.min(width - 1, x)); ctx.strokeStyle = color; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, height - 19); ctx.stroke();
      ctx.fillStyle = color; ctx.fillRect(Math.max(0, Math.min(width - 21, px - 10)), 0, 21, 20);
      ctx.fillStyle = '#173b2c'; ctx.font = 'bold 10px sans-serif'; ctx.fillText(label, Math.max(7, Math.min(width - 14, px - 3)), 14);
    }
    if (cueVisible) {
      ctx.save(); ctx.strokeStyle = '#67caff'; ctx.lineWidth = 1.8; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(Math.max(1, Math.min(width - 1, cueX)), height); ctx.lineTo(Math.max(1, Math.min(width - 1, cueX)), 23); ctx.stroke(); ctx.restore();
    }
    if (state.source) {
      const position = currentPosition(), sample = position.sample;
      if (sample !== null) paintPlayhead(ctx, xpos(sample), height, width);
      $('playheadReadout').textContent = sample === null ? '次の試聴まで 0.3 秒' : formatTime(sample) + ' · ' + Math.floor(sample).toLocaleString() + ' sample';
    }
    ctx.fillStyle = '#6d9382'; ctx.font = '9px Consolas, monospace';
    for (let i = 0; i < 5; i++) { const label = formatTime(state.viewStart + range * i / 4); const x = width * i / 4; ctx.fillText(label, Math.max(4, Math.min(width - 65, x)), height - 7); }
  }
  async function makePeaks() {
    state.peaks = []; const size = 256, total = state.buffer.length;
    for (const channel of state.channels) {
      const bins = Math.ceil(total / size), low = new Float32Array(bins), high = new Float32Array(bins);
      for (let b = 0; b < bins; b++) {
        let lo = 1, hi = -1;
        for (let i = b * size; i < Math.min(total, (b + 1) * size); i++) { lo = Math.min(lo, channel[i]); hi = Math.max(hi, channel[i]); }
        low[b] = lo; high[b] = hi;
        if (b % 8192 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
      state.peaks.push({ size, low, high });
    }
  }
  async function adopt(buffer, filename, synthetic = false) {
    if (buffer.numberOfChannels > 2) throw new Error('この版はモノラル / ステレオに対応しています。2 チャンネル以内へ変換してください。');
    if (buffer.duration > 600 || buffer.length * buffer.numberOfChannels * 4 > 256 * 1024 * 1024) throw new Error('展開後の上限（10 分 / PCM 256 MiB）を超えています。短いファイルを用意してください。');
    if (!buffer.length) throw new Error('音声のサンプルがありません。');
    stop(); state.buffer = buffer; state.channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    state.start = 0; state.end = buffer.length; state.cue = 0; state.candidates = []; state.candidateSettings = ''; state.undo = []; state.redo = []; state.dragOrigin = null;
    state.transitionMode = 'instant'; state.fadeSeconds = .1; state.renderCache = null;
    $('trackId').value = safeName(filename.replace(/\.[^.]+$/, ''));
    $('fileTitle').textContent = filename; $('fileDetail').textContent = synthetic ? '検証用の合成信号 · 曲の素材は含みません' : '展開済み PCM を編集しています · 元ファイルは変更しません';
    $('audioMeta').textContent = buffer.sampleRate.toLocaleString() + ' Hz · ' + buffer.numberOfChannels + ' ch · ' + formatTime(buffer.length);
    $('emptyWave').hidden = true; await makePeaks(); setView(0, buffer.length); sync(); renderCandidates();
    status('読み込みました。「高精度検出」でループ位置とフェード時間を自動設定できます。', 'success');
  }
  async function loadFile(file) {
    if (!file || state.busy) return;
    if (file.size > 64 * 1024 * 1024) { error(new Error('読込上限は 64 MiB です。')); return; }
    state.busy = true; readyControls(); stop(); status('音声を展開しています…');
    try {
      const Decoder = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!Decoder) throw new Error('Web Audio API に対応したブラウザで開いてください。');
      const decoder = new Decoder(2, 1, Number($('decodeRate').value));
      let buffer;
      try { buffer = await decoder.decodeAudioData(await file.arrayBuffer()); }
      catch (_) { throw new Error('この形式を展開できませんでした。対応ブラウザを使うか、同じ曲を WAV に変換して読み込んでください。'); }
      await adopt(buffer, file.name);
    } catch (err) { error(err); }
    finally { state.busy = false; readyControls(); $('audioFile').value = ''; }
  }
  async function ensureAudio() {
    if (!state.audioContext) { const Audio = window.AudioContext || window.webkitAudioContext; state.audioContext = new Audio(); state.gain = state.audioContext.createGain(); state.gain.connect(state.audioContext.destination); }
    state.gain.gain.value = Number($('volume').value); await state.audioContext.resume();
  }
  async function play(mode) {
    if (!state.buffer || state.busy) return;
    stop(); const token = state.playToken;
    try {
      meta(); transitionInfo(true); await ensureAudio(); if (state.playToken !== token) return;
      const rendered = await renderedAudio(); if (state.playToken !== token) return;
      const source = state.audioContext.createBufferSource(), rate = state.buffer.sampleRate;
      source.connect(state.gain); source.loop = true;
      state.playbackChannels = rendered.channels;
      if (mode !== 'seam') { source.loop = mode !== 'cue' || state.cue < state.end; source.buffer = rendered.buffer; source.loopStart = state.start / rate; source.loopEnd = state.end / rate; }
      else {
        const count = Math.min(Math.max(Math.round(Number($('seamSeconds').value) * rate), transitionInfo(true).frames), state.end - state.start);
        const gap = Math.round(rate * 0.3), fade = Math.min(Math.round(rate * 0.005), Math.floor(count / 8));
        const seam = state.audioContext.createBuffer(state.channels.length, count * 2 + gap, rate);
        rendered.channels.forEach((channel, i) => {
          const data = seam.getChannelData(i); data.set(channel.subarray(state.end - count, state.end)); data.set(channel.subarray(state.start, state.start + count), count);
          // Only audition edges get this extra fade; the B→A join uses the saved PCM.
          for (let j = 0; j < fade; j++) { data[j] *= j / fade; data[count * 2 - 1 - j] *= j / fade; }
        });
        source.buffer = seam; state.seamCount = count; state.seamGap = gap;
      }
      state.playOffset = mode === 'cue' ? state.cue : 0;
      state.source = source; state.playing = mode; state.seamPhase = ''; state.startedAt = state.audioContext.currentTime + 0.04;
      if (mode === 'seam') { $('seamView').hidden = false; setView(state.end - state.seamCount * 1.15, state.end + state.seamCount * 0.15); }
      source.onended = () => { if (state.source === source) stop(); };
      source.start(state.startedAt, state.playOffset / rate);
      $('playbackState').textContent = (mode === 'cue' ? (source.loop ? '▶ P から再生 → B で A に戻る' : '▶ P から末尾まで試聴（B 以降のためループなし）') : mode === 'intro' ? '▶ 最初から再生中（B で A に戻る）' : '↻ 中央の B → A を試聴中（各側 ' + (state.seamCount / rate).toFixed(3) + ' 秒・間に 0.3 秒の無音）') + (state.transitionMode === 'crossfade' ? ' · フェード' : ''); readyControls();
    } catch (err) { stop(); error(err); }
  }
  function transitionLabel(seconds) {
    return seconds === 0 ? '瞬時切替' : 'フェード ' + seconds.toFixed(3) + ' 秒';
  }
  function updateCandidateSelection() {
    document.querySelectorAll('[data-candidate-point]').forEach(button => {
      const candidate = state.candidates[Number(button.dataset.index)]; if (!candidate) return;
      const matches = button.dataset.candidatePoint === 'start' ? candidate.loopStart === state.start : candidate.loopStart + candidate.loopLength === state.end;
      button.classList.toggle('selected', matches); button.setAttribute('aria-pressed', String(matches));
      button.textContent = (matches ? '✓ ' : '') + (button.dataset.candidatePoint === 'start' ? 'A だけ' : 'B だけ');
    });
    document.querySelectorAll('.candidate-item').forEach(row => {
      const c = state.candidates[Number(row.dataset.candidateIndex)];
      const a = c.loopStart === state.start, b = c.loopStart + c.loopLength === state.end;
      row.classList.toggle('current-a', a); row.classList.toggle('current-b', b);
      const matchesFade = c.fadeSeconds === undefined || c.fadeSeconds === (state.transitionMode === 'instant' ? 0 : state.fadeSeconds);
      const both = matchesFade ? '✓ A・B とも一致' : '✓ A・B のみ一致';
      row.querySelector('.candidate-state').textContent = a && b ? both : a ? '✓ A が一致' : b ? '✓ B が一致' : '';
    });
  }
  function renderCandidates() {
    $('candidateSettings').textContent = state.candidateSettings;
    const list = $('candidateList'); list.replaceChildren(); $('candidateCount').textContent = state.candidates.length;
    if (!state.candidates.length) { const empty = document.createElement('p'); empty.className = 'quiet'; empty.textContent = '「高精度検出」で自然につながる長い区間を探しましょう。'; list.append(empty); return; }
    const counts = new Map();
    for (const c of state.candidates) for (const n of [c.loopStart, c.loopStart + c.loopLength]) counts.set(n, (counts.get(n) || 0) + 1);
    const groups = new Map([...counts.keys()].filter(n => counts.get(n) > 1).sort((a,b) => a-b).map((n,i) => [n,i]));
    const palette = [['#dceefb','#215578'],['#fce6ce','#784716'],['#ebdff8','#67428a'],['#d9f0e1','#24633d'],['#f9dfe9','#823450'],['#e9edcb','#526323']];
    state.candidates.forEach((candidate, index) => {
      const row = document.createElement('div'); row.className = 'candidate-item'; row.dataset.candidateIndex = index;
      const title = document.createElement('span'); title.className = 'candidate-title';
      title.textContent = '候補 ' + (index + 1);
      const current = document.createElement('small'); current.className = 'candidate-state'; title.append(current);
      const positions = document.createElement('div'); positions.className = 'candidate-positions';
      for (const [label, sample] of [['A', candidate.loopStart], ['B', candidate.loopStart + candidate.loopLength]]) {
        const badge = document.createElement('span'); badge.className = 'candidate-position'; badge.dataset.sample = sample;
        badge.textContent = label + ' ' + formatTime(sample); badge.title = label + ': ' + sample.toLocaleString() + ' sample';
        if (groups.has(sample)) { const group = groups.get(sample), colors = palette[group % palette.length]; badge.dataset.sharedGroup = group + 1; badge.style.backgroundColor = colors[0]; badge.style.color = colors[1]; badge.textContent += ' · 共通' + (group + 1); }
        positions.append(badge);
      }
      const note = document.createElement('small'); note.textContent = '長さ ' + formatTime(candidate.loopLength) + ' · 一致度 ' + (candidate.score === undefined ? '—' : candidate.score.toFixed(3));
      if (candidate.fadeSeconds !== undefined) {
        const fade = document.createElement('small'); fade.className = 'candidate-transition';
        fade.textContent = transitionLabel(candidate.fadeSeconds); note.append(fade);
      }
      if (candidate.bassScore !== undefined && candidate.rhythmScore !== undefined) {
        const detail = document.createElement('small'); detail.className = 'candidate-analysis';
        detail.textContent = '低音 ' + Math.round(candidate.bassScore * 100) + '% · リズム ' + Math.round(candidate.rhythmScore * 100) + '%' + (candidate.melodyScore === undefined ? '' : ' · 音高・和音 ' + Math.round(candidate.melodyScore * 100) + '%');
        detail.title = '継ぎ目前後の低音・打音・音高と和音の特徴を比較した目安です。正しくつながる確率ではありません。'; note.append(detail);
      }
      if (Number.isFinite(candidate.estimatedBpm) && Number.isFinite(candidate.beatScore)) {
        const beat = document.createElement('small'); beat.className = 'candidate-analysis candidate-beat';
        beat.textContent = '推定 ' + Math.round(candidate.estimatedBpm) + ' BPM · 前後の拍の一致度 ' + Math.round(candidate.beatScore * 100) + '%';
        beat.title = 'A と B の前後最大 8 拍ずつのうち、比較できる範囲で打音の強さの並びを比べた目安です。';
        note.append(beat);
      }
      const actions = document.createElement('div'); actions.className = 'candidate-buttons';
      for (const [point, label] of [['start', 'A だけ'], ['end', 'B だけ'], ['both', '両方']]) {
        const button = document.createElement('button'); button.textContent = label; button.type = 'button'; button.disabled = state.busy;
        button.dataset.index = index; if (point !== 'both') button.dataset.candidatePoint = point;
        const suggestedFade = point === 'both' ? candidate.fadeSeconds : undefined;
        const action = '候補 ' + (index + 1) + ' の ' + (suggestedFade === undefined ? label : 'A・B と' + transitionLabel(suggestedFade));
        button.setAttribute('aria-label', action + 'を適用');
        button.addEventListener('click', () => {
          if (state.busy) return;
          const start = point === 'end' ? state.start : candidate.loopStart;
          const end = point === 'start' ? state.end : candidate.loopStart + candidate.loopLength;
          if (start >= end) { error(new Error('A は B より手前にしてください。反対側の位置を先に変更するか「両方」を選んでください。')); return; }
          try { setBounds(start, end, action + 'を適用しました。', suggestedFade); } catch (err) { error(err); }
        }); actions.append(button);
      }
      row.append(title, positions, note, actions); list.append(row);
    });
    updateCandidateSelection();
  }
  async function importJson(file, candidates) {
    if (!file || !state.buffer || state.busy) return;
    try {
      if (file.size > 1024 * 1024) throw new Error('JSON は 1 MiB までです。');
      const parsed = JSON.parse(await file.text()), expected = meta();
      if (candidates) { state.candidates = C.parseCandidates(parsed, expected); state.candidateSettings = '外部 JSON の候補'; renderCandidates(); status(state.candidates.length + ' 件の候補を読み込みました。', 'success'); }
      else { C.validateLoop(parsed, expected); setBounds(parsed.loopStart, parsed.loopStart + parsed.loopLength, '保存したループ位置を復元しました。'); }
    } catch (err) { error(err); }
  }
  async function detect(event) {
    if (state.busy) { state.cancel = true; return; }
    if (!state.buffer || state.dragOrigin) return;
    const button = event.currentTarget, label = button.textContent;
    const longer = button.id === 'detectLonger', precise = button.id === 'detectPrecise';
    const settings = { mode: $('detectionMode').value, lengthPreference: $('lengthPreference').value, smoothSeam: $('detectSmooth').checked };
    if (!longer && $('detectFixedA').checked) settings.fixedStart = state.start;
    const modeName = { balance: 'バランス', rhythm: 'リズム・低音', melody: 'メロディ・和音' }[settings.mode];
    const settingName = modeName + ' · ' + { short: '短め', standard: '標準の長さ', long: '長め' }[settings.lengthPreference] + (longer || settings.fixedStart !== undefined ? ' · A 固定' : '') + (settings.smoothSeam ? ' · 滑らかさ優先' : '');
    state.busy = true; state.cancel = false; stop();
    button.disabled = false; button.textContent = '中止';
    $('detectProgress').hidden = false; $('detectProgress').value = 0;
    const stages = [
      modeName + ' で曲の特徴を調べています…',
      precise ? '前後の拍や音の流れを比べ、自然につながる長い区間を探しています…' : modeName + ' の流れが似た区間を探しています…',
      precise ? '波形とフェード時間を比べて継ぎ目を調整しています…' : '元のサンプルで継ぎ目を細かく調整しています…'
    ];
    try {
      meta(); let stage = -1;
      const progress = value => {
        $('detectProgress').value = value;
        const next = value < .35 ? 0 : value < .75 ? 1 : 2;
        if (next !== stage) { stage = next; status(stages[stage]); }
      };
      progress(0);
      const find = precise ? C.detectPrecise : C.detectSimple;
      const result = longer
        ? await C.detectLonger(state.channels, state.buffer.sampleRate, state.start, state.end, progress, () => state.cancel, settings)
        : await find(state.channels, state.buffer.sampleRate, progress, () => state.cancel, settings);
      if (state.cancel) throw new Error('検出を中止しました。');
      state.candidates = result; state.candidateSettings = label + ' · ' + settingName; renderCandidates();
      const best = result[0];
      if (precise) {
        const message = '候補 1 を自動設定しました（長さ ' + formatTime(best.loopLength) + ' · ' + transitionLabel(best.fadeSeconds) + '）。継ぎ目を試聴してください。';
        setBounds(best.loopStart, best.loopStart + best.loopLength, message, best.fadeSeconds);
      } else if (longer) setBounds(state.start, best.loopStart + best.loopLength, 'A はそのまま、より先の B に延ばしました。継ぎ目を試聴してください。');
      else status('簡易候補を ' + state.candidates.length + ' 件作成しました。A だけ・B だけ・両方を選べます。', 'success');
    } catch (err) { error(err); }
    finally { state.busy = false; button.textContent = label; $('detectProgress').hidden = true; readyControls(); }
  }
  function download(data, filename, type) { const blob = new Blob([data], { type }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000); }
  async function exportFile(kind) {
    if (!state.buffer || state.busy) return;
    try {
      if (kind === 'wav') { $('exportFormat').value = 'wav'; refreshPrompts(); }
      const metadata = meta(), name = safeName(metadata.trackId);
      if (kind !== 'pcm') transitionInfo(true);
      if (kind === 'json' && $('exportFormat').value === 'opus' && metadata.sampleRate !== 48000) throw new Error('Opus 用 JSON は 48,000 Hz の音声と組にします。48,000 Hz で読み直すか、OGG / WAV を選んでください。');
      if (kind === 'json') { download(JSON.stringify(metadata, null, 2) + '\n', name + '.loop.json', 'application/json'); status('ループ JSON を保存しました。選択中の形式で音声も保存してください。', 'success'); }
      else if (kind === 'ogg' || kind === 'opus') {
        state.busy = true; state.cancel = false; stop(); readyControls();
        const rendered = await renderedAudio();
        const progress = value => status((kind === 'ogg' ? 'OGG' : 'Opus') + ' に変換中… ' + Math.round(value * 100) + '%（Esc で中止）');
        const encoded = await window.LoopCodecs[kind === 'ogg' ? 'encodeVorbis' : 'encodeOpus'](rendered.channels, metadata, progress, () => state.cancel);
        if (state.cancel) throw new Error('書き出しを中止しました。');
        download(encoded, name + '.' + kind, 'audio/ogg'); status(kind.toUpperCase() + ' を保存しました。ループタグ入りです。同じ設定の JSON も保存できます。', 'success');
      }
      else {
        let channels = state.channels;
        if (kind !== 'pcm') { stop(); channels = (await renderedAudio()).channels; }
        download(C.encodeWav(channels, metadata.sampleRate, kind === 'pcm' ? null : metadata), name + (kind === 'pcm' ? '.decoded' : '') + '.wav', 'audio/wav');
        status(kind === 'pcm' ? '展開 PCM WAV を保存しました。この WAV を付属 CLI の detect に渡してください。' : 'WAV を保存しました。ゲーム用のループ JSON も保存してください。', 'success');
      }
    } catch (err) { error(err); } finally { state.busy = false; readyControls(); }
  }
  $('audioFile').addEventListener('change', event => loadFile(event.target.files[0]));
  $('transitionMode').addEventListener('change', () => changeTransition($('transitionMode').value, state.fadeSeconds));
  $('fadeSeconds').addEventListener('change', () => changeTransition(state.transitionMode, $('fadeSeconds').valueAsNumber));
  $('trackId').addEventListener('input', refreshPrompts);
  $('copyIntegrationPrompt').addEventListener('click', () => copyPrompt('integration'));
  $('copyCompositionPrompt').addEventListener('click', () => copyPrompt('composition'));
  $('decodeRate').addEventListener('change', () => status('展開レートの変更は、次に曲を読み込むときに適用します。' + (state.buffer ? ' 現在の音声は ' + state.buffer.sampleRate.toLocaleString() + ' Hz のままです。' : '')));
  const drop = $('dropZone');
  ['dragenter', 'dragover'].forEach(type => drop.addEventListener(type, event => { event.preventDefault(); drop.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(type => drop.addEventListener(type, event => { event.preventDefault(); drop.classList.remove('dragover'); }));
  drop.addEventListener('drop', event => { const files = event.dataTransfer.files; if (files.length !== 1) error(new Error('曲は 1 ファイルずつ読み込んでください。')); else loadFile(files[0]); });
  document.addEventListener('dragover', event => event.preventDefault()); document.addEventListener('drop', event => event.preventDefault());
  $('selectStart').addEventListener('click', () => select('start')); $('selectEnd').addEventListener('click', () => select('end'));
  $('loopStart').addEventListener('change', () => { try { updatePoint('start', $('loopStart').valueAsNumber); } catch (err) { sync(); error(err); } });
  $('loopEnd').addEventListener('change', () => { try { updatePoint('end', $('loopEnd').valueAsNumber); } catch (err) { sync(); error(err); } });
  document.querySelectorAll('[data-nudge]').forEach(button => button.addEventListener('click', () => { const [point, increment] = button.dataset.nudge.split(':'); try { updatePoint(point, (point === 'start' ? state.start : state.end) + Number(increment)); } catch (err) { error(err); } }));
  $('snapBoth').addEventListener('click', () => { try { const radius = Math.round(state.buffer.sampleRate * 0.005); const start = C.snapZero(state.channels, state.start, radius, 0, state.end - 1); const end = C.snapZero(state.channels, state.end, radius, start + 1, state.buffer.length); setBounds(start, end, '近くのゼロ交差へ調整しました。ステレオの継ぎ目は試聴で確認してください。'); } catch (err) { error(err); } });
  let dragging = false, panDragging = null;
  function drag(event) {
    if (!state.buffer || state.busy) return;
    const rect = canvas.getBoundingClientRect();
    if (panDragging) {
      manualViewUntil = performance.now() + 5000;
      const start = panDragging.start - (event.clientX - panDragging.x) / rect.width * panDragging.width;
      setView(start, start + panDragging.width); return;
    }
    if (!dragging) return;
    const position = Math.round(state.viewStart + Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * (state.viewEnd - state.viewStart));
    try { updatePoint(state.selected, Math.max(state.selected === 'end' ? state.start + 1 : 0, Math.min(state.selected === 'start' ? state.end - 1 : state.buffer.length, position)), $('autoSnap').checked); } catch (err) { error(err); }
  }
  canvas.addEventListener('pointerdown', event => {
    if (!state.buffer || state.busy || state.dragOrigin || ![0, 1].includes(event.button)) return;
    event.preventDefault();
    if (event.button === 1 || event.altKey) {
      panDragging = { x: event.clientX, start: state.viewStart, width: state.viewEnd - state.viewStart };
      canvas.classList.add('panning'); canvas.setPointerCapture(event.pointerId); return;
    }
    const rect = canvas.getBoundingClientRect(), x = event.clientX - rect.left, range = state.viewEnd - state.viewStart;
    const a = (state.start - state.viewStart) / range * rect.width, b = (state.end - state.viewStart) / range * rect.width;
    if (Math.min(Math.abs(x - a), Math.abs(x - b)) < 14) select(Math.abs(x - a) < Math.abs(x - b) ? 'start' : 'end');
    dragging = true; state.dragOrigin = snapshot(); canvas.setPointerCapture(event.pointerId); drag(event);
  });
  function finishDrag() { panDragging = null; canvas.classList.remove('panning'); dragging = false; if (state.dragOrigin && (state.dragOrigin[0] !== state.start || state.dragOrigin[1] !== state.end || state.dragOrigin[2] !== state.cue)) recordHistory(state.dragOrigin); state.dragOrigin = null; readyControls(); }
  canvas.addEventListener('pointermove', drag); canvas.addEventListener('pointerup', finishDrag); canvas.addEventListener('pointercancel', finishDrag); canvas.addEventListener('lostpointercapture', finishDrag);
  canvas.addEventListener('wheel', event => {
    if (!state.buffer || state.busy || !(event.deltaY || event.deltaX)) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect(), fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const width = state.viewEnd - state.viewStart, anchor = state.viewStart + fraction * width;
    if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      const delta = (event.deltaX || event.deltaY) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.width : 1);
      panView(width * delta / rect.width); return;
    }
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
    const next = Math.max(8, Math.min(state.buffer.length, width * Math.exp(Math.max(-240, Math.min(240, delta)) * 0.002)));
    setView(anchor - fraction * next, anchor + (1 - fraction) * next);
  }, { passive: false });
  const cueLane = $('cueLane'); let cueDragging = false, cueGrab = 0;
  function dragCue(event) {
    if (!cueDragging || !state.buffer || state.busy) return;
    const rect = cueLane.getBoundingClientRect();
    const sample = Math.round(state.viewStart + (event.clientX - rect.left - cueGrab) / rect.width * (state.viewEnd - state.viewStart));
    setCue(Math.max(0, Math.min(state.buffer.length - 1, sample)));
  }
  cueLane.addEventListener('pointerdown', event => {
    if (!state.buffer || state.busy || state.dragOrigin || event.button !== 0) return;
    event.preventDefault(); cueLane.focus(); cueDragging = true; state.dragOrigin = snapshot();
    const rect = cueLane.getBoundingClientRect();
    cueGrab = event.target.closest('#cueMarker') ? event.clientX - rect.left - (state.cue - state.viewStart) / (state.viewEnd - state.viewStart) * rect.width : 0;
    cueLane.setPointerCapture(event.pointerId); dragCue(event);
  });
  const finishCue = () => { if (cueDragging) { cueDragging = false; finishDrag(); } };
  cueLane.addEventListener('pointermove', dragCue); cueLane.addEventListener('pointerup', finishCue); cueLane.addEventListener('pointercancel', finishCue); cueLane.addEventListener('lostpointercapture', finishCue);
  cueLane.addEventListener('keydown', event => {
    if (!state.buffer || state.busy) return;
    let next = state.cue; const step = event.shiftKey ? 10 : 1;
    if (event.key === 'ArrowLeft') next -= step; else if (event.key === 'ArrowRight') next += step;
    else if (event.key === 'Home') next = 0; else if (event.key === 'End') next = state.buffer.length - 1; else return;
    event.preventDefault(); setCue(Math.max(0, Math.min(state.buffer.length - 1, next))); showCue();
  });
  $('cuePosition').addEventListener('change', () => { try { setCue($('cuePosition').valueAsNumber); showCue(); } catch (err) { syncCue(); error(err); } });
  $('cueToZero').addEventListener('click', () => { setCue(0); showCue(); });
  $('cueToA').addEventListener('click', () => { setCue(state.start); showCue(); });
  $('showCue').addEventListener('click', showCue);
  $('zoomIn').addEventListener('click', () => zoom(0.5)); $('zoomOut').addEventListener('click', () => zoom(2)); $('zoomFit').addEventListener('click', () => setView(0, state.buffer.length));
  $('zoomLoop').addEventListener('click', () => { const margin = (state.end - state.start) * 0.08; setView(state.start - margin, state.end + margin); });
  $('pan').addEventListener('input', () => { if (!state.buffer || state.busy) return; const width = state.viewEnd - state.viewStart, start = (state.buffer.length - width) * Number($('pan').value) / 1000; panView(start - state.viewStart); });
  $('panLeft').addEventListener('click', () => panView(-(state.viewEnd - state.viewStart) * .25));
  $('panRight').addEventListener('click', () => panView((state.viewEnd - state.viewStart) * .25));
  $('lengthPreference').addEventListener('change', readyControls);
  $('playCue').addEventListener('click', () => play('cue'));
  $('playIntro').addEventListener('click', () => play('intro')); $('playSeam').addEventListener('click', () => play('seam')); $('stop').addEventListener('click', stop);
  $('volume').addEventListener('input', () => { if (state.gain) state.gain.gain.setTargetAtTime(Number($('volume').value), state.audioContext.currentTime, 0.01); });
  $('seamSeconds').addEventListener('change', () => { if (state.playing === 'seam') play('seam'); });
  $('candidateFile').addEventListener('change', async event => { await importJson(event.target.files[0], true); event.target.value = ''; }); $('loopFile').addEventListener('change', async event => { await importJson(event.target.files[0], false); event.target.value = ''; });
  for (const id of ['detectPrecise', 'detect', 'detectLonger']) $(id).addEventListener('click', detect);
  $('exportAudio').addEventListener('click', () => exportFile($('exportFormat').value)); $('exportFormat').addEventListener('change', refreshPrompts);
  $('undo').addEventListener('click', () => historyMove(false)); $('redo').addEventListener('click', () => historyMove(true)); $('exportWav').addEventListener('click', () => exportFile('wav')); $('exportPcm').addEventListener('click', () => exportFile('pcm')); $('exportJson').addEventListener('click', () => exportFile('json'));
  $('loadSynthetic').addEventListener('click', async () => { state.busy = true; readyControls(); try { const rate = Number($('decodeRate').value), buffer = new AudioBuffer({ length: rate * 8, numberOfChannels: 2, sampleRate: rate }); for (let ch = 0; ch < 2; ch++) { const data = buffer.getChannelData(ch); for (let i = 0; i < data.length; i++) data[i] = 0.28 * Math.sin(2 * Math.PI * (ch ? 330 : 220) * i / rate) * (0.7 + 0.3 * Math.sin(2 * Math.PI * 2 * i / rate)); } await adopt(buffer, 'synthetic-check.wav', true); setBounds(rate * 2, rate * 6, '合成信号です。2 秒 → 6 秒のループを設定しました。'); } catch (err) { error(err); } finally { state.busy = false; readyControls(); } });
  window.addEventListener('resize', draw); window.addEventListener('pagehide', stop);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { stop(); state.cancel = true; }
    const tag = event.target.tagName; if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || event.target.isContentEditable) return;
    if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) { event.preventDefault(); historyMove(event.key.toLowerCase() === 'y' || event.shiftKey); }
  });
  function animate() { if (state.source) { const p = currentPosition(); if (state.playing === 'seam') { if (p.phase !== state.seamPhase && p.phase !== 'gap') { state.seamPhase = p.phase; if (performance.now() >= manualViewUntil) { if (p.phase === 'tail') setView(state.end - state.seamCount * 1.15, state.end + state.seamCount * 0.15); else setView(state.start - state.seamCount * 0.15, state.start + state.seamCount * 1.15); } } drawSeam(p); } else if (performance.now() >= manualViewUntil && (p.sample < state.viewStart || p.sample > state.viewEnd)) { const width = state.viewEnd - state.viewStart; setView(p.sample - width * 0.15, p.sample + width * 0.85); } draw(); } requestAnimationFrame(animate); }
  const help = {
    waveform: ['波形の拡大と左右移動', 'ホイールでマウス位置を中心に拡大・縮小します。拡大した波形は、左右ボタン、下の「表示位置」スライダー、Shift＋ホイール、トラックパッドの横スクロールで移動できます。Alt＋ドラッグ、マウスの中ボタンでのドラッグも使えます。A / B / P と変更履歴は動きません。\n\n左右ボタンは表示幅の4分の1ずつ移動します。全体表示では左右に動かせないためボタンとスライダーは無効です。再生中に左右へ移動すると、再生位置への自動追従を5秒間止めます。'],
    transition: ['つなぎ方・フェードの注意点', '「瞬時に切り替え」は元の音で B → A を繰り返します。「フェードでつなぐ」は B 直前の指定秒数に A 直前の同じ長さの音を重ね、B 側を小さくしながら A 側を大きくします。最後は A 直前の音になり、その次に A を再生します。線形フェードで、2つの音のゲインの合計は常に1です。\n\n注意点\n・A より前に重ねる音が必要です。A=0 では使えません。フェードは A より前の長さ、またはループ本体の長さの短い方が上限。最低 0.001 秒です。範囲が足りない場合は再生・保存を止め、A/Bや秒数の見直しを案内します。手動で位置を変えても、フェード時間やつなぎ方はそのままです。「高精度検出」では、候補に合わせてフェード時間や瞬時切替を自動設定します。\n・ドラムがずれると二重打音に聞こえます。ベースや持続音の位相が合わないと音が薄くなることもあります。フェードでテンポ・拍・和音の不一致が直るわけではありません。短い秒数から、継ぎ目を数回試聴して調整してください。\n・A 直前が一度だけのイントロでも、その部分が毎周 B の手前に混ざります。元の波形には淡い紫色で加工する区間を表示。継ぎ目の拡大波形と試聴は加工後の音です。フェードが前後の試聴秒数より長い場合、試聴区間をフェード全体が入る長さに広げます。\n\n保存と再編集\n・選択したつなぎ方を P から再生／最初から再生／継ぎ目試聴と、OGG・Opus・WAV の保存に同じように反映します。フェードは保存音声へ書き込むので、ゲーム側で追加のフェードは不要です。A/B、総サンプル数、JSONの形式は変わりません。\n・元の音は保持しています。瞬時切替へ戻せば、元の音で再生・保存できます。つなぎ方と秒数もアンドゥできます。\n・検出用の展開 PCM WAV だけは未加工で保存します。候補検出にはこちらを使用してください。\n・ループ JSON にはフェード設定は保存しません。加工済み音声を読み直すと瞬時切替になります。そのままループさせれば保存時のフェードが鳴ります。再びフェードを選ぶと加工が二重になります。元の曲から再編集する場合は秒数も設定し直してください。'],
    cue: ['再生開始位置 P', '青い P は試聴を始める位置です。A/B とは別に、波形の下の帯をクリック・ドラッグして指定します。数値欄、先頭へ/Aへ、帯にフォーカスして左右キー（Shiftで10サンプル）、Home/Endでも移動できます。Pを表示で現在の倍率のままその位置へ移動します。\n\n「P から再生」は P から始まり、B に来たら A に戻ります。P が B 以降なら末尾まで一度だけ試聴します。「最初から再生」は常に曲の先頭からです。赤紫の線は現在の再生位置、青い点線と下のPは設定した再生開始位置を示します。\n\nP は試聴専用で、ループタグやJSON、書き出す音には影響しません。P の変更もアンドゥできます。別の曲を読むと先頭に戻ります。'],
    candidateJson: ['候補 JSON とは？', '「高精度検出」「簡易検出」は、この画面だけで候補を探せます。\n\n候補 JSON は、外部の PyMusicLooper で解析した開始・終了の候補を取り込むための機能です。\n1.「検出用の展開 PCM WAV」を保存します。\n2. ページ下部の CLI をダウンロードし、README の detect コマンドで解析します。\n3. 作成された candidates.json をここで開きます。\n\n曲 ID・サンプルレート・総サンプル数が現在の曲と一致する必要があります。「ループ JSON」は確定済みの位置を保存する別のファイルで、「保存したループ JSON を復元」から開きます。'],
    detection: ['候補を選ぶ・検出設定', '高精度検出\n曲の流れとフェードで重なる音を比べ、自然につながる候補のうち、できるだけ長い区間を優先します。候補 1 の A・B とつなぎ方、フェード時間（0.001〜0.800 秒）をまとめて設定します。曲全体で同じ波形の繰り返しを確認できた場合や、固定した A の前に 0.001 秒分の音がない場合は瞬時切替になります。P は動きません。アンドゥでまとめて戻せます。\n\n前後の拍の一致度\n拍を安定して推定できる曲では、A と B の前後を最大 8 拍ずつ比べます。打音の並び、低音の入り方や抜け方、音色の変化、拍のずれを評価します。候補には推定 BPM（1 分間の拍数）と、前後の拍の流れがどれくらい似ているかを表示します。拍が不明瞭な曲ではこの表示を省き、波形や音高・和音の流れを中心に探します。\n\n簡易検出\n候補の一覧だけを更新します。A・B やつなぎ方は変わりません。\n\n評価モード\n・バランス：低音・リズム・音高と和音を総合比較。迷ったらこれ。\n・リズム・低音重視：ドラムの打音タイミングとベースの動きを優先。\n・メロディ・和音重視：鳴っている音の高さや和音の流れを優先。主旋律だけを分離する機能ではありません。\n\n長さの条件\n標準は曲全体の4分の1以上、長めは半分以上の区間だけを候補にします。曲全体は読込後の総サンプル数を基準にし、無音部分も含みます。短めは短い繰り返しも含めて探します。長い候補がない場合に短い区間で代用することはありません。Aの固定で残りが足りない場合は、Aを手前へ戻すか固定を外すか、長さの条件を変えてください。拍や小節の数を指定する機能ではありません。\n\n詳細設定\n「現在の A を固定」は、A を 1 サンプルも動かさず B の候補を探します。\n「継ぎ目の滑らかさ優先」は、波形や音量の違いを重く評価します。持続音や環境音で試してください。\n設定を変えたら、もう一度検出してください。候補には検出に使った設定を表示します。設定変更だけでは A/B/P は変わりません。\n\n継ぎ目前後の特徴を比べ、元サンプルで細かく調整します。一致度や % は正しくつながる確率ではないため、継ぎ目を試聴してください。\n\n「両方」は A・B と、候補に表示されたつなぎ方とフェード時間を適用します。「A だけ」「B だけ」は反対側の位置とフェード設定を変えません。✓ は現在の位置、同じ共通番号・色は同じサンプル位置です。A は緑、B はオレンジ、両方一致の枠は紫。\n\n「もっと長め」は、選択中の設定で常に A を固定し、今の B より先を探して一番の B を適用します。ほかの候補の B も選べます。アンドゥで元へ戻せます。'],
    history: ['アンドゥ / リドゥ', 'A/B/P の変更と、つなぎ方・フェード秒数の変更を最大 100 回戻せます。高精度検出の自動設定、候補適用、もっと長め、数値入力、±、ゼロ交差、JSON の位置復元、ドラッグが対象です。ドラッグは一回の操作として戻ります。新しく位置やつなぎ方を変更するとリドゥは消えます。別の曲を読み込むと履歴をリセットします。\n\nCtrl+Z で戻す、Ctrl+Y または Ctrl+Shift+Z でやり直す（Mac は ⌘）。入力欄の編集中はブラウザの文字編集を優先します。曲 ID、表示倍率、音量、保存済みファイルは履歴の対象外です。'],
    snap: ['ゼロ交差への吸着', '波形がゼロを横切る近くの位置に A/B を寄せ、突然の段差によるクリック音を減らします。ドラッグの吸着はチェックで切り替えられます。± と数値入力は 1 サンプル単位で指定できます。ステレオや残響のある曲ではゼロ交差だけで自然につながるとは限らないので、必ず試聴してください。'],
    seam: ['継ぎ目を試聴', 'B の直前 → A の直後をつなげて繰り返します。選択したつなぎ方（瞬時切替/フェード）を試聴します。「前後」で各側の秒数を選びます。フェードがそれより長いときはフェード全体が入るように広げます。拡大波形の中央が B → A の継ぎ目で、赤紫の線が現在位置です。各回の間に 0.3 秒の無音を置きます。この無音と試聴区間の外端の短いフェードは書き出しには入りません。'],
    sampleRate: ['展開レート', '読み込み時に音声をこのサンプルレートへ変換します。位置の数値は展開後の音声に対する値です。変更後は曲を読み直す必要があります。Opus で保存する場合は 48,000 Hz を選んでから読み込んでください。'],
    trackId: ['曲 ID', 'ゲームとループ JSON で曲を識別する名前です。保存する音声と JSON の名前にも使います。例：bgm_forest。候補 JSON を読み込む時も同じ ID が必要です。'],
    formats: ['OGG / Opus / WAV', 'OGG（Vorbis）：ゲーム BGM 向けの保存形式。ループタグ入りで、このブラウザ内で変換します。\nOpus：Ogg コンテナの .opus ファイル。48,000 Hz と対応ブラウザが必要です。ツクール MV/MZ の標準 BGM としては OGG を選んでください。\nWAV：16-bit PCM。無圧縮でサイズが大きく、Unity への取り込みや再編集に向きます。\n\n選択した形式の音声とループ JSON を一緒に保存してください。OGG / Opus は非可逆圧縮です。一般のプレイヤーはループタグを無視することがあります。生成 AI 向け指示文にも現在の形式を反映します。']
  };
  document.querySelectorAll('[data-help]').forEach(button => button.addEventListener('click', event => {
    event.preventDefault(); const [title, body] = help[button.dataset.help]; $('helpTitle').textContent = title; $('helpText').textContent = body; $('helpDialog').showModal();
  }));
  setupCompositionPrompt(); refreshPrompts(); readyControls(); draw(); requestAnimationFrame(animate);
})();
