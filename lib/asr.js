'use strict';

/**
 * OpenAI 兼容 /audio/transcriptions 客户端。
 * 用于把老师说话的音频片段转成文字，再由主模型基于答辩材料流式作答。
 */

function resolveAsrEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('请先在「模型设置 → 语音转写」中填写 ASR API 地址。');
  if (base.endsWith('/audio/transcriptions')) return base;
  return `${base}/audio/transcriptions`;
}

function buildWavHeader(pcmByteLength, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmByteLength, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmByteLength, 40);
  return buf;
}

function pcmToWav(pcmBuffer, sampleRate = 16000) {
  return Buffer.concat([buildWavHeader(pcmBuffer.length, sampleRate), pcmBuffer]);
}

async function transcribeAudio({ buffer, filename, mimeType, settings }) {
  const endpoint = resolveAsrEndpoint(settings.asrBaseUrl || settings.apiBaseUrl);
  const apiKey = String(settings.asrApiKey || settings.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('请填写语音转写 API Key（可复用主模型 Key，或单独填写 ASR Key）。');
  }
  if (!buffer || !buffer.length) throw new Error('音频内容为空。');

  const form = new FormData();
  const safeName = String(filename || 'speech.wav').replace(/[^\w.\-]/g, '_');
  const blob = new Blob([buffer], { type: mimeType || 'audio/wav' });
  form.append('file', blob, safeName);
  form.append('model', String(settings.asrModel || 'whisper-1').trim());
  form.append('language', 'zh');
  form.append('response_format', 'json');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let detail = raw.slice(0, 300);
      try {
        const json = JSON.parse(raw);
        detail = json.error?.message || json.message || detail;
      } catch (_) { /* keep raw */ }
      throw new Error(`语音转写服务返回 ${response.status}：${detail || '请检查 ASR 地址、模型 ID 与密钥'}`);
    }
    const json = await response.json().catch(() => ({}));
    const text = String(json.text || '').trim();
    if (!text) throw new Error('未识别到语音内容，请确认音频清晰且服务商支持该格式。');
    return { text, model: settings.asrModel || 'whisper-1', endpoint };
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error('语音转写超时（45 秒）。');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { resolveAsrEndpoint, pcmToWav, transcribeAudio };
