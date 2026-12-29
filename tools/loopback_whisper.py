#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Noetix-Orin · Windows 扬声器回路录音 + 本地 Whisper 转写代理

复刻 InterviewPracticeDesktop 的核心链路：
  WASAPI 回路采集默认扬声器声音（老师提问，不采集麦克风）
  → 16 kHz / 20 ms 帧端点检测（RMS 0.0035、500 ms 静音断句）
  → 本地 Whisper 离线中文转写（faster-whisper，音频不出本机）
  → 文本推送给 Web 服务 /api/listening/push，由用户配置的大模型 API 流式作答

针对「说话了却迟迟没识别到」的低延迟设计：
  1) 自适应断句：短句沿用 500ms 静音避免句中停顿被切碎；说够 2.2s 后 280ms 停顿即断句；
  2) 实时预览：老师说话过程中每约 1.2s 用当前音频做一次轻量转写，先推 partial 文本给页面显示，
     不触发作答；真正断句后再推 final，覆盖草稿并调用大模型；
  3) 转写队列 20ms 轮询、尾部静音裁剪，消除排队与无效推理开销。

针对「模糊发音识别不准」的三层纠错：
  1) 自动从服务端已上传的答辩材料抽取术语表，作为 Whisper 的 initial_prompt（零延迟）；
  2) 读取每段的 avg_logprob / no_speech_prob 判断置信度，低置信度才用高精度模型 + beam search 复核；
  3) 原始转写、复核候选与术语表一并送给大模型做语义消歧，再生成回答。
正常清晰发音仍是「base + 贪婪解码」单次推理，不会变慢。

依赖安装：
  pip install soundcard faster-whisper

运行：
  python tools/loopback_whisper.py
  python tools/loopback_whisper.py --url https://你的线上域名 --room abc123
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
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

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
MIN_SPEECH_FRAMES = 12  # 240 ms
SAFE_SILENCE_MS = 500   # 短句：沿用参考项目的静音阈值，避免句中停顿被切碎
FAST_SILENCE_MS = 280   # 长句：已经说够之后稍作停顿就断句，明显降低首字延迟
LONG_SPEECH_FRAMES = 110  # 2.2 s 有效语音后启用快速断句
TICK_IDLE_SEC = 0.25      # 采集卡顿时强制收尾
QUEUE_POLL_SEC = 0.02     # 转写队列轮询间隔（原 0.3s 会白等）
PREVIEW_MIN_SEC = 1.1     # 语音持续多久后开始实时预览
PREVIEW_INTERVAL_SEC = 1.2  # 预览节流
PREVIEW_MAX_SEC = 6.0     # 单次预览音频上限，控制推理耗时
DEDUP_WINDOW_MS = 2 * 60 * 1000
FILLER_WORD = r"(?:好的?|谢谢|嗯+|啊+|哦+|ok|thanks|yes|no|可以|明白了|知道了|了解|收到)"
FILLER_RE = re.compile(rf"^(?:{FILLER_WORD}|[。！!~～,.，\s])+$", re.I)
# 低置信度判定：平均 logprob 越低 / no_speech_prob 越高，越可能是模糊发音或噪声
# 稍微放宽到 -0.60，让更多「听着含糊」的段落触发 small + beam5 高精度复核
LOW_LOGPROB = -0.60
HIGH_NOSPEECH = 0.60
VOCAB_REFRESH_SEC = 60


def normalize(text):
    return re.sub(r"[^a-z0-9\u4e00-\u9fa5+#]", "", (text or "").lower())


def frame_rms(frame_bytes):
    samples = struct.unpack(f"<{len(frame_bytes) // 2}h", frame_bytes)
    return math.sqrt(sum((s / 32768.0) ** 2 for s in samples) / len(samples))


def pcm_to_float32(pcm_bytes):
    samples = struct.unpack(f"<{len(pcm_bytes) // 2}h", pcm_bytes)
    return np.asarray(samples, dtype=np.float32) / 32768.0


