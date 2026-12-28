#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Noetix-Orin · Windows 扬声器回路录音 + 本地 Whisper 转写代理

复刻 InterviewPracticeDesktop 的核心链路：
  WASAPI 回路采集默认扬声器声音（老师提问，不采集麦克风）
  → 16 kHz / 20 ms 帧端点检测（RMS 0.0035、500 ms 静音断句）
  → 本地 Whisper 离线中文转写（faster-whisper，音频不出本机）
  → 文本推送给 Web 服务 /api/listening/push，由用户配置的大模型 API 流式作答

依赖安装：
  pip install soundcard faster-whisper

运行：
  python tools/loopback_whisper.py --model small
"""

import argparse
import json
import math
import os
import queue
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.request

try:
    import numpy as np
except ImportError:
    np = None
try:
    import soundcard as sc
except ImportError:
    sc = None
try:
    from faster_whisper import WhisperModel
except ImportError:
    WhisperModel = None


def require_deps():
    missing = [name for name, ok in [("soundcard", sc), ("faster-whisper", WhisperModel), ("numpy", np)] if ok is None]
    if missing:
        raise RuntimeError(f"缺少依赖：{', '.join(missing)}；请先运行：pip install soundcard faster-whisper")

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS_DIR = os.path.join(PROJECT_ROOT, "models")


def default_model():
    """优先使用本地预下载的离线模型；实时听辨默认 base（速度约为 small 的 3 倍）。"""
    for name in ("faster-whisper-base", "faster-whisper-small", "faster-whisper-tiny"):
        path = os.path.join(MODELS_DIR, name)
        if os.path.isfile(os.path.join(path, "model.bin")):
            return path
    return "base"


SAMPLE_RATE = 16000
FRAME_BYTES = 640  # 20 ms mono PCM16
RMS_THRESHOLD = 0.0035
SILENCE_FRAMES = 25  # 500 ms
MIN_SPEECH_FRAMES = 12  # 240 ms
SETTLE_MS = 700
DEDUP_WINDOW_MS = 2 * 60 * 1000
FILLER_WORD = r"(?:好的?|谢谢|嗯+|啊+|哦+|ok|thanks|yes|no|可以|明白了|知道了|了解|收到)"
FILLER_RE = re.compile(rf"^(?:{FILLER_WORD}|[。！!~～,.，\s])+$", re.I)


def normalize(text):
    return re.sub(r"[^a-z0-9\u4e00-\u9fa5+#]", "", (text or "").lower())


def frame_rms(frame_bytes):
    samples = struct.unpack(f"<{len(frame_bytes) // 2}h", frame_bytes)
    return math.sqrt(sum((s / 32768.0) ** 2 for s in samples) / len(samples))


def pcm_to_float32(pcm_bytes):
    samples = struct.unpack(f"<{len(pcm_bytes) // 2}h", pcm_bytes)
    return np.asarray(samples, dtype=np.float32) / 32768.0


class PcmSpeechSegmenter:
    """与参考项目 SpeakerTranscription.cs 中 PcmSpeechSegmenter 一致的分段逻辑。"""

    def __init__(self, on_segment):
        self.on_segment = on_segment
        self.lead = []
        self.active = []
        self.remainder = bytearray()
        self.speech_frames = 0
        self.silence_frames = 0
        self.in_speech = False
        self.last_audio = time.time()

    def add(self, pcm_bytes):
        self.last_audio = time.time()
        self.remainder.extend(pcm_bytes)
        while len(self.remainder) >= FRAME_BYTES:
            frame = bytes(self.remainder[:FRAME_BYTES])
            del self.remainder[:FRAME_BYTES]
            self._process_frame(frame)

    def _process_frame(self, frame):
        voiced = frame_rms(frame) >= RMS_THRESHOLD
        if not self.in_speech:
            self.lead.append(frame)
            if len(self.lead) > 15:
                self.lead.pop(0)
            if not voiced:
                return
            self.in_speech = True
            self.active = list(self.lead)
            self.lead = []
            self.speech_frames = 1
            self.silence_frames = 0
            return
        self.active.append(frame)
        if voiced:
            self.speech_frames += 1
            self.silence_frames = 0
        else:
            self.silence_frames += 1
        if self.silence_frames >= SILENCE_FRAMES:
            self.emit()
        elif len(self.active) * FRAME_BYTES >= SAMPLE_RATE * 2 * 16:
            self.emit(retain_overlap=True)

    def tick(self):
        if time.time() - self.last_audio >= 0.55 and self.in_speech:
            self.emit()

    def emit(self, retain_overlap=False):
        frames = self.active
        enough = self.speech_frames >= MIN_SPEECH_FRAMES
        self.active = []
        self.lead = frames[-15:] if retain_overlap else []
        self.in_speech = False
        self.speech_frames = 0
        self.silence_frames = 0
        if enough:
            self.on_segment(b"".join(frames))


class LoopbackWhisperAgent:
    def __init__(self, args):
        self.url = args.url.rstrip("/")
        self.token = args.token or os.environ.get("DEFENSE_LOOPBACK_TOKEN", "")
        self.auto_answer = not args.no_auto_answer
        self.previous_text = ""
        self.recent = {}
        self.stop_event = threading.Event()
        self.queue = queue.Queue(maxsize=60)
        self.model_name = args.model
        self.device = args.device
        self.compute_type = args.compute_type
        self.beam_size = args.beam_size
        self.cpu_threads = args.cpu_threads
        self.vocabulary = args.vocabulary or ""
        self.model = None
        self.backend = ""

    def _post(self, path, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf8")
        headers = {"Content-Type": "application/json", "User-Agent": "Noetix-Orin-Loopback"}
        if self.token:
            headers["x-loopback-token"] = self.token
        req = urllib.request.Request(self.url + path, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status
        except urllib.error.HTTPError as e:
            print(f"[警告] {path} 返回 {e.code}: {e.read().decode('utf8', 'replace')[:200]}")
        except Exception as e:
            print(f"[警告] 无法连接 Web 服务 {self.url}：{e}")
        return 0

    def heartbeat(self, status="running"):
        self._post("/api/listening/agent", {
            "status": status,
            "model": self.model_name,
            "backend": self.backend,
            "source": "loopback-whisper",
        })

    def load_model(self):
        print(f"[加载] 本地 Whisper 模型：{self.model_name}（device={self.device}, compute_type={self.compute_type}）")
        if not os.path.isdir(self.model_name):
            print("[提示] 首次运行需下载模型；国内网络可设置 HF_ENDPOINT=https://hf-mirror.com 加速。")
        self.model = WhisperModel(
            self.model_name,
            device=self.device,
            compute_type=self.compute_type,
            cpu_threads=self.cpu_threads,
            download_root=os.environ.get("HF_HOME"),
        )
        self.backend = "cuda" if self.device == "cuda" else "cpu"
        print(f"[就绪] 本地 Whisper 已加载（{self.backend}）")

    @staticmethod
    def remove_overlap(previous, current):
        prev, cur = previous.strip(), current.strip()
        max_len = min(160, len(prev), len(cur))
        for length in range(max_len, 3, -1):
            if prev.endswith(cur[:length]):
                return cur[length:].strip()
        return cur

    def is_duplicate_or_filler(self, text):
        clean = text.strip()
        if len(clean) < 2 or FILLER_RE.match(clean):
            return True
        key = normalize(clean)
        now = time.time() * 1000
        for k, t in list(self.recent.items()):
            if now - t > DEDUP_WINDOW_MS:
                del self.recent[k]
        if key in self.recent:
            return True
        self.recent[key] = now
        return False

    def transcribe_worker(self):
        while not self.stop_event.is_set():
            try:
                pcm = self.queue.get(timeout=0.3)
            except queue.Empty:
                continue
            try:
                audio = pcm_to_float32(pcm)
                # 去掉尾部静音帧，减少无效推理（VAD 分段会附带约 0.5s 静音）
                tail = len(audio)
                while tail > SAMPLE_RATE // 5:
                    window = audio[tail - FRAME_BYTES // 2:tail]
                    if float(np.sqrt(np.mean(window ** 2))) >= RMS_THRESHOLD:
                        break
                    tail -= FRAME_BYTES // 2
                segments, _ = self.model.transcribe(
                    audio[:max(tail + FRAME_BYTES // 2, SAMPLE_RATE // 5)],
                    language="zh",
                    beam_size=self.beam_size,
                    temperature=0,
                    vad_filter=False,
                    initial_prompt=self.vocabulary or None,
                    condition_on_previous_text=False,
                )
                text = "".join(seg.text for seg in segments).strip()
                if not text:
                    continue
                text = self.remove_overlap(self.previous_text, text)
                if not text:
                    continue
                self.previous_text = (self.previous_text + text).strip()[-200:]
                if self.is_duplicate_or_filler(text):
                    continue
                print(f"[老师提问] {text}")
                self._post("/api/listening/push", {
                    "text": text,
                    "source": "loopback-whisper",
                    "autoAnswer": self.auto_answer,
                })
            except Exception as e:
                print(f"[错误] 转写失败：{e}")
            finally:
                self.queue.task_done()

    def run(self):
        require_deps()
        self.load_model()
        speaker = sc.default_speaker()
        loopback = sc.get_microphone(speaker.name, include_loopback=True)
        print(f"[采集] 扬声器回路：{speaker.name}（不采集麦克风）")

        segmenter = PcmSpeechSegmenter(lambda pcm: self.queue.put(pcm) if not self.queue.full() else None)
        worker = threading.Thread(target=self.transcribe_worker, daemon=True)
        worker.start()
        hb = threading.Thread(target=self._heartbeat_loop, daemon=True)
        hb.start()
        self.heartbeat("running")
        print("[监听中] 请播放/说出老师的问题；Ctrl+C 退出。")

        try:
            # soundcard 0.4.x 使用 recorder() + .record()；旧版 0.3.x 使用 record(...) as + .read()
            try:
                ctx = loopback.recorder(samplerate=SAMPLE_RATE, channels=1)
                read_frame = lambda rec: rec.record(320)
            except AttributeError:
                ctx = loopback.record(samplerate=SAMPLE_RATE, numframes=320)
                read_frame = lambda rec: rec.read(320)
            with ctx as recorder:
                while not self.stop_event.is_set():
                    data = read_frame(recorder)
                    if data is None or len(data) == 0:
                        segmenter.tick()
                        continue
                    mono = np.mean(data, axis=1) if data.ndim > 1 else data
                    pcm16 = (np.clip(mono, -1.0, 1.0) * 32767).astype("<i2")
                    segmenter.add(pcm16.tobytes())
                    segmenter.tick()
        except KeyboardInterrupt:
            pass
        except Exception as e:
            print(f"[错误] 回路采集失败：{e}", file=sys.stderr)
        finally:
            self.stop_event.set()
            self.heartbeat("stopped")
            print("[退出] 本地回环代理已停止。")

    def _heartbeat_loop(self):
        while not self.stop_event.is_set():
            self.heartbeat("running")
            self.stop_event.wait(4)


def main():
    parser = argparse.ArgumentParser(description="Noetix-Orin 扬声器回路录音 + 本地 Whisper 转写代理")
    parser.add_argument("--url", default="http://127.0.0.1:3000", help="Web 服务地址")
    parser.add_argument("--model", default=None, help="Whisper 模型：默认使用本地预装的 base（最快实时）；也可填 tiny/small/medium/large-v3-turbo 或本地路径")
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument("--compute-type", default="int8", help="int8 / int8_float16 / float16 / float32")
    parser.add_argument("--beam-size", type=int, default=1, help="解码束宽，实时场景用 1（贪婪解码，最快）；填 5 可略提准确率")
    parser.add_argument("--cpu-threads", type=int, default=4, help="CPU 推理线程数（默认 4，过高反而变慢）")
    parser.add_argument("--token", default="", help="可选：DEFENSE_LOOPBACK_TOKEN 校验令牌")
    parser.add_argument("--vocabulary", default="", help="可选：论文题目与专业术语，提升中文识别准确率")
    parser.add_argument("--no-auto-answer", action="store_true", help="只推送转写文本，不自动触发回答")
    args = parser.parse_args()
    args.model = args.model or default_model()
    try:
        LoopbackWhisperAgent(args).run()
    except RuntimeError as e:
        print(f"[错误] {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
