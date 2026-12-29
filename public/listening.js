'use strict';

/**
 * 实时听辨引擎：参考 InterviewPracticeDesktop 的语音分段与自动提问逻辑。
 * - 音频源：麦克风 / 会议标签页音频 / 音频文件 / Windows 回环代理推送
 * - 转写：浏览器 Web Speech API（免费实时中文）或 OpenAI 兼容 /audio/transcriptions
 * - 端点检测：16kHz mono PCM16、20ms 帧、RMS 0.0035、500ms 静音断句、700ms 稳定提交
 */
(function (global) {
  const SAMPLE_RATE = 16000;
  const FRAME_BYTES = 640; // 20 ms
  const RMS_THRESHOLD = 0.0035;
  const SILENCE_FRAMES = 25; // 500 ms
  const MIN_SPEECH_FRAMES = 12; // 240 ms，过滤点击与瞬态噪声
  const SETTLE_MS = 700;
  const DEDUP_WINDOW_MS = 2 * 60 * 1000;

  const FILLER_RE = /^(?:(?:好的?|谢谢|嗯+|啊+|哦+|ok|thanks|yes|no|可以|明白了|知道了|了解|收到)|[。！!~～,.，\s])+$/i;

  function normalize(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5+#]/g, '');
  }

  function pcmToWavBlob(pcmInt16) {
    const buf = new ArrayBuffer(44 + pcmInt16.byteLength);
    const view = new DataView(buf);
    const writeStr = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + pcmInt16.byteLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, pcmInt16.byteLength, true);
    new Uint8Array(buf, 44).set(new Uint8Array(pcmInt16.buffer, pcmInt16.byteOffset, pcmInt16.byteLength));
    return new Blob([buf], { type: 'audio/wav' });
  }

  function floatToPcm16(input) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  // AudioContext 不一定接受 16 kHz 请求，Windows/Chrome 通常仍会返回 48 kHz。
  // 如果直接把 48 kHz 样本写成 16 kHz WAV，语音会变成慢速低音，Whisper 几乎无法识别。
  function resampleTo16k(input, inputRate) {
    if (!inputRate || inputRate === SAMPLE_RATE) return input;
    const ratio = inputRate / SAMPLE_RATE;
    const outputLength = Math.max(1, Math.round(input.length / ratio));
    const output = new Float32Array(outputLength);
    for (let i = 0; i < outputLength; i++) {
      const position = i * ratio;
      const left = Math.floor(position);
      const right = Math.min(left + 1, input.length - 1);
      const fraction = position - left;
      output[i] = input[left] * (1 - fraction) + input[right] * fraction;
    }
    return output;
  }

  function frameRms(bytes) {
    let sum = 0;
    const count = bytes.length / 2;
    for (let i = 0; i < bytes.length; i += 2) {
      const v = (bytes[i] | (bytes[i + 1] << 8)) / 32768;
      sum += v * v;
    }
    return Math.sqrt(sum / count);
  }

  class PcmSegmenter {
    constructor(onSegment) {
      this.onSegment = onSegment;
      this.lead = [];
      this.active = [];
      this.remainder = [];
      this.speechFrames = 0;
      this.silenceFrames = 0;
      this.inSpeech = false;
      this.lastAudio = Date.now();
      this.timer = setInterval(() => this.tick(), 100);
    }

    add(pcmBytes) {
      this.lastAudio = Date.now();
      for (let i = 0; i < pcmBytes.length; i++) this.remainder.push(pcmBytes[i]);
      let consumed = 0;
      while (this.remainder.length - consumed >= FRAME_BYTES) {
        this.processFrame(this.remainder.slice(consumed, consumed + FRAME_BYTES));
        consumed += FRAME_BYTES;
      }
      if (consumed) this.remainder.splice(0, consumed);
    }

    processFrame(frame) {
      const voiced = frameRms(frame) >= RMS_THRESHOLD;
      if (!this.inSpeech) {
        this.lead.push(frame);
        if (this.lead.length > 15) this.lead.shift();
        if (!voiced) return;
        this.inSpeech = true;
        this.active = this.lead.slice();
        this.lead = [];
        this.speechFrames = 1;
        this.silenceFrames = 0;
        return;
      }
      this.active.push(frame);
      if (voiced) { this.speechFrames++; this.silenceFrames = 0; }
      else this.silenceFrames++;
      if (this.silenceFrames >= SILENCE_FRAMES) this.emit();
      else if (this.active.length * FRAME_BYTES >= SAMPLE_RATE * 2 * 16) this.emit(true);
    }

    tick() {
      if (Date.now() - this.lastAudio >= 550 && this.inSpeech) this.emit();
    }

    emit(retainOverlap = false) {
      const frames = this.active.slice();
      const enoughSpeech = this.speechFrames >= MIN_SPEECH_FRAMES;
      this.active = [];
      this.lead = [];
      this.inSpeech = false;
      this.speechFrames = 0;
      this.silenceFrames = 0;
      if (!enoughSpeech) return;
      if (retainOverlap) this.lead = frames.slice(-15);
      const total = frames.reduce((n, f) => n + f.length, 0);
      const pcm = new Uint8Array(total);
      let offset = 0;
      for (const f of frames) { pcm.set(f, offset); offset += f.length; }
      this.onSegment(pcm);
    }

    reset() {
      this.lead = [];
      this.active = [];
      this.remainder = [];
      this.speechFrames = 0;
      this.silenceFrames = 0;
      this.inSpeech = false;
      this.lastAudio = Date.now();
    }

    dispose() { clearInterval(this.timer); }
  }

  class ListeningEngine {
    constructor(callbacks = {}) {
      this.onStatus = callbacks.onStatus || (() => {});
      this.onLevel = callbacks.onLevel || (() => {});
      this.onTranscript = callbacks.onTranscript || (() => {});
      // 说话过程中的草稿文字（不触发作答，只用于即时显示识别结果）
      this.onPartial = callbacks.onPartial || (() => {});
      this.onError = callbacks.onError || (() => {});
      this.room = callbacks.room || '';
      this.accessToken = callbacks.accessToken || '';
      this.running = false;
      this.active = false; // 是否处于「已开始监听」状态（回环代理同样受控）
      this.paused = false; // 暂停听辨：采集链路保持，但不产生转写与作答
      this.source = 'mic';
      this.engine = 'browser';
      this.recent = new Map();
      this.stream = null;
      this.audioCtx = null;
      this.meterCtx = null;
      this.meterSource = null;
      this.processor = null;
      this.segmenter = null;
      this.recognition = null;
      this.speechBuffer = '';
      this.interimBuffer = '';
      this.settleTimer = null;
      this.restartTimer = null;
      this.shouldRestartRecognition = false;
      this.loopbackEs = null;
      this.inFlight = 0;
    }

    setSource(source) { this.source = source; }
    setEngine(engine) { this.engine = engine; }

    /** 回环代理模式下，用 active 控制「开始/停止监听」。 */
    setActive(value) {
      this.active = Boolean(value);
      if (!this.active) this.clearPending();
    }

    /** 暂停/继续：不销毁采集连接，瞬时生效，避免浏览器识别重连带来的延迟。 */
    setPaused(value) {
      this.paused = Boolean(value);
      if (this.paused) this.clearPending();
    }

    clearPending() {
      clearTimeout(this.settleTimer);
      this.speechBuffer = '';
      this.interimBuffer = '';
      if (this.segmenter) this.segmenter.reset();
    }

    isSpeechSupported() {
      return Boolean(global.SpeechRecognition || global.webkitSpeechRecognition);
    }

    async start() {
      if (this.running) return;
      if (this.engine === 'browser' && !this.isSpeechSupported()) {
        throw new Error('当前浏览器不支持实时语音识别，请使用 Chrome / Edge，或切换到「API 转写」。');
      }
      if (this.engine === 'browser' && this.source !== 'mic') {
        throw new Error('浏览器实时识别只支持麦克风输入；会议标签页或系统声音请切换到「API 转写」。');
      }
      if (this.engine !== 'browser' && this.source === 'file') {
        throw new Error('音频文件模式请直接选择文件上传，无需启动监听。');
      }
      // 先设置运行状态，避免 SpeechRecognition 在 start() 后立即触发 onend 时不重启。
      this.running = true;
      if (this.engine === 'browser') {
        try { await this.startBrowserSpeech(); } catch (err) { this.running = false; throw err; }
      } else {
        try { await this.startApiTranscription(); } catch (err) { this.running = false; throw err; }
      }
      this.active = true;
      this.paused = false;
    }

    async startBrowserSpeech() {
      const SpeechRecognition = global.SpeechRecognition || global.webkitSpeechRecognition;
      this.shouldRestartRecognition = true;
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      } });
      this.startMeter(this.stream);

      const rec = new SpeechRecognition();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      this.recognition = rec;
      this.speechBuffer = '';
      this.interimBuffer = '';

      rec.onresult = (event) => {
        if (!this.active || this.paused) return;
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const part = event.results[i][0]?.transcript || '';
          if (event.results[i].isFinal) this.speechBuffer += part;
          else interim += part;
        }
        this.interimBuffer = interim;
        const combined = `${this.speechBuffer}${interim}`.trim();
        this.onStatus(combined ? `听到：${combined.slice(-40)}` : '正在聆听老师说话…');
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
          // 某些 Chrome 版本只给 interim 结果，不能因为 final 为空而丢掉整句话。
          const text = `${this.speechBuffer}${this.interimBuffer}`.trim();
          this.speechBuffer = '';
          this.interimBuffer = '';
          if (text) this.submitText(text, 'browser');
          else this.onStatus('正在聆听老师说话…');
        }, SETTLE_MS);
      };
      rec.onerror = (e) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        this.onError(new Error(`浏览器语音识别出错：${e.error}`));
      };
      rec.onend = () => {
        if (!this.running || !this.shouldRestartRecognition) return;
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          if (!this.running || !this.shouldRestartRecognition) return;
          try { rec.start(); } catch (_) { /* 浏览器正在重启时忽略 */ }
        }, 250);
      };
      rec.start();
      this.onStatus('正在聆听老师说话（浏览器实时识别）…');
    }

    async startApiTranscription() {
      let stream;
      if (this.source === 'mic') {
        stream = await navigator.mediaDevices.getUserMedia({ audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        } });
      } else if (this.source === 'tab') {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error('当前浏览器不支持共享标签页音频，请使用 Chrome / Edge，或改用麦克风 / Windows 回环代理。');
        }
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        const audioTracks = stream.getAudioTracks();
        if (!audioTracks.length) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error('未捕获到音频：共享时请勾选「同时分享标签页音频」。');
        }
        stream.getVideoTracks().forEach((t) => t.stop());
        audioTracks[0].addEventListener('ended', () => this.stop());
      } else {
        throw new Error('未知的音频来源。');
      }
      this.stream = stream;
      this.startMeter(stream);

      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      this.audioCtx = new AudioCtx({ sampleRate: SAMPLE_RATE });
      await this.audioCtx.resume();
      const inputSampleRate = this.audioCtx.sampleRate;
      const src = this.audioCtx.createMediaStreamSource(stream);
      const processor = this.audioCtx.createScriptProcessor(1024, 1, 1);
      this.processor = processor;
      this.segmenter = new PcmSegmenter((pcm) => this.sendPcmToAsr(pcm));
      processor.onaudioprocess = (e) => {
        if (!this.active || this.paused) return;
        const samples = resampleTo16k(e.inputBuffer.getChannelData(0), inputSampleRate);
        const pcm = floatToPcm16(samples);
        const bytes = new Uint8Array(pcm.buffer);
        this.segmenter.add(bytes);
        this.onLevel(frameRms(bytes));
      };
      src.connect(processor);
      processor.connect(this.audioCtx.destination); // 保持 ScriptProcessor 持续触发
      this.onStatus(`正在聆听（${this.source === 'mic' ? '麦克风' : '会议标签页'} → API 转写）…`);
    }

    startMeter(stream) {
      try {
        const AudioCtx = global.AudioContext || global.webkitAudioContext;
        this.meterCtx = new AudioCtx();
        this.meterSource = this.meterCtx.createMediaStreamSource(stream);
        const analyser = this.meterCtx.createAnalyser();
        analyser.fftSize = 512;
        this.meterSource.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (!this.running) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
          this.onLevel(Math.sqrt(sum / data.length));
          this._meterRaf = requestAnimationFrame(tick);
        };
        tick();
      } catch (_) { /* 电平显示可选 */ }
    }

    async sendPcmToAsr(pcm) {
      if (this.paused || !this.active) return;
      if (this.inFlight >= 3) return; // 防止积压
      this.inFlight++;
      this.onStatus('正在转写老师的话…');
      try {
        const form = new FormData();
        form.append('file', pcmToWavBlob(pcm), 'speech.wav');
        const res = await fetch('/api/audio/transcribe', { method: 'POST', body: form });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `转写失败（${res.status}）`);
        this.submitText(data.text, 'api');
      } catch (err) {
        this.onError(err);
      } finally {
        this.inFlight--;
        if (this.running) this.onStatus('正在聆听老师说话…');
      }
    }

    async transcribeFile(file) {
      const form = new FormData();
      form.append('file', file, file.name || 'audio.wav');
      const res = await fetch('/api/audio/transcribe', { method: 'POST', body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `转写失败（${res.status}）`);
      this.submitText(data.text, 'file');
      return data.text;
    }

    submitText(text, source, meta = null) {
      if (!this.active || this.paused) return;
      const clean = String(text || '').trim().replace(/\s+/g, ' ');
      if (clean.length < 2 || FILLER_RE.test(clean)) return;
      const key = normalize(clean);
      if (key.length < 2) return;
      const now = Date.now();
      for (const [k, t] of this.recent) if (now - t > DEDUP_WINDOW_MS) this.recent.delete(k);
      if (this.recent.has(key)) return;
      this.recent.set(key, now);
      this.onTranscript(clean, source, meta);
    }

    connectLoopback(onAgent = () => {}) {
      if (this.loopbackEs) return;
      const params = new URLSearchParams();
      if (this.room) params.set('room', this.room);
      if (this.accessToken) params.set('token', this.accessToken);
      const query = params.toString();
      const es = new EventSource(`/api/listening/events${query ? `?${query}` : ''}`);
      this.loopbackEs = es;
      es.addEventListener('transcript', (e) => {
        let payload;
        try { payload = JSON.parse(e.data); } catch (_) { return; }
        this.submitText(payload.text, payload.source || 'loopback', payload);
      });
      es.addEventListener('partial', (e) => {
        if (!this.active || this.paused) return;
        let payload;
        try { payload = JSON.parse(e.data); } catch (_) { return; }
        this.onPartial(payload.text || '');
      });
      const handleAgent = (e) => {
        let payload;
        try { payload = JSON.parse(e.data); } catch (_) { return; }
        onAgent(payload);
      };
      es.addEventListener('agent', handleAgent);
      es.addEventListener('ready', handleAgent);
      es.onerror = () => { /* EventSource 自动重连 */ };
    }

    stop() {
      this.running = false;
      this.active = false;
      this.paused = false;
      this.shouldRestartRecognition = false;
      clearTimeout(this.restartTimer);
      clearTimeout(this.settleTimer);
      if (this._meterRaf) cancelAnimationFrame(this._meterRaf);
      if (this.recognition) {
        try { this.recognition.onend = null; this.recognition.stop(); } catch (_) {}
        this.recognition = null;
      }
      if (this.segmenter) { this.segmenter.dispose(); this.segmenter = null; }
      if (this.processor) { this.processor.onaudioprocess = null; try { this.processor.disconnect(); } catch (_) {} this.processor = null; }
      if (this.audioCtx) { try { this.audioCtx.close(); } catch (_) {} this.audioCtx = null; }
      if (this.meterSource) { try { this.meterSource.disconnect(); } catch (_) {} this.meterSource = null; }
      if (this.meterCtx) { try { this.meterCtx.close(); } catch (_) {} this.meterCtx = null; }
      if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
      this.onLevel(0);
      this.onStatus('已停止监听');
    }
  }

  global.DefenseListening = ListeningEngine;
})(window);