class PcmSpeechSegmenter:
    """与参考项目 SpeakerTranscription.cs 中 PcmSpeechSegmenter 一致的分段逻辑。

    额外支持：自适应静音断句（长句更快收尾）与说话过程中的 partial 预览快照。
    """

    def __init__(self, on_segment, on_preview=None, fast_silence_ms=FAST_SILENCE_MS,
                 safe_silence_ms=SAFE_SILENCE_MS):
        self.on_segment = on_segment
        self.on_preview = on_preview
        self.fast_frames = max(6, int(fast_silence_ms / 20))
        self.safe_frames = max(self.fast_frames, int(safe_silence_ms / 20))
        self.preview_next = 0.0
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
        # 说得越久，越可能在句末收尾；短句保持长静音，避免把一句话切成两半
        threshold = self.fast_frames if self.speech_frames >= LONG_SPEECH_FRAMES else self.safe_frames
        if self.silence_frames >= threshold:
            self.emit()
            return
        if len(self.active) * FRAME_BYTES >= SAMPLE_RATE * 2 * 16:
            self.emit(retain_overlap=True)
            return
        self.maybe_preview()

    def maybe_preview(self):
        """说话过程中按节流给出当前音频快照，用于页面即时显示草稿文字。"""
        if not self.on_preview or self.speech_frames < MIN_SPEECH_FRAMES:
            return
        seconds = len(self.active) * 0.02
        if seconds < PREVIEW_MIN_SEC or seconds < self.preview_next:
            return
        self.preview_next = seconds + PREVIEW_INTERVAL_SEC
        max_frames = int(PREVIEW_MAX_SEC / 0.02)
        self.on_preview(b"".join(self.active[-max_frames:]))

    def tick(self):
        if time.time() - self.last_audio >= TICK_IDLE_SEC and self.in_speech:
            self.emit()

    def emit(self, retain_overlap=False):
        frames = self.active
        enough = self.speech_frames >= MIN_SPEECH_FRAMES
        self.active = []
        self.lead = frames[-15:] if retain_overlap else []
        self.in_speech = False
        self.speech_frames = 0
        self.silence_frames = 0
        self.preview_next = 0.0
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
        self.preview_queue = queue.Queue(maxsize=1)
        self.model_lock = threading.Lock()
        self.final_busy = threading.Event()
        self.preview_enabled = not args.no_preview
        self.fast_silence_ms = args.silence_ms
        self.model_name = args.model
        self.device = args.device
        self.compute_type = args.compute_type
        self.beam_size = args.beam_size
        self.cpu_threads = args.cpu_threads
        self.vocabulary = args.vocabulary or ""
        self.terms = []
        self.room = (args.room or "").strip()
        self.precise_name = args.precise_model
        self.low_logprob = args.confidence_threshold
        self.precise_model = None
        self.model = None
        self.backend = ""
        self.last_vocab_refresh = 0.0

    def _url(self, path):
        """把 --url 上的查询参数（如线上分享链接的 sharecode）附加到每个 API 请求。"""
        base = urlsplit(self.url)
        p = urlsplit(path)
        query = dict(parse_qsl(p.query))
        query.update(dict(parse_qsl(base.query)))
        return urlunsplit((base.scheme, base.netloc, p.path, urlencode(query), ''))

    def _get(self, path):
        headers = {"User-Agent": "Noetix-Orin-Loopback"}
        if self.token:
            headers["x-loopback-token"] = self.token
            headers["x-access-token"] = self.token
        if self.room:
            headers["x-room"] = self.room
        req = urllib.request.Request(self._url(path), headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return json.loads(resp.read().decode("utf8", "replace"))
        except Exception as e:
            print(f"[提示] 拉取 {path} 失败：{e}")
            return {}

    def _post(self, path, payload, timeout=10):
        data = json.dumps(payload, ensure_ascii=False).encode("utf8")
        headers = {"Content-Type": "application/json", "User-Agent": "Noetix-Orin-Loopback"}
        if self.token:
            headers["x-loopback-token"] = self.token
            headers["x-access-token"] = self.token
        if self.room:
            headers["x-room"] = self.room
        req = urllib.request.Request(self._url(path), data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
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
            "room": self.room,
            "preciseModel": self.precise_name or "",
            "preview": self.preview_enabled,
        })

    def refresh_vocabulary(self, force=False):
        """上传新材料后 60 秒内自动更新 Whisper 的术语先验。"""
        now = time.time()
        if not force and now - self.last_vocab_refresh < VOCAB_REFRESH_SEC:
            return
        self.last_vocab_refresh = now
        data = self._get("/api/listening/vocabulary")
        terms = data.get("terms") or []
        prompt = data.get("prompt") or ""
        if prompt or terms:
            self.terms = [str(t) for t in terms][:80]
            self.vocabulary = prompt
            print(f"[术语表] 已从答辩材料载入 {len(self.terms)} 个专有词"
                  + (f" · 复核模型 {os.path.basename(str(self.precise_name))}" if self.precise_name else ""))
        elif self.vocabulary:
            print(f"[术语表] 使用命令行 --vocabulary：{self.vocabulary[:80]}")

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
        if self.precise_name:
            path = str(self.precise_name)
            if os.path.isfile(os.path.join(path, "model.bin")) or os.path.isdir(path) or "/" not in path and "\\" not in path:
                try:
                    print(f"[加载] 高精度复核模型：{path}（仅低置信度时使用）")
                    self.precise_model = WhisperModel(
                        path, device=self.device, compute_type=self.compute_type,
                        cpu_threads=self.cpu_threads, download_root=os.environ.get("HF_HOME"),
                    )
                except Exception as e:
                    print(f"[提示] 复核模型加载失败，将退化为 beam search 复核：{e}")
                    self.precise_model = None
                    self.precise_name = ""
        print(f"[就绪] 本地 Whisper 已加载（{self.backend}）")

    def transcribe_once(self, audio, model=None, beam_size=None):
        """返回 (text, avg_logprob, no_speech_prob, compression_ratio)。"""
        segments, _ = (model or self.model).transcribe(
            audio,
            language="zh",
            beam_size=beam_size or self.beam_size,
            temperature=0,
            vad_filter=False,
            initial_prompt=self.vocabulary or None,
            condition_on_previous_text=False,
        )
        parts, logprobs, nospeech, ratios = [], [], [], []
        for seg in segments:
            parts.append(seg.text)
            logprobs.append(float(getattr(seg, "avg_logprob", -0.4) or -0.4))
            nospeech.append(float(getattr(seg, "no_speech_prob", 0.1) or 0.1))
            ratios.append(float(getattr(seg, "compression_ratio", 1.0) or 1.0))
        text = "".join(parts).strip()
        if not parts:
            return "", -2.0, 1.0, 1.0
        return (
            text,
            sum(logprobs) / len(logprobs),
            sum(nospeech) / len(nospeech),
            max(ratios),
        )

    @staticmethod
    def is_low_confidence(text, avg_logprob, no_speech_prob, compression_ratio, threshold):
        if not text:
            return True
        # 重复单字/乱码也是典型的低质量转写
        if len(text) >= 8 and re.search(r"(.)\1{5,}", text):
            return True
        return avg_logprob < threshold or no_speech_prob > HIGH_NOSPEECH or compression_ratio > 2.4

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

    @staticmethod
    def trim_silence(audio):
        """去掉尾部静音帧，减少无效推理（VAD 分段会附带静音尾巴）。"""
        tail = len(audio)
        while tail > SAMPLE_RATE // 5:
            window = audio[tail - FRAME_BYTES // 2:tail]
            if float(np.sqrt(np.mean(window ** 2))) >= RMS_THRESHOLD:
                break
            tail -= FRAME_BYTES // 2
        return audio[:max(tail + FRAME_BYTES // 2, SAMPLE_RATE // 5)]

    def analyze_segment(self, audio):
        """两遍推理：正常发音单次贪婪解码；模糊发音才追加 small + beam5 高精度复核。"""
        text, logprob, nospeech, ratio = self.transcribe_once(audio)
        if not text:
            return None
        low = self.is_low_confidence(text, logprob, nospeech, ratio, self.low_logprob)
        candidates = []
        precise_used = False
        if low:
            precise_used = True
            alt, alt_logprob, alt_nospeech, alt_ratio = self.transcribe_once(
                audio,
                model=self.precise_model or self.model,
                beam_size=5 if self.precise_model else max(5, self.beam_size),
            )
            if alt and alt != text:
                candidates.append(alt)
            if alt and alt_logprob > logprob and not self.is_low_confidence(
                    alt, alt_logprob, alt_nospeech, alt_ratio, self.low_logprob - 0.15):
                candidates = [t for t in candidates if t != alt]
                candidates.insert(0, text)
                text, logprob = alt, alt_logprob
                nospeech = alt_nospeech
                print(f"[复核] 采用高精度结果：{text}")
            else:
                print(f"[复核] 保留原始结果，提供候选供大模型消歧（logprob={logprob:.2f}）")
            if nospeech > 0.80 and (not alt or alt_nospeech > 0.80):
                print("[过滤] 判定为背景噪声，未推送")
                return None
        return {
            "text": text, "logprob": logprob, "low": low,
            "candidates": candidates, "preciseUsed": precise_used,
        }

    def transcribe_worker(self):
        """final 段落优先：持有 model_lock 时预览线程自动让路。"""
        while not self.stop_event.is_set():
            try:
                pcm = self.queue.get(timeout=QUEUE_POLL_SEC)
            except queue.Empty:
                continue
            self.final_busy.set()
            try:
                self.refresh_vocabulary()
                audio = self.trim_silence(pcm_to_float32(pcm))
                with self.model_lock:
                    result = self.analyze_segment(audio)
                if not result:
                    continue
                text = self.remove_overlap(self.previous_text, result["text"])
                if not text:
                    continue
                self.previous_text = (self.previous_text + text).strip()[-200:]
                if self.is_duplicate_or_filler(text):
                    continue
                print(f"[老师提问] {text}{'  (低置信度·已复核)' if result['low'] else ''}")
                self._post("/api/listening/partial", {
                    "text": "", "room": self.room,
                }, timeout=2)  # 清掉页面上的草稿，交给 final 文本
                self._post("/api/listening/push", {
                    "text": text,
                    "source": "loopback-whisper",
                    "autoAnswer": self.auto_answer,
                    "room": self.room,
                    "confidence": "low" if result["low"] else "high",
                    "avgLogprob": round(result["logprob"], 3),
                    "preciseUsed": result["preciseUsed"],
                    "candidates": result["candidates"][:3],
                    "terms": self.terms[:60],
                })
            except Exception as e:
                print(f"[错误] 转写失败：{e}")
            finally:
                self.final_busy.clear()
                self.queue.task_done()

    def preview_worker(self):
        """说话过程中的草稿转写：只推 partial 显示，绝不触发大模型作答。"""
        while not self.stop_event.is_set():
            try:
                pcm = self.preview_queue.get(timeout=0.1)
            except queue.Empty:
                continue
            try:
                if self.final_busy.is_set():
                    continue
                # final 段正在推理时直接放弃本轮预览，保证「说完立刻出字」不受拖累
                if not self.model_lock.acquire(blocking=False):
                    continue
                try:
                    if self.final_busy.is_set():
                        continue
                    audio = self.trim_silence(pcm_to_float32(pcm))
                    text, *_ = self.transcribe_once(audio)
                    clean = self.remove_overlap(self.previous_text, text)
                    if clean and len(clean) >= 2:
                        self._post("/api/listening/partial", {
                            "text": clean[:500], "room": self.room,
                        }, timeout=2)
                finally:
                    self.model_lock.release()
            except Exception as e:
                print(f"[提示] 预览转写失败：{e}")
            finally:
                self.preview_queue.task_done()

    def queue_preview(self, pcm):
        if not self.preview_enabled:
            return
        try:
            self.preview_queue.put_nowait(pcm)
        except queue.Full:
            # 只保留最新快照：丢掉旧的，避免预览积压拖慢 final
            try:
                self.preview_queue.get_nowait()
                self.preview_queue.task_done()
                self.preview_queue.put_nowait(pcm)
            except (queue.Empty, queue.Full):
                pass

    def run(self):
        require_deps()
        self.load_model()
        self.refresh_vocabulary(force=True)
        speaker = sc.default_speaker()
        loopback = sc.get_microphone(speaker.name, include_loopback=True)
        print(f"[采集] 扬声器回路：{speaker.name}（不采集麦克风）")

        segmenter = PcmSpeechSegmenter(
            lambda pcm: self.queue.put(pcm) if not self.queue.full() else None,
            on_preview=self.queue_preview,
            fast_silence_ms=self.fast_silence_ms,
        )
        worker = threading.Thread(target=self.transcribe_worker, daemon=True)
        worker.start()
        if self.preview_enabled:
            threading.Thread(target=self.preview_worker, daemon=True).start()
        hb = threading.Thread(target=self._heartbeat_loop, daemon=True)
        hb.start()
        self.heartbeat("running")
        print(f"[监听中] 自适应断句 {self.fast_silence_ms}/{SAFE_SILENCE_MS}ms"
              + ("，实时预览已开启" if self.preview_enabled else "，实时预览已关闭")
              + "；Ctrl+C 退出。")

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


def default_precise_model():
    """仅在低置信度时使用的复核模型，优先复用本地已下载的 small。"""
    path = os.path.join(MODELS_DIR, "faster-whisper-small")
    return path if os.path.isfile(os.path.join(path, "model.bin")) else ""


def main():
    parser = argparse.ArgumentParser(description="Noetix-Orin 扬声器回路录音 + 本地 Whisper 转写代理")
    parser.add_argument("--url", default=os.environ.get("DEFENSE_SERVER_URL", "http://127.0.0.1:3000"), help="Web 服务地址（本机或线上域名）")
    parser.add_argument("--model", default=None, help="Whisper 模型：默认使用本地预装的 base（最快实时）；也可填 tiny/small/medium/large-v3-turbo 或本地路径")
    parser.add_argument("--precise-model", default=None, help="低置信度复核模型；默认本地 faster-whisper-small，填空字符串可关闭")
    parser.add_argument("--confidence-threshold", type=float, default=LOW_LOGPROB, help=f"平均 logprob 低于此值判为模糊发音并触发高精度复核（默认 {LOW_LOGPROB}）")
    parser.add_argument("--silence-ms", type=int, default=FAST_SILENCE_MS, help=f"长句快速断句的静音毫秒数（默认 {FAST_SILENCE_MS}，短句仍用 {SAFE_SILENCE_MS}ms）")
    parser.add_argument("--no-preview", action="store_true", help="关闭说话过程中的实时预览转写（低配机器可省 CPU）")
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument("--compute-type", default="int8", help="int8 / int8_float16 / float16 / float32")
    parser.add_argument("--beam-size", type=int, default=1, help="解码束宽，实时场景用 1（贪婪解码，最快）；复核时自动用 5")
    parser.add_argument("--cpu-threads", type=int, default=4, help="CPU 推理线程数（默认 4，过高反而变慢）")
    parser.add_argument("--token", default="", help="可选：DEFENSE_ACCESS_TOKEN / DEFENSE_LOOPBACK_TOKEN 校验令牌")
    parser.add_argument("--room", default=os.environ.get("DEFENSE_ROOM", ""), help="房间码：线上多人使用时只把转写推给同一房间的浏览器")
    parser.add_argument("--vocabulary", default="", help="可选：额外的论文题目与专业术语（会自动合并服务端从材料抽取的词表）")
    parser.add_argument("--no-auto-answer", action="store_true", help="只推送转写文本，不自动触发回答")
    args = parser.parse_args()
    args.model = args.model or default_model()
    if args.precise_model is None:
        args.precise_model = default_precise_model()
    if args.device == "auto":
        args.device = "cpu"
    try:
        LoopbackWhisperAgent(args).run()
    except RuntimeError as e:
        print(f"[错误] {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
