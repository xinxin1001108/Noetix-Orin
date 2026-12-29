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
    # 1. 短句 + 300ms 停顿：不能被切碎（仍用 500ms 安全阈值）
    seg, finals, previews = make()
    feed(seg, 50, 15)  # 1s 语音 + 300ms 静音
    check(len(finals) == 0, "短句在 300ms 停顿处不断句，避免一句话被切开")
    feed(seg, 0, 11)   # 累计 520ms 静音
    check(len(finals) == 1, "短句在 500ms 静音后正常收尾")

    # 2. 长句 + 300ms 停顿：2.2s 有效语音后启用快速断句
    seg, finals, previews = make()
    feed(seg, 120, 15)  # 2.4s 语音 + 300ms 静音
    check(len(finals) == 1, "长句说完 2.2s 后，280ms 停顿即断句")
    check(len(previews) >= 1, "说话过程中触发了实时预览快照")
    check(len(previews) <= 3, "预览按约 1.2s 节流，不会每帧都推理")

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

    # 5. 低置信度阈值放宽后，含糊段落能触发高精度复核
    check(mod.LOW_LOGPROB == -0.60, "模糊发音复核阈值放宽到 -0.60")
    check(mod.LoopbackWhisperAgent.is_low_confidence("你的框架是什么", -0.65, 0.1, 1.0, mod.LOW_LOGPROB),
          "logprob=-0.65 判为模糊发音")
    check(not mod.LoopbackWhisperAgent.is_low_confidence("你的框架是什么", -0.30, 0.1, 1.0, mod.LOW_LOGPROB),
          "清晰发音不触发复核")

    print("\n分段器低延迟测试全部通过！")


if __name__ == "__main__":
    try:
        run()
    except Exception as e:
        print(f"[FAIL] {e}", file=sys.stderr)
        sys.exit(1)
