"""The ship's ears and voices: speech to text and text to speech, both on this computer.

Started by agent-pipeline's UI server, which talks to it on 127.0.0.1 only. It keeps a
Whisper model warm on the GPU (or the CPU, slowly) to hear, and Piper voices to speak.

    python voice_service.py PORT VOICES_DIR [MODEL] [DEVICE]

POST /hear   body: 16 kHz mono 16-bit little-endian PCM   ->  {"text": "...", "ms": 312}
POST /say    body: {"text", "voice", "speaker"?, "rate"?}   ->  audio/wav
GET  /voices -> [{"id", "speakers", "quality"}]
GET  /ready  -> {"model": ..., "device": ...}
Prints "READY <port>" once the hearing model is loaded.
"""
import glob
import io
import json
import re
import wave
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from threading import Lock

# NVIDIA's libraries installed with pip live inside this environment, off Windows' search path.
for d in glob.glob(os.path.join(sys.prefix, 'Lib', 'site-packages', 'nvidia', '*', 'bin')):
    os.add_dll_directory(d)
    os.environ['PATH'] = d + os.pathsep + os.environ['PATH']

import numpy as np  # noqa: E402
from faster_whisper import WhisperModel  # noqa: E402
from piper import PiperVoice, SynthesisConfig  # noqa: E402

PORT = int(sys.argv[1])
VOICES = sys.argv[2]
MODEL = sys.argv[3] if len(sys.argv) > 3 else 'large-v3-turbo'
DEVICE = sys.argv[4] if len(sys.argv) > 4 else 'cuda'
MAX_BYTES = 16000 * 2 * 30  # thirty seconds

# Words the ship should know, so Whisper spells them its way. Never the wake words: a prompt
# with them makes Whisper put them in front of what it hears, so the ship wakes to itself.
PROMPT = 'Runner, pull request, merge, queue, confirm, cancel, crew lead, steward, base keeper, triage.'

model = WhisperModel(MODEL, device=DEVICE, compute_type='float16' if DEVICE == 'cuda' else 'int8')
lock = Lock()  # one utterance at a time on the GPU


def transcribe(pcm: bytes, hotwords: str = '') -> str:
    audio = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
    with lock:
        segments, _ = model.transcribe(
            audio,
            language='en',
            beam_size=5,  # a little slower than 1, and much better with names
            vad_filter=False,  # the page already cut out the speech; Whisper's own cut drops quiet words on a headset mic
            initial_prompt=PROMPT,
            hotwords=hotwords or None,
            condition_on_previous_text=False,
        )
        return ' '.join(s.text.strip() for s in segments).strip()


voices = {}  # loaded Piper voices, by id
voice_lock = Lock()


def voice_list():
    out = []
    for path in sorted(glob.glob(os.path.join(VOICES, '*.onnx'))):
        vid = os.path.basename(path)[: -len('.onnx')]
        try:
            with open(path + '.json', encoding='utf8') as f:
                config = json.load(f)
        except OSError:
            continue
        out.append({'id': vid, 'speakers': config.get('num_speakers', 1), 'quality': config.get('audio', {}).get('quality', '')})
    return out


def voice(vid):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', vid or ''):
        raise ValueError('no such voice')
    if vid not in voices:
        path = os.path.join(VOICES, vid + '.onnx')
        if not os.path.exists(path):
            raise ValueError(f'the voice {vid} is not downloaded')
        loaded = PiperVoice.load(path)
        loaded.synthesize_wav('Ready.', wave.open(io.BytesIO(), 'wb'))  # the first sentence is the slow one
        voices[vid] = loaded
    return voices[vid]


def speak(text, vid, speaker=None, rate=1.0):
    with voice_lock:
        v = voice(vid)
        config = SynthesisConfig(speaker_id=int(speaker) if speaker is not None and v.config.num_speakers > 1 else None, length_scale=1 / max(0.5, min(2.0, float(rate or 1))))
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as w:
            v.synthesize_wav(text, w, syn_config=config)
        return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == '/ready':
            return self.reply(200, {'model': MODEL, 'device': DEVICE})
        if self.path == '/voices':
            return self.reply(200, voice_list())
        self.reply(404, {'error': 'not found'})

    def do_POST(self):
        if self.path == '/say':
            size = int(self.headers.get('Content-Length') or 0)
            if size <= 0 or size > 20000:
                return self.reply(400, {'error': 'say something shorter'})
            try:
                body = json.loads(self.rfile.read(size))
                text = str(body.get('text', '')).strip()[:1500]
                if not text:
                    return self.reply(400, {'error': 'nothing to say'})
                audio = speak(text, str(body.get('voice', '')), body.get('speaker'), body.get('rate', 1.0))
            except Exception as error:
                return self.reply(400, {'error': str(error)})
            self.send_response(200)
            self.send_header('Content-Type', 'audio/wav')
            self.send_header('Content-Length', str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            return
        url = urlparse(self.path)
        if url.path != '/hear':
            return self.reply(404, {'error': 'not found'})
        hotwords = (parse_qs(url.query).get('hotwords') or [''])[0][:600]
        size = int(self.headers.get('Content-Length') or 0)
        if size <= 0 or size > MAX_BYTES or size % 2:
            return self.reply(400, {'error': 'send up to thirty seconds of 16 kHz 16-bit PCM'})
        pcm = self.rfile.read(size)
        start = time.time()
        try:
            text = transcribe(pcm, hotwords)
        except Exception as error:  # a bad clip should not take the ears down
            return self.reply(500, {'error': str(error)})
        self.reply(200, {'text': text, 'ms': round((time.time() - start) * 1000)})

    def log_message(self, *args):
        pass


# Warm up, so the first real command is as quick as the rest.
transcribe(np.zeros(16000, np.int16).tobytes())
server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
print(f'READY {server.server_address[1]}', flush=True)
server.serve_forever()
