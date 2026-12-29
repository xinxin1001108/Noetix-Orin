/**
 * 转写质量判定：识别 Whisper 在长静音 / 背景音上的「重复幻觉」。
 * 例如「卫生、卫生、卫生、卫生…」「介绍一下你的PPT介绍一下你的PPT…」。
 *
 * 本文件会被原样同步到 public/quality.js 供浏览器复用，
 * 因此使用 CommonJS / 浏览器双模式写法，且不依赖任何第三方库。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DefenseQuality = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function normalizeText(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/[^0-9a-z\u4e00-\u9fa5+#]/g, '');
  }

  /** 找出文本中「同一片段连续重复」的最大覆盖率。 */
  function repetitionInfo(text) {
    var s = normalizeText(text);
    var n = s.length;
    var info = { loop: false, unit: '', repeats: 0, coverage: 0, length: n };
    if (n < 8) return info;
    var maxUnit = Math.min(12, Math.floor(n / 4));
    var best = { repeats: 0, coverage: 0, unit: '' };
    for (var size = 1; size <= maxUnit; size++) {
      for (var i = 0; i + size * 4 <= n; i++) {
        var unit = s.slice(i, i + size);
        var count = 1;
        var j = i + size;
        while (j + size <= n && s.slice(j, j + size) === unit) {
          count++;
          j += size;
        }
        if (count >= 4) {
          var coverage = count * size / n;
          if (coverage > best.coverage) best = { repeats: count, coverage: coverage, unit: unit };
        }
      }
    }
    info.repeats = best.repeats;
    info.coverage = best.coverage;
    info.unit = best.unit;
    info.loop = best.repeats >= 4 && best.coverage >= 0.65;
    return info;
  }

  function isRepetitionLoop(text) {
    if (repetitionInfo(text).loop) return true;
    var compact = String(text == null ? '' : text).replace(/\s+/g, '');
    for (var size = 1; size <= 8; size++) {
      for (var i = 0; i + size * 4 <= compact.length; i++) {
        var unit = compact.slice(i, i + size);
        if (unit && unit.length <= 4 && compact.split(unit).length - 1 >= 4) return true;
      }
    }
    return false;
  }

  function isPromptLeak(text) {
    return /(?:简体中文普通话|以下是.*?(?:答辩|提问)|毕设答辩提问)/i.test(String(text == null ? '' : text));
  }

  var FILLER_RE = /^(?:好的?|谢谢|嗯+|啊+|哦+|ok|thanks|yes|no|可以|明白了|知道了|了解|收到|[。！!~～、,，.。;；:：\s])+$/i;

  /** 不值得触发大模型作答的文本：口头语 / 空文本 / 重复幻觉。 */
  function isLowValueTranscript(text) {
    var raw = String(text == null ? '' : text).trim();
    if (!raw || FILLER_RE.test(raw)) return true;
    return isPromptLeak(raw) || isRepetitionLoop(raw);
  }

  return {
    normalizeText: normalizeText,
    repetitionInfo: repetitionInfo,
    isRepetitionLoop: isRepetitionLoop,
    isPromptLeak: isPromptLeak,
    isLowValueTranscript: isLowValueTranscript,
  };
});
