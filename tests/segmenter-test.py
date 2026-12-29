#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""分段器低延迟逻辑测试：不需要声卡或 Whisper 模型，纯 PCM 帧模拟。"""
import importlib.util
import math
import os
import struct
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location(
    "loopback_whisper", os.path.join(ROOT, "tools", "loopback_whisper.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

F = 320  # 20ms @ 16kHz，每帧 640 字节
VOICED = struct.pack(f"<{F}h", *[int(0.12 * 32767 * math.sin(i * 0.4)) for i in range(F)])
SILENT = struct.pack(f"<{F}h", *([0] * F))


def feed(seg, voiced_frames, silence_frames):
    for _ in range(voiced_frames):
        seg.add(VOICED)
    for _ in range(silence_frames):
        seg.add(SILENT)


def make():
    finals, previews = [], []
    seg = mod.PcmSpeechSegmenter(finals.append, on_preview=previews.append)
    return seg, finals, previews


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)
    print(f"[PASS] {msg}")


def run():
    # 1. 短句 + 300ms 停顿：不能被切碎（380ms 安全阈值）
    seg, finals, previews = make()
    feed(seg, 50, 15)  # 1s 语音 + 300ms 静音
    check(len(finals) == 0, "短句在 300ms 停顿处不断句，避免一句话被切开")
    feed(seg, 0, 6)    # 累计 420ms 静音
    check(len(finals) == 1, "短句在 380ms 静音后正常收尾")

    # 2. 长句 + 300ms 停顿：1.6s 有效语音后启用快速断句
    seg, finals, previews = make()
    feed(seg, 90, 15)  # 1.8s 语音 + 300ms 静音
    check(len(finals) == 1, "长句说完 1.6s 后，220ms 停顿即断句")
    check(len(previews) >= 1, "说话过程中触发了实时预览快照")
    check(len(previews) <= 4, "预览按约 0.65s 节流，不会每帧都推理")

    # 3. 静音续接：tick 在采集卡顿时强制收尾
    seg, finals, previews = make()
    feed(seg, 60, 0)
    seg.last_audio = 0
    seg.tick()
    check(len(finals) == 1, "采集中断时 tick 强制收尾")

    # 4. 太短的瞬态噪声不产生段落
    seg, finals, previews = make()
    feed(seg, 5, 30)
    check(len(finals) == 0, "短于 240ms 的瞬态噪声被过滤")

    # 5. 默认 small 保证准确率 + 收紧复核阈值避免正常发音白等二次推理
    check("faster-whisper-small" in mod.default_model(), "主识别默认 small（准确率优先）")
    check("faster-whisper-base" in mod.default_preview_model(), "预览草稿默认独立 base")
    check(mod.LOW_LOGPROB == -0.95, "模糊发音复核阈值收紧到 -0.95")
    check(mod.LoopbackWhisperAgent.is_low_confidence("你的框架是什么", -1.05, 0.1, 1.0, mod.LOW_LOGPROB),
          "logprob=-1.05 判为模糊发音")
    check(not mod.LoopbackWhisperAgent.is_low_confidence("你的框架是什么", -0.30, 0.1, 1.0, mod.LOW_LOGPROB),
          "正常发音（含 -0.65）不再触发二次复核")
    check("简体中文" in mod.SIMPLIFIED_PROMPT, "固定简体中文先验，避免术语表污染普通词")

    # 6. Whisper 重复幻觉（截图中「卫生、卫生…」）与速度相关常数
    loop = "卫生、" * 20
    check(mod.is_repetition_loop(loop), "识别「卫生、卫生…」重复幻觉")
    check(mod.is_repetition_loop("轻轻" * 24), "识别单字循环幻觉")
    check(mod.is_repetition_loop("介绍一下你的PPT、" * 8), "识别长短语循环幻觉")
    check(not mod.is_repetition_loop("请介绍一下你的PPT的主要创新点"), "不误杀正常提问")
    check(mod.LoopbackWhisperAgent.is_low_confidence(loop, -0.13, 0.83, 17.68, mod.LOW_LOGPROB),
          "重复幻觉判为低置信度")
    check(mod.PREVIEW_MIN_SEC == 0.5 and mod.PREVIEW_INTERVAL_SEC == 0.65,
          "实时预览 0.5s 起、每 0.65s 一次")
    check(mod.MAX_SEGMENT_SEC == 12.0, "最长分段收敛到 12s")
    check(mod.SAFE_SILENCE_MS == 380 and mod.FAST_SILENCE_MS == 220,
          "自适应断句提速到 380/220ms")
    check(mod.VAD_PARAMETERS["min_silence_duration_ms"] == 450, "Silero VAD 静音过滤已配置")
    check(mod.HARD_NOSPEECH == 0.80 and mod.HARD_COMPRESSION == 3.0,
          "重复幻觉/背景噪声硬过滤阈值就位")
    check(mod.MAX_FINAL_TOKENS == 128 and mod.MAX_PREVIEW_TOKENS == 64,
          "解码 token 上限给幻觉循环设耗时天花板")

    print("\n分段器低延迟测试全部通过！")


if __name__ == "__main__":
    try:
        run()
    except Exception as e:
        print(f"[FAIL] {e}", file=sys.stderr)
        sys.exit(1)
